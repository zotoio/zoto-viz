import type { VizDataFrame, VizRtlSdrFeed } from "../../../sdk/viz-contract";
import {
  altFtToSceneMetres,
  clampHorizRange,
  llToLocal,
  RS_HORIZ_METRES,
  RS_VERT_SCENE_METRES,
  RS_WORLD_SPAN,
} from "plugins/sdk/rtl-sdr-airspace-geo";
import {
  encodeCameraMode,
  RS_META_CAMERA_MODE,
  type AirspaceCameraMode,
} from "plugins/sdk/rtl-sdr-airspace-camera";
import { mapCallsignToLivery, trackHash01, vertRateNorm } from "plugins/sdk/rtl-sdr-airspace-livery";
import { normaliseWeather, packWeatherMeta } from "plugins/sdk/rtl-sdr-airspace-weather-meta";
import { aircraftColour, harmonyHues, spectrumColour, type HarmonyTemplate } from "./munsell";

export { RS_HORIZ_METRES, RS_WORLD_SPAN } from "plugins/sdk/rtl-sdr-airspace-geo";

export const RS_SLOT_META = 0;
export const RS_AIR_SLOT0 = 1;
export const RS_AIR_SLOTS = 4;
export const RS_AIR_PER_SLOT = 4;
/** 4 tracks × 16 floats = 64 floats per air slot row. */
export const RS_AIR_FLOATS = 16;
export const RS_MAX_AIR = RS_AIR_SLOTS * RS_AIR_PER_SLOT;
export const RS_SPEC_SLOT = 5;

export type TrackState = {
  icao: string;
  lat: number;
  lon: number;
  altFt: number;
  track: number;
  rssi: number;
  x: number;
  y: number;
  z: number;
  age: number;
  seenFor: number;
};

export type AirspaceOptions = {
  harmony: HarmonyTemplate;
  reducedMotion: boolean;
  feed: string;
  cameraMode: AirspaceCameraMode;
};

const DEFAULT_OPTS: AirspaceOptions = {
  harmony: "Y",
  reducedMotion: false,
  feed: "adsb",
  cameraMode: "auto",
};

export function parseAirspaceOptions(cfg: Record<string, string> | undefined): AirspaceOptions {
  const h = (cfg?.harmony || "Y").toUpperCase();
  const harmony = (["X", "V", "Y", "T", "L"] as const).includes(h as HarmonyTemplate) ? (h as HarmonyTemplate) : "Y";
  const cmRaw = (cfg?.cameraMode || DEFAULT_OPTS.cameraMode).toLowerCase();
  const cameraMode: AirspaceCameraMode =
    cmRaw === "overview" || cmRaw === "follow" ? cmRaw : "auto";
  return {
    harmony,
    reducedMotion: cfg?.reducedMotion === "true" || cfg?.reducedMotion === "1",
    feed: (cfg?.feed || "adsb").toLowerCase(),
    cameraMode,
  };
}

const tracks = new Map<string, TrackState>();

function ease(current: number, target: number, dt: number, tau: number): number {
  const a = 1 - Math.exp(-dt / Math.max(0.001, tau));
  return current + (target - current) * a;
}

export function ingestRtlFeed(frame: VizDataFrame, dt: number, opts: AirspaceOptions): VizRtlSdrFeed | undefined {
  const feed = frame.rtlsdr;
  if (!feed) return undefined;
  const origin = feed.receiver;
  const tau = opts.reducedMotion ? 1.8 : 0.65;
  const seen = new Set<string>();
  for (const ac of feed.aircraft) {
    seen.add(ac.icao);
    const [rawX, , rawZ] = llToLocal(ac.lat, ac.lon, origin);
    const [tx, tz] = clampHorizRange(rawX, rawZ);
    const ty = altFtToSceneMetres(ac.altFt);
    let st = tracks.get(ac.icao);
    if (!st) {
      st = {
        icao: ac.icao,
        lat: ac.lat,
        lon: ac.lon,
        altFt: ac.altFt,
        track: ac.track,
        rssi: ac.rssi,
        x: tx,
        y: ty,
        z: tz,
        age: 0,
        seenFor: Math.max(0, dt),
      };
      tracks.set(ac.icao, st);
    } else {
      st.lat = ac.lat;
      st.lon = ac.lon;
      st.altFt = ac.altFt;
      st.track = ac.track;
      st.rssi = ac.rssi;
      st.x = ease(st.x, tx, dt, tau);
      st.y = ease(st.y, ty, dt, tau);
      st.z = ease(st.z, tz, dt, tau);
      st.age = 0;
      st.seenFor += Math.max(0, dt);
    }
  }
  for (const [id, st] of tracks) {
    if (!seen.has(id)) {
      st.age += dt;
      st.rssi = ease(st.rssi, 0, dt, 0.5);
    }
    if (st.age > 28) tracks.delete(id);
  }
  return feed;
}

