/**
 * Report browser tab visibility and window focus to the monitor over /ws.
 */
import type { VisDoc } from "./ws-stream";

export type ViewerPresenceWindow = {
  addEventListener(type: "focus" | "blur", fn: () => void): void;
  removeEventListener(type: "focus" | "blur", fn: () => void): void;
};

export type ViewerPresenceDeps = {
  doc?: VisDoc;
  win?: ViewerPresenceWindow;
  send(visible: boolean, focused: boolean): void;
};

export function readViewerPresence(doc: VisDoc | undefined): { visible: boolean; focused: boolean } {
  const visible = (doc?.visibilityState ?? "visible") !== "hidden";
  const focused = typeof doc?.hasFocus === "function" ? doc.hasFocus() : true;
  return { visible, focused };
}

/** Attach listeners; call returned disposer on stream stop. Sends the initial state once. */
export function attachViewerPresence(deps: ViewerPresenceDeps): () => void {
  const doc = deps.doc;
  const win = deps.win;
  const report = () => {
    const { visible, focused } = readViewerPresence(doc);
    deps.send(visible, focused);
  };
  doc?.addEventListener("visibilitychange", report);
  win?.addEventListener("focus", report);
  win?.addEventListener("blur", report);
  return () => {
    doc?.removeEventListener("visibilitychange", report);
    win?.removeEventListener("focus", report);
    win?.removeEventListener("blur", report);
  };
}