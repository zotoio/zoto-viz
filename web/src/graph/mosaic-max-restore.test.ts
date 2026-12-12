import { afterEach, describe, expect, it, vi } from "vitest";
import { setPluginModes, topology } from "../core/modes";
import { themeById } from "../core/themes";
import { DEFAULT_DREAM, NetScene } from "./scene";
import { Mosaic } from "./mosaic";

describe("mosaic maximize restore", () => {
  afterEach(() => setPluginModes([]));

  it("restoreMax clears a single-pane fill", () => {
    const ids = ["plugin:a", "plugin:b", "plugin:c", "plugin:d"] as const;
    setPluginModes(ids.map((id) => ({
      ...topology,
      id,
      pluginId: id.slice("plugin:".length),
      label: id,
    })));
    const wall = document.createElement("div");
    Object.defineProperty(wall, "clientWidth", { value: 800, configurable: true });
    Object.defineProperty(wall, "clientHeight", { value: 600, configurable: true });
    const sceneEl = document.createElement("div");
    Object.defineProperty(sceneEl, "clientWidth", { value: 400, configurable: true });
    Object.defineProperty(sceneEl, "clientHeight", { value: 300, configurable: true });
    const main = new NetScene(sceneEl, { software: true });
    main.retargetPanel(ids[0]);
    const mosaic = new Mosaic({
      wall,
      sceneEl,
      main,
      arcade: {},
      optsFor: () => ({}),
      onFocus: () => {},
      onPromote: vi.fn(),
      onLayout: vi.fn(),
      onCloseLast: vi.fn(),
      sync: () => ({
        theme: themeById("midnight"),
        filters: {},
        anim: DEFAULT_DREAM,
        dreaming: false,
        nodeFilter: () => true,
        lastMsg: null,
        aliasMap: new Map(),
      }),
    });
    mosaic.setSize("4", ids[0], "off", { tiles: [...ids] });
    const first = mosaic.tileIds[0]!;
    mosaic.toggleMax(first);
    expect(mosaic.layout.maximized).toBe(first);
    expect(mosaic.restoreMax()).toBe(true);
    expect(mosaic.layout.maximized).toBeNull();
    expect(document.body.dataset.mosaicMax).toBeUndefined();
    expect(mosaic.tileIds).toHaveLength(4);
    main.dispose();
  });
});