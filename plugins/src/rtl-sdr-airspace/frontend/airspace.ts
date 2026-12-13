import type { VizDataFrame, VizRtlSdrFeed } from "../../../sdk/viz-contract";
import {
  altFtToSceneMetres,
  altFtToWorldHeight,
  clampHorizRange,
  llToLocal,
  RS_HORIZ_METRES,
  RS_WORLD_SPAN,
} from "plugins/sdk/rtl-sdr-airspace-geo";
import {
  encodeCameraMode,
  RS_META_CAMERA_MODE,
  type AirspaceCameraMode,
} from "plugins/sdk/rtl-sdr-airspace-camera";
import {
  mapCallsignToLivery,
  packLiverySlot,
  trackHash01,
  vertRateNorm,
} from "plugins/sdk/rtl-sdr-airspace-livery";
import {
  resolveAirspaceLocation,
  type ResolvedAirspaceLocation,
} from "plugins/sdk/rtl-sdr-airspace-location";
import {
  applyWeatherOverride,
  encodeToggleFlag,
  encodeWeatherOverride,
  normaliseWeather,
  packWeatherMeta,
  RS_META_FOCUS_HASH,
  RS_META_PLAYOUT_BUFFER_S,
  RS_META_RANGE_KM,
  RS_META_SHOW_AIRCRAFT_LABELS,
  RS_META_SHOW_GROUND_LABELS,
  RS_META_SOURCE_MODE,
  RS_META_WEATHER_OVERRIDE,
  type WeatherOverrideMode,
} from "plugins/sdk/rtl-sdr-airspace-weather-meta";
import { instruments, RS_META_INSTRUMENT, RS_META_PEAK_MHZ, RS_META_SWEEP, RS_SPECTRUM_BINS } from "plugins/sdk/rtl-sdr-spectrum";
import { clampPlayoutBufferS, DEFAULT_PLAYOUT_BUFFER_S } from "plugins/sdk/rtl-sdr-airspace-motion";
import { aircraftColour, harmonyHues, type HarmonyTemplate } from "./munsell";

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
  callsign: string;
  lat: number;
  lon: number;
  altFt: number;
  /** Last confident track degrees; never overwritten by missing/null ADS-B track. */
  track: number;
  /** True once a finite ADS-B track has been observed for this ICAO. */
  trackConfident: boolean;
  gsKt: number;
  vertRateFpm: number;
  rssi: number;
  onGround: boolean;
  seenPos: number | null;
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
  focusAircraft: string;
  showGroundLabels: boolean;
  showAircraftLabels: boolean;
  rangeKm: number;
  weatherOverride: WeatherOverrideMode;
  /** Target playout / tween buffer depth in seconds (default 30). */
  playoutBufferSec: number;
  /** Resolved plugin-config location (used before live feed.receiver arrives). */
  location: ResolvedAirspaceLocation;
};

const DEFAULT_OPTS: AirspaceOptions = {
  harmony: "Y",
  reducedMotion: false,
  feed: "adsb",
  cameraMode: "auto",
  focusAircraft: "",
  showGroundLabels: true,
  showAircraftLabels: true,
  rangeKm: 50,
  weatherOverride: "live",
  playoutBufferSec: DEFAULT_PLAYOUT_BUFFER_S,
  location: resolveAirspaceLocation({ location: "local" }),
};

function parseBoolDefault(val: string | undefined, def: boolean): boolean {
  if (val === undefined || val === "") return def;
  const s = val.trim().toLowerCase();
  if (s === "0" || s === "false" || s === "off" || s === "no") return false;
  if (s === "1" || s === "true" || s === "on" || s === "yes") return true;
  return def;
}

