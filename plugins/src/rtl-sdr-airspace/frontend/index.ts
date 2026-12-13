import type { VizDataFrame, VizPresentTick } from "../../../sdk/viz-contract";
import { getVizZoto } from "../../../sdk/viz-zoto";
import {
  feedModeFromConfig,
  ingestRtlFeed,
  mapConfigFeedToApi,
  packAirspaceSlots,
  parseAirspaceOptions,
  resetAirspaceTracks,
  type AirspaceOptions,
} from "./airspace";
import { harmonyHues, type HarmonyTemplate } from "./munsell";

const host = getVizZoto();

let opts: AirspaceOptions = parseAirspaceOptions({});
let liveFrame: VizDataFrame | null = null;
let lastConfigFeed = "";
let lastPresentMs = 0;

async function persistFeed(feed: string): Promise<void> {
  // Sandbox iframes run with opaque origin + connect-src 'none' CSP; skip doomed network PUT there.
  if (typeof location !== "undefined" && location.origin === "null") return;
  const api = mapConfigFeedToApi(feed);
  try {
    await fetch(`/api/plugins/rtl-sdr-airspace/rtlsdr-feed`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ feed: api }),
    });
  } catch {
    /* monitor may be offline — viz still runs on idle/sim */
  }
}

function applyConfig(cfg: Record<string, string>): void {
  opts = parseAirspaceOptions(cfg);
  const f = feedModeFromConfig(opts);
  if (f !== lastConfigFeed) {
    lastConfigFeed = f;
    void persistFeed(f);
  }
}

host.onConfig = (cfg) => applyConfig(cfg);
if (typeof host.getConfig === "function") {
  const initial = host.getConfig();
  if (initial && typeof initial === "object") applyConfig(initial);
}

host.onFrame = (frame: VizDataFrame) => {
  liveFrame = frame;
  ingestRtlFeed(frame, frame.dt || 1 / 60, opts);
};

host.onPresent = (tick: VizPresentTick) => {
  if (!liveFrame) return;
  const nowMs = Number.isFinite(tick.frameMs) ? tick.frameMs : 0;
  const dt =
    lastPresentMs > 0 && nowMs > lastPresentMs
      ? Math.min(0.25, (nowMs - lastPresentMs) / 1000)
      : 1 / 60;
  if (nowMs > 0) lastPresentMs = nowMs;

  const feed = ingestRtlFeed(liveFrame, dt, opts);
  const aspect = typeof tick.aspect === "number" && tick.aspect > 0 ? tick.aspect : 16 / 9;
  const clock = typeof tick.pluginClock === "number" ? tick.pluginClock : liveFrame.t;
  const slots = packAirspaceSlots(feed, liveFrame, opts, clock, aspect);
  for (let s = 0; s < slots.length; s++) host.writeBuffer(s, slots[s]!);

  const h = harmonyHues(opts.harmony as HarmonyTemplate)[0]! / 100;
  host.writeUniform("uBright", feed?.live && !feed.simulated ? 0.95 : 0.82);
  host.writeUniform("uOpacity", feed?.mode === "spectrum" ? 0.92 : 0.88);
  host.writeUniform("uAudio", liveFrame.audio);
  host.writeUniform("uAccent", [0.45 + h * 0.2, 0.55, 0.92]);
  host.writeUniform("uBg", [0.04, 0.06, 0.11]);
};

export function rtlSdrPackTeardown(): void {
  lastPresentMs = 0;
  resetAirspaceTracks();
}
