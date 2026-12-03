import type { PluginRecord } from "./registry-types.js";
import type { PluginRuntime } from "./runtime/types.js";
import { workerCreationTools } from "./tool-contracts.js";

/** One namespace projection belongs to its runtime source, not the invocation reading it. */
function createRuntimeFacade<T extends { [K in keyof T]: (...args: never[]) => unknown }>(
  invoke: <TResult>(run: () => TResult) => TResult,
  methods: readonly (keyof T)[],
) {
  let cached: { source: T; value: T } | undefined;
  return (source: T): T => {
    if (cached && cached.source === source) {
      return cached.value;
    }
    const value = { ...source };
    for (const method of methods) {
      Object.defineProperty(value, method, {
        configurable: true,
        enumerable: true,
        writable: true,
        value: (...args: unknown[]) => invoke(() => Reflect.apply(source[method], source, args)),
      });
    }
    cached = { source, value };
    return value;
  };
}

export function createPluginRuntimeFacades(invokeSelectedRuntime: <T>(run: () => T) => T) {
  return {
    media: createRuntimeFacade<PluginRuntime["media"]>(invokeSelectedRuntime, ["loadWebMedia"]),
    imageGeneration: createRuntimeFacade<PluginRuntime["imageGeneration"]>(invokeSelectedRuntime, [
      "generate",
      "listProviders",
    ]),
    videoGeneration: createRuntimeFacade<PluginRuntime["videoGeneration"]>(invokeSelectedRuntime, [
      "generate",
      "listProviders",
    ]),
    musicGeneration: createRuntimeFacade<PluginRuntime["musicGeneration"]>(invokeSelectedRuntime, [
      "generate",
      "listProviders",
    ]),
    webSearch: createRuntimeFacade<PluginRuntime["webSearch"]>(invokeSelectedRuntime, [
      "listProviders",
      "listProvidersAsync",
      "search",
    ]),
    tts: createRuntimeFacade<PluginRuntime["tts"]>(invokeSelectedRuntime, [
      "prepareTtsRequest",
      "textToSpeech",
      "textToSpeechStream",
      "textToSpeechTelephony",
      "listVoices",
    ]),
    mediaUnderstanding: createRuntimeFacade<PluginRuntime["mediaUnderstanding"]>(
      invokeSelectedRuntime,
      [
        "resolveAudioInputBudget",
        "runFile",
        "describeImageFile",
        "describeImageFileWithModel",
        "extractStructuredWithModel",
        "describeVideoFile",
        "transcribeAudioFile",
      ],
    ),
    modelAuth: createRuntimeFacade<PluginRuntime["modelAuth"]>(invokeSelectedRuntime, [
      "ensureAuthProfileStore",
      "ensureAuthProfileStoreAsync",
      "isProviderApiKeyConfigured",
      "isProviderApiKeyConfiguredAsync",
      "getApiKeyForModel",
      "getRuntimeAuthForModel",
      "resolveApiKeyForProvider",
    ]),
    modelConfig: createRuntimeFacade<PluginRuntime["modelConfig"]>(invokeSelectedRuntime, [
      "resolveDefaultModelForAgent",
      "resolveAllowedModelRef",
    ]),
    sandbox: createRuntimeFacade<PluginRuntime["sandbox"]>(invokeSelectedRuntime, [
      "resolveWorkspaceAuthority",
      "prepareWorkspaceAuthority",
    ]),
  };
}

/** Every Gateway operation runs under the installed plugin's identity and current registry. */
export function createPluginRuntimeGatewayFacade(
  gateway: PluginRuntime["gateway"],
  record: PluginRecord,
  {
    invokeSelectedRuntime,
    runWithPluginScope,
    runWithCurrentPluginScope,
    assertRuntimeCurrent,
    loadSessionOwnership,
  }: {
    invokeSelectedRuntime: <T>(run: () => T) => T;
    runWithPluginScope: <T>(run: () => T, requireActive?: boolean) => T;
    runWithCurrentPluginScope: <T>(run: () => Promise<T>) => Promise<T>;
    assertRuntimeCurrent: () => void;
    loadSessionOwnership: () => Promise<
      Pick<
        ReturnType<
          typeof import("./registry-runtime-session-ownership.js").createPluginSessionOwnership
        >,
        "assertGatewaySessionRequestOwned"
      >
    >;
  },
): PluginRuntime["gateway"] {
  const withIdentity = gateway.withUserProfileIdentity;
  const resolveGitHubAccount = gateway.resolveGitHubAccount;
  const createAssignment = workerCreationTools(record).length
    ? gateway.createWorkerAssignment
    : undefined;
  return {
    isAvailable: () => runWithPluginScope(() => gateway.isAvailable(), false),
    request: async (method, params, options) => {
      const { assertGatewaySessionRequestOwned } = await loadSessionOwnership();
      return await runWithPluginScope(async () => {
        await assertGatewaySessionRequestOwned(method, params);
        return await gateway.request(method, params, options);
      });
    },
    openPluginPanel: (params) => runWithCurrentPluginScope(() => gateway.openPluginPanel(params)),
    readSessionFacts: (params) => runWithCurrentPluginScope(() => gateway.readSessionFacts(params)),
    appendAgentMessage: (params) =>
      runWithCurrentPluginScope(() => gateway.appendAgentMessage(params)),
    createWorkerSession: createAssignment
      ? (params) =>
          invokeSelectedRuntime(async () => {
            const assignment = await createAssignment(params);
            try {
              return assignment.worker;
            } finally {
              assignment.release();
            }
          })
      : undefined,
    createWorkerAssignment:
      record.id === "workboard" && createAssignment
        ? (params) => invokeSelectedRuntime(() => createAssignment(params))
        : undefined,
    withSessionFacts: (select, run) =>
      runWithCurrentPluginScope(() =>
        gateway.withSessionFacts(select, (snapshot) => {
          assertRuntimeCurrent();
          return run(snapshot);
        }),
      ),
    subscribeSessionChanges: (listener) =>
      runWithPluginScope(() =>
        gateway.subscribeSessionChanges((event) => runWithPluginScope(() => listener(event))),
      ),
    withUserProfileIdentity: withIdentity
      ? async (params, run) =>
          await runWithCurrentPluginScope(() =>
            withIdentity(params, async (assertIdentityCurrent) => {
              const assertCurrent = () => {
                assertRuntimeCurrent();
                assertIdentityCurrent();
              };
              assertCurrent();
              return await run(assertCurrent);
            }),
          )
      : undefined,
    resolveGitHubAccount: resolveGitHubAccount
      ? (params) => runWithCurrentPluginScope(() => resolveGitHubAccount(params))
      : undefined,
  } satisfies PluginRuntime["gateway"];
}
