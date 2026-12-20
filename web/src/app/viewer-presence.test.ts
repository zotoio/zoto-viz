import { describe, expect, it, vi } from "vitest";
import { attachViewerPresence, readViewerPresence } from "./viewer-presence";
import type { VisDoc } from "./ws-stream";

describe("viewer-presence", () => {
  it("reads visible/focused from the document", () => {
    const doc: VisDoc = { visibilityState: "hidden", hasFocus: () => false,
      addEventListener: () => {}, removeEventListener: () => {} };
    expect(readViewerPresence(doc)).toEqual({ visible: false, focused: false });
  });

  it("reports focus and visibility changes", () => {
    const listeners = new Map<string, Set<() => void>>();
    const doc: VisDoc = {
      visibilityState: "visible",
      hasFocus: () => true,
      addEventListener(t, fn) { listeners.get(t)?.add(fn) ?? listeners.set(t, new Set([fn])); },
      removeEventListener(t, fn) { listeners.get(t)?.delete(fn); },
    };
    const win = {
      addEventListener(t: string, fn: () => void) { listeners.get(t)?.add(fn) ?? listeners.set(t, new Set([fn])); },
      removeEventListener(t: string, fn: () => void) { listeners.get(t)?.delete(fn); },
    };
    const sent: string[] = [];
    const stop = attachViewerPresence({ doc, win, send: (v, f) => sent.push(`${v},${f}`) });
    for (const fn of listeners.get("focus") ?? []) fn();
    expect(sent.at(-1)).toBe("true,true");
    doc.visibilityState = "hidden";
    for (const fn of listeners.get("visibilitychange") ?? []) fn();
    expect(sent.at(-1)).toBe("false,true");
    stop();
  });
});