export function parseAirspaceOptions(cfg: Record<string, string> | undefined): AirspaceOptions {
  const h = (cfg?.harmony || "Y").toUpperCase();
  const harmony = (["X", "V", "Y", "T", "L"] as const).includes(h as HarmonyTemplate) ? (h as HarmonyTemplate) : "Y";
  const cmRaw = (cfg?.cameraMode || DEFAULT_OPTS.cameraMode).toLowerCase();
  const cameraMode: AirspaceCameraMode =
    cmRaw === "overview" || cmRaw === "follow" ? cmRaw : "auto";
  const woRaw = (cfg?.weatherOverride || "live").toLowerCase();
  const weatherOverride: WeatherOverrideMode =
    woRaw === "clear-day" || woRaw === "sunset" || woRaw === "overcast" || woRaw === "storm" || woRaw === "night"
      ? woRaw
      : "live";
  const rangeNum = Number(cfg?.rangeKm);
  const rangeKm = Number.isFinite(rangeNum) && rangeNum >= 20 && rangeNum <= 200 ? rangeNum : DEFAULT_OPTS.rangeKm;
  const playoutRaw = Number(cfg?.playoutBufferSec);
  const playoutBufferSec = clampPlayoutBufferS(
    Number.isFinite(playoutRaw) ? playoutRaw : DEFAULT_OPTS.playoutBufferSec,
  );
  return {
    harmony,
    reducedMotion: cfg?.reducedMotion === "true" || cfg?.reducedMotion === "1",
    feed: (cfg?.feed || "adsb").toLowerCase(),
    cameraMode,
    focusAircraft: (cfg?.focusAircraft || "").trim().toUpperCase(),
    showGroundLabels: parseBoolDefault(cfg?.showGroundLabels, true),
    showAircraftLabels: parseBoolDefault(cfg?.showAircraftLabels, true),
    rangeKm,
    weatherOverride,
    playoutBufferSec,
    location: resolveAirspaceLocation(cfg),
  };
}

const tracks = new Map<string, TrackState>();
let lastOriginKey = "";

function ease(current: number, target: number, dt: number, tau: number): number {
  const a = 1 - Math.exp(-Math.max(0, dt) / Math.max(0.001, tau));
  return current + (target - current) * a;
}

/**
 * Ingest discrete ADS-B frame updates cleanly without destructive exponential slowing.
 * Passing authoritative raw fixes `(tx, ty, tz)` + `gsKt` + `vertRateFpm` allows the host's
 * 60–120 FPS continuous dead-reckoning tracker to glide smoothly with zero start/stop stutters.
 */
export function ingestRtlFeed(frame: VizDataFrame, dt: number, opts: AirspaceOptions): VizRtlSdrFeed | undefined {
  const feed = frame.rtlsdr;
  if (opts.feed !== "adsb") {
    tracks.clear();
    return feed;
  }
  if (!feed) return undefined;
  const origin = feed.receiver;
  const originKey = `${origin.lat.toFixed(3)},${origin.lon.toFixed(3)}`;
  if (lastOriginKey && lastOriginKey !== originKey) {
    // Location switched (e.g. Sydney -> London Heathrow): drop stale previous-city tracks cleanly.
    tracks.clear();
  }
  lastOriginKey = originKey;

  const horizMetres = Math.max(25_000, Math.min(180_000, (opts.rangeKm || 50) * 1000));
  const safeDt = Math.max(0, Math.min(1.5, Number.isFinite(dt) ? dt : 0));
  const seen = new Set<string>();

  for (const ac of feed.aircraft) {
    seen.add(ac.icao);
    const [rawX, , rawZ] = llToLocal(ac.lat, ac.lon, origin);
    const [tx, tz] = clampHorizRange(rawX, rawZ, horizMetres);
    const ty = altFtToSceneMetres(ac.altFt);
    const scaledX = tx * (RS_HORIZ_METRES / horizMetres);
    const scaledZ = tz * (RS_HORIZ_METRES / horizMetres);
    const trackRaw = ac.track;
    const trackValid = trackRaw != null && Number.isFinite(trackRaw);
    const seenPos =
      ac.seenPos != null && Number.isFinite(ac.seenPos) ? Number(ac.seenPos) : null;
    let st = tracks.get(ac.icao);
    if (!st) {
      st = {
        icao: ac.icao,
        callsign: ac.callsign || "",
        lat: ac.lat,
        lon: ac.lon,
        altFt: ac.altFt,
        // Missing track must NOT default to 0° North — hold 0 only as a non-confident placeholder.
        track: trackValid ? ((Number(trackRaw) % 360) + 360) % 360 : 0,
        trackConfident: trackValid,
        gsKt: ac.gsKt,
        vertRateFpm: ac.vertRateFpm,
        rssi: ac.rssi,
        onGround: Boolean(ac.onGround),
        seenPos,
        x: scaledX,
        y: ty,
        z: scaledZ,
        age: 0,
        seenFor: safeDt,
      };
      tracks.set(ac.icao, st);
    } else {
      st.callsign = ac.callsign || st.callsign;
      st.lat = ac.lat;
      st.lon = ac.lon;
      st.altFt = ac.altFt;
      if (trackValid) {
        st.track = ((Number(trackRaw) % 360) + 360) % 360;
        st.trackConfident = true;
      }
      st.gsKt = ac.gsKt;
      st.vertRateFpm = ac.vertRateFpm;
      st.rssi = ac.rssi;
      st.onGround = Boolean(ac.onGround);
      if (seenPos != null) st.seenPos = seenPos;
      // Preserve exact authoritative fix coordinates so host dead-reckoning never sees
      // exponentially-decelerating pseudo-samples between 1 Hz ticks.
      st.x = scaledX;
      st.y = ty;
      st.z = scaledZ;
      st.age = 0;
      st.seenFor += safeDt;
    }
  }
  for (const [id, st] of tracks) {
    if (!seen.has(id)) {
      st.age += safeDt;
      st.rssi = ease(st.rssi, 0, safeDt, 0.5);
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
  const instrument = instruments.find((view) => view.feed === opts.feed);
  const meta = slots[RS_SLOT_META]!;
  if (instrument) {
    // The collector can still be sending the previous band, or Python may be
    // disabled entirely. Never pass those samples off as the requested feed.
    const match = feed?.mode === "spectrum" && feed.band === instrument.band && feed.spectrum.length > 0;
    const live = match && feed.live && !feed.simulated;
    meta[0] = 1;
    meta[1] = live ? 1 : 0;
    meta[2] = live ? 0 : 1;
    meta[3] = opts.reducedMotion ? 1 : 0;
    meta[7] = aspect;
    meta[RS_META_INSTRUMENT] = instrument.id;
    const rawPeak = match ? feed.stats?.peakMHz : undefined;
    meta[RS_META_PEAK_MHZ] = typeof rawPeak === "number"
      && rawPeak >= instrument.low && rawPeak <= instrument.high ? rawPeak : 0;
    // Epoch seconds lose sweep precision in float32. Keep only a local cycle.
    meta[RS_META_SWEEP] = match && feed.ts ? Math.round((feed.ts % 10000) * 1000) : Math.floor(clock);
    const spec = match ? feed.spectrum : idleSpectrum(instrument.band, Math.floor(clock));
    meta[5] = packSpectrum(slots[RS_SPEC_SLOT]!, spec);
    return slots;
  }
  const mode = feed?.mode === "spectrum" ? 1 : 0;
  const live = feed?.live ? 1 : 0;
  const sim = feed?.simulated ? 1 : 0;
  const list = [...tracks.values()].sort((a, b) => b.rssi - a.rssi).slice(0, RS_MAX_AIR);
  meta[0] = mode;
  meta[1] = live;
  meta[2] = sim;
  meta[3] = opts.reducedMotion ? 1 : 0;
  meta[4] = list.length;
  meta[6] = clock * 0.04;
  meta[7] = aspect;
  meta[8] = frame.audio;
  meta[9] = harmonyHues(opts.harmony)[0]! / 100;
  meta[10] = clock;
  // Prefer live feed receiver; fall back to plugin-config location so the first
  // terrain / places / weather frames are not locked to the Sydney idle seed.
  const recv = feed?.receiver ?? { lat: opts.location.lat, lon: opts.location.lon };
  const weather = applyWeatherOverride(normaliseWeather(feed, clock), opts.weatherOverride);
  packWeatherMeta(meta, weather, recv);
  meta[RS_META_CAMERA_MODE] = encodeCameraMode(opts.cameraMode);
  meta[RS_META_SHOW_GROUND_LABELS] = encodeToggleFlag(opts.showGroundLabels);
  meta[RS_META_SHOW_AIRCRAFT_LABELS] = encodeToggleFlag(opts.showAircraftLabels);
  meta[RS_META_RANGE_KM] = opts.rangeKm;
  meta[RS_META_WEATHER_OVERRIDE] = encodeWeatherOverride(opts.weatherOverride);
  meta[RS_META_SOURCE_MODE] =
    feed?.source === "virtual"
      ? 2
      : feed?.source === "local" || (feed?.live && !feed.simulated)
        ? 1
        : opts.location.source === "virtual"
          ? 2
          : opts.location.source === "local"
            ? 1
            : 0;
  meta[RS_META_PLAYOUT_BUFFER_S] = opts.playoutBufferSec;

  let focusHash = 0;
  if (opts.focusAircraft) {
    const q = opts.focusAircraft.toUpperCase();
    const matched = list.find(
      (st) => st.callsign.trim().toUpperCase() === q || st.icao.trim().toUpperCase() === q,
    );
    if (matched) focusHash = trackHash01(matched.icao);
  }
  meta[RS_META_FOCUS_HASH] = focusHash;

  let ai = 0;
  for (const st of list) {
    const slotIdx = RS_AIR_SLOT0 + Math.floor(ai / RS_AIR_PER_SLOT);
    const base = (ai % RS_AIR_PER_SLOT) * RS_AIR_FLOATS;
    const row = slots[slotIdx]!;
    const ac = feed?.aircraft.find((a) => a.icao === st.icao);
    const vert = ac?.vertRateFpm ?? st.vertRateFpm ?? 0;
    const callsign = ac?.callsign ?? st.callsign ?? "";
    const gsKt = ac?.gsKt ?? st.gsKt ?? 0;
    const { liveryId, airframe } = mapCallsignToLivery(callsign);
    const [cr, cg, cb] = aircraftColour(st.altFt, vert, opts.harmony);
    const displayRssi = Math.max(st.rssi, 0.32);
    const fadeIn = Math.min(1, 0.35 + st.seenFor * 1.3);
    const fadeOut = st.age > 20 ? Math.max(0, 1 - (st.age - 20) / 8) : 1;
    row[base] = st.x / RS_HORIZ_METRES;
    // World-Y fraction above terrain (same metres×RS_VERTICAL_SCALE mapping as DEM).
    row[base + 1] = altFtToWorldHeight(st.altFt) / RS_WORLD_SPAN;
    row[base + 2] = st.z / RS_HORIZ_METRES;
    row[base + 3] = displayRssi;
    // Pack −1 when track is not confident so scenery never falls back to 0° North.
    row[base + 4] = st.trackConfident ? st.track / 360 : -1;
    row[base + 5] = packLiverySlot(liveryId);
    row[base + 6] = airframe;
    row[base + 7] = vertRateNorm(vert);
    row[base + 8] = trackHash01(st.icao);
    row[base + 9] = Math.max(0, Math.min(1, fadeIn * fadeOut));
    row[base + 10] = cr;
    row[base + 11] = cg;
    row[base + 12] = cb;
    row[base + 13] = (st.track * Math.PI) / 180;
    row[base + 14] = Math.max(0, Math.min(2, gsKt / 600));
    row[base + 15] = Math.max(0, Math.min(2, st.altFt / 50_000));
    ai++;
  }

  meta[5] = packSpectrum(slots[RS_SPEC_SLOT]!, feed?.spectrum ?? []);
  return slots;
}

function packSpectrum(row: number[], bins: number[]): number {
  const n = Math.min(RS_SPECTRUM_BINS, bins.length);
  row[0] = n;
  for (let i = 0; i < bins.length; i++) {
    const j = 1 + Math.floor(i * n / bins.length);
    row[j] = Math.max(row[j]!, bins[i]!);
  }
  return n;
}

/** Golden sweeps for monitors running without Python plugins. */
function idleSpectrum(band: NonNullable<VizRtlSdrFeed["band"]>, t: number): number[] {
  if (band === "airband") {
    const voices = [7, 21, 24, 40, 44];
    const on = voices[Math.abs(t) % voices.length]!;
    return Array.from({ length: RS_SPECTRUM_BINS }, (_, i) => (i === on ? 0.86 : i === on + 1 ? 0.4 : 0.05));
  }
  if (band === "fm") {
    const carriers = new Set([26, 51, 54, 58, 62]);
    const wobble = 0.04 * Math.sin(t);
    return Array.from({ length: RS_SPECTRUM_BINS }, (_, i) => (
      carriers.has(i) ? 0.9 : carriers.has(i - 1) ? 0.45 : 0.08 + wobble
    ));
  }
  const period = band === "dab" ? 7 : band === "tv" ? 11 : 13;
  return Array.from({ length: RS_SPECTRUM_BINS }, (_, i) => {
    const x = i % period;
    const level = 0.68 + 0.23 * Math.sin(t * 0.6 + Math.floor(i / period) * 5);
    if (band === "cell900") return level * (0.65 + 0.35 * Math.sin(i * 3 + t));
    return Math.abs(x - period / 2) < period * 0.2 ? level : 0.1 + 0.06 * Math.cos(i * 2 + t);
  });
}

export function resetAirspaceTracks(): void {
  tracks.clear();
  lastOriginKey = "";
}
