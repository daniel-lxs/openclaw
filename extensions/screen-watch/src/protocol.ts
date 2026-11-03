export const SCREEN_WATCH_CAPTURE_COMMAND = "screen-watch.capture";
export const SCREEN_WATCH_WINDOWS_COMMAND = "screen-watch.windows";

/** Fractions of the window, 0 to 1, from its top left corner. */
export type WindowRect = { x: number; y: number; width: number; height: number };

export type UnavailableReason =
  | "capture_failed"
  | "crop_unsupported"
  | "helper_missing"
  | "node_disconnected"
  | "permission_denied"
  | "screen_locked"
  | "unsupported_platform"
  | "window_gone"
  | "window_mismatch"
  | "window_not_on_screen";

export type WindowInfo = {
  windowId: number;
  bundleId: string;
  app: string;
  title: string;
  width: number;
  height: number;
  onScreen: boolean;
};

export type UnavailablePayload = {
  status: "unavailable";
  reason: UnavailableReason;
  detail?: string;
};

export type WindowsPayload = { status: "ok"; windows: WindowInfo[] } | UnavailablePayload;

export type TileBaseline = { fingerprint: string; tilesX: number; tilesY: number };

export const UNAVAILABLE_REASONS: ReadonlySet<string> = new Set<UnavailableReason>([
  "capture_failed",
  "crop_unsupported",
  "helper_missing",
  "node_disconnected",
  "permission_denied",
  "screen_locked",
  "unsupported_platform",
  "window_gone",
  "window_mismatch",
  "window_not_on_screen",
]);

export type CaptureParams = {
  windowId: number;
  expectedBundleId: string;
  /** Off without consent: the node still compares tiles but sends no pixels. */
  includeImage: boolean;
  /** Capture a minimized or hidden window too; only apps that keep painting stay fresh. */
  captureHidden?: boolean;
  crop?: WindowRect;
  masks?: WindowRect[];
  baseline?: TileBaseline;
};

export type CapturePayload =
  | ({
      status: "ok";
      changedTiles: number;
    } & (
      | { changed: false }
      | { changed: true; next: TileBaseline; image?: { mime: string; base64: string } }
    ))
  | UnavailablePayload;