export function packAirspaceSlots(
  feed: VizRtlSdrFeed | undefined,
  frame: VizDataFrame,
  opts: AirspaceOptions,
  clock: number,
  aspect: number,
): number[][] {
  const slots: number[][] = Array.from({ length: 6 }, () => new Array(64).fill(0));
  const mode = feed?.mode === "spectrum" ? 1 : 0;
  const live = feed?.live ? 1 : 0;
  const sim = feed?.simulated ? 1 : 0;
  const list = [...tracks.values()].sort((a, b) => b.rssi - a.rssi).slice(0, RS_MAX_AIR);
  const meta = slots[RS_SLOT_META]!;
  meta[0] = mode;
  meta[1] = live;
  meta[2] = sim;
  meta[3] = opts.reducedMotion ? 1 : 0;
  meta[4] = list.length;
  meta[5] = feed?.spectrum?.length ?? 0;
  meta[6] = clock * 0.04;
  meta[7] = aspect;
  meta[8] = frame.audio;
  meta[9] = harmonyHues(opts.harmony)[0]! / 100;
  meta[10] = clock;
  const recv = feed?.receiver ?? { lat: -33.874, lon: 151.206 };
  packWeatherMeta(meta, normaliseWeather(feed, clock), recv);
  meta[RS_META_CAMERA_MODE] = encodeCameraMode(opts.cameraMode);

  let ai = 0;
  for (const st of list) {
    const slotIdx = RS_AIR_SLOT0 + Math.floor(ai / RS_AIR_PER_SLOT);
    const base = (ai % RS_AIR_PER_SLOT) * RS_AIR_FLOATS;
    const row = slots[slotIdx]!;
    const ac = feed?.aircraft.find((a) => a.icao === st.icao);
    const vert = ac?.vertRateFpm ?? 0;
    const callsign = ac?.callsign ?? "";
    const { liveryId, airframe } = mapCallsignToLivery(callsign);
    const [cr, cg, cb] = aircraftColour(st.altFt, vert, opts.harmony);
    const displayRssi = Math.max(st.rssi, 0.32);
    const fadeIn = Math.min(1, 0.35 + st.seenFor * 1.3);
    const fadeOut = st.age > 20 ? Math.max(0, 1 - (st.age - 20) / 8) : 1;
    row[base] = st.x / RS_HORIZ_METRES;
    row[base + 1] = st.y / RS_VERT_SCENE_METRES;
    row[base + 2] = st.z / RS_HORIZ_METRES;
    row[base + 3] = displayRssi;
    row[base + 4] = st.track / 360;
    row[base + 5] = (liveryId as number) / 10;
    row[base + 6] = airframe;
    row[base + 7] = vertRateNorm(vert);
    row[base + 8] = trackHash01(st.icao);
    row[base + 9] = Math.max(0, Math.min(1, fadeIn * fadeOut));
    row[base + 10] = cr;
    row[base + 11] = cg;
    row[base + 12] = cb;
    row[base + 13] = (st.track * Math.PI) / 180;
    ai++;
  }

  const spec = feed?.spectrum ?? [];
  const specRow = slots[RS_SPEC_SLOT]!;
  specRow[0] = spec.length;
  for (let i = 0; i < Math.min(63, spec.length); i++) {
    specRow[i + 1] = spec[i]!;
  }

  return slots;
}

export function resetAirspaceTracks(): void {
  tracks.clear();
}

export function feedModeFromConfig(opts: AirspaceOptions): string {
  return opts.feed;
}

export function mapConfigFeedToApi(feed: string): string {
  if (feed === "spectrum_fm") return "spectrum_fm";
  if (feed === "spectrum_ism") return "spectrum_ism";
  if (feed.startsWith("spectrum")) return feed;
  return "adsb";
}