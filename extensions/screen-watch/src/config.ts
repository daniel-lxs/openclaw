import { asRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

export type ScreenWatchConfig = {
  allowScreenshotEgress: boolean;
  minIntervalMs: number;
  maxConcurrentChecks: number;
  decisionTimeoutMs: number;
  minConfidence: number;
};

// Consent is the operator's choice. The rest are bounds the code owns, not settings.
export function resolveScreenWatchConfig(value: unknown): ScreenWatchConfig {
  return {
    allowScreenshotEgress: asRecord(value).allowScreenshotEgress === true,
    minIntervalMs: 1000,
    maxConcurrentChecks: 4,
    decisionTimeoutMs: 20_000,
    minConfidence: 0.8,
  };
}
