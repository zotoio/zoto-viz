import type { VizRtlSdrFeed, VizRtlSdrWeather } from "./viz-contract";

/** Meta slot indices — keep in sync with airspace pack + host scenery. */
export const RS_META_CLOUD = 11;
export const RS_META_IS_DAY = 12;
export const RS_META_PRECIP = 13;
export const RS_META_VISIBILITY = 14;
export const RS_META_WIND = 15;
export const RS_META_SOLAR_EL = 16;
export const RS_META_WEATHER_CODE = 17;
export const RS_META_RECV_LAT = 18;
export const RS_META_RECV_LON = 19;
export const RS_META_STORM_PHASE = 20;
/** 0 = default(on), 1 = on, 2 = off — keeps legacy zero-filled slots default-on. */
export const RS_META_SHOW_GROUND_LABELS = 22;
/** 0 = default(on), 1 = on, 2 = off — keeps legacy zero-filled slots default-on. */
export const RS_META_SHOW_AIRCRAFT_LABELS = 23;
/** Radar range radius in km (0 = default 50 km). */
export const RS_META_RANGE_KM = 24;
/** Track hash (0..1) of an explicitly focused aircraft (0 = none). */
export const RS_META_FOCUS_HASH = 25;
/** Weather override mode: 0 = live, 1 = clear-day, 2 = sunset, 3 = overcast, 4 = storm, 5 = night. */
export const RS_META_WEATHER_OVERRIDE = 26;
/** Active feed source: 0 = sim, 1 = local-rtlsdr, 2 = virtual-adsb. */
export const RS_META_SOURCE_MODE = 27;
/** Playout buffer target in seconds (0 = default 30s). */
export const RS_META_PLAYOUT_BUFFER_S = 28;

export type WeatherOverrideMode = "live" | "clear-day" | "sunset" | "overcast" | "storm" | "night";

export const DEFAULT_RECV = { lat: -33.874, lon: 151.206 };

export function encodeToggleFlag(on: boolean): number {
  return on ? 1 : 2;
}

export function decodeToggleFlag(slotVal: number, defaultOn = true): boolean {
  const r = Math.round(Number.isFinite(slotVal) ? slotVal : 0);
  if (r === 1) return true;
  if (r === 2) return false;
  return defaultOn;
}

export function encodeWeatherOverride(mode: string | undefined): number {
  switch ((mode || "live").toLowerCase()) {
    case "clear-day":
      return 1;
    case "sunset":
      return 2;
    case "overcast":
      return 3;
    case "storm":
      return 4;
    case "night":
      return 5;
    default:
      return 0;
  }
}

export function decodeWeatherOverride(v: number): WeatherOverrideMode {
  switch (Math.round(Number.isFinite(v) ? v : 0)) {
    case 1:
      return "clear-day";
    case 2:
      return "sunset";
    case 3:
      return "overcast";
    case 4:
      return "storm";
    case 5:
      return "night";
    default:
      return "live";
  }
}

export function applyWeatherOverride(
  base: VizRtlSdrWeather,
  mode: WeatherOverrideMode,
): VizRtlSdrWeather {
  if (mode === "live") return base;
  if (mode === "clear-day") {
    return {
      weatherCode: 0,
      cloudCover: 14,
      isDay: true,
      precipMm: 0,
      visibilityM: 25_000,
      windSpeedKmh: 12,
      solarElevationDeg: 44,
      description: "Clear sky (override)",
    };
  }
  if (mode === "sunset") {
    return {
      weatherCode: 2,
      cloudCover: 36,
      isDay: true,
      precipMm: 0,
      visibilityM: 20_000,
      windSpeedKmh: 16,
      solarElevationDeg: 4.5,
      description: "Golden sunset (override)",
    };
  }
  if (mode === "overcast") {
    return {
      weatherCode: 3,
      cloudCover: 88,
      isDay: true,
      precipMm: 0.2,
      visibilityM: 12_000,
      windSpeedKmh: 24,
      solarElevationDeg: 28,
      description: "Overcast (override)",
    };
  }
  if (mode === "storm") {
    return {
      weatherCode: 95,
      cloudCover: 98,
      isDay: true,
      precipMm: 6.5,
      visibilityM: 6_500,
      windSpeedKmh: 52,
      solarElevationDeg: 18,
      description: "Thunderstorm (override)",
    };
  }
  return {
    weatherCode: 1,
    cloudCover: 18,
    isDay: false,
    precipMm: 0,
    visibilityM: 22_000,
    windSpeedKmh: 10,
    solarElevationDeg: -28,
    description: "Clear night (override)",
  };
}

export function solarElevationFallback(lat: number, lon: number, nowSec?: number): number {
  const ts = nowSec ?? Date.now() / 1000;
  const d = new Date(ts * 1000);
  const day = Math.floor((d.getTime() - Date.UTC(d.getUTCFullYear(), 0, 0)) / 86_400_000);
  const hour = d.getUTCHours() + d.getUTCMinutes() / 60 + d.getUTCSeconds() / 3600;
  const decl = 23.45 * Math.sin((Math.PI / 180) * (360 / 365) * (day - 81));
  const latR = (lat * Math.PI) / 180;
  const declR = (decl * Math.PI) / 180;
  const ha = (Math.PI / 180) * (15 * (hour - 12) + lon);
  const sinEl = Math.sin(latR) * Math.sin(declR) + Math.cos(latR) * Math.cos(declR) * Math.cos(ha);
  return (Math.asin(Math.max(-1, Math.min(1, sinEl))) * 180) / Math.PI;
}

export function normaliseWeather(feed: VizRtlSdrFeed | undefined, clock: number): VizRtlSdrWeather {
  const recv = feed?.receiver ?? DEFAULT_RECV;
  const w = feed?.weather;
  const solar =
    typeof w?.solarElevationDeg === "number" && Number.isFinite(w.solarElevationDeg)
      ? w.solarElevationDeg
      : solarElevationFallback(recv.lat, recv.lon, clock);
  return {
    weatherCode: w?.weatherCode ?? (solar > 5 ? 0 : solar < -6 ? 3 : 2),
    cloudCover: w?.cloudCover ?? (solar > 0 ? 20 : 8),
    isDay: w?.isDay ?? solar > -6,
    precipMm: w?.precipMm ?? 0,
    visibilityM: w?.visibilityM ?? 20_000,
    windSpeedKmh: w?.windSpeedKmh ?? 12,
    solarElevationDeg: solar,
    description: w?.description ?? "",
  };
}

export function packWeatherMeta(meta: number[], weather: VizRtlSdrWeather, receiver: { lat: number; lon: number }): void {
  meta[RS_META_CLOUD] = weather.cloudCover / 100;
  meta[RS_META_IS_DAY] = weather.isDay ? 1 : 0;
  meta[RS_META_PRECIP] = Math.min(1, weather.precipMm / 8);
  meta[RS_META_VISIBILITY] = Math.min(1, weather.visibilityM / 25_000);
  meta[RS_META_WIND] = Math.min(1, weather.windSpeedKmh / 80);
  meta[RS_META_SOLAR_EL] = (weather.solarElevationDeg + 90) / 180;
  meta[RS_META_WEATHER_CODE] = weather.weatherCode / 100;
  meta[RS_META_RECV_LAT] = (receiver.lat + 90) / 180;
  meta[RS_META_RECV_LON] = (receiver.lon + 180) / 360;
  meta[RS_META_STORM_PHASE] = 0;
}

export type ParsedWeatherMeta = VizRtlSdrWeather & {
  receiverLat: number;
  receiverLon: number;
  stormPhase: number;
  showGroundLabels: boolean;
  showAircraftLabels: boolean;
  rangeKm: number;
  focusHash: number;
  weatherOverride: WeatherOverrideMode;
  sourceMode: number;
  /** Target aircraft playout buffer depth in seconds (default 30). */
  playoutBufferS: number;
};

export function parseWeatherMeta(read: (slot: number, index: number) => number): ParsedWeatherMeta {
  const latSlot = read(0, RS_META_RECV_LAT);
  const lonSlot = read(0, RS_META_RECV_LON);
  const receiverLat = latSlot > 0 ? latSlot * 180 - 90 : DEFAULT_RECV.lat;
  const receiverLon = lonSlot > 0 ? lonSlot * 360 - 180 : DEFAULT_RECV.lon;
  const solarElevationDeg = read(0, RS_META_SOLAR_EL) * 180 - 90;
  const weatherOverride = decodeWeatherOverride(read(0, RS_META_WEATHER_OVERRIDE));
  const rawWeather: VizRtlSdrWeather = {
    weatherCode: Math.round(read(0, RS_META_WEATHER_CODE) * 100),
    cloudCover: read(0, RS_META_CLOUD) * 100,
    isDay: read(0, RS_META_IS_DAY) >= 0.5,
    precipMm: read(0, RS_META_PRECIP) * 8,
    visibilityM: read(0, RS_META_VISIBILITY) * 25_000,
    windSpeedKmh: read(0, RS_META_WIND) * 80,
    solarElevationDeg,
    description: "",
  };
  const effective = applyWeatherOverride(rawWeather, weatherOverride);
  const rawRange = read(0, RS_META_RANGE_KM);
  const rangeKm = rawRange >= 15 && rawRange <= 250 ? rawRange : 50;
  const rawPlayout = read(0, RS_META_PLAYOUT_BUFFER_S);
  const playoutBufferS =
    rawPlayout >= 1 && rawPlayout <= 45 ? rawPlayout : 30;
  return {
    ...effective,
    receiverLat: Number.isFinite(receiverLat) ? receiverLat : DEFAULT_RECV.lat,
    receiverLon: Number.isFinite(receiverLon) ? receiverLon : DEFAULT_RECV.lon,
    stormPhase: read(0, RS_META_STORM_PHASE),
    showGroundLabels: decodeToggleFlag(read(0, RS_META_SHOW_GROUND_LABELS), true),
    showAircraftLabels: decodeToggleFlag(read(0, RS_META_SHOW_AIRCRAFT_LABELS), true),
    rangeKm,
    focusHash: read(0, RS_META_FOCUS_HASH),
    weatherOverride,
    sourceMode: Math.round(read(0, RS_META_SOURCE_MODE)),
    playoutBufferS,
  };
}

export function isStormCode(code: number): boolean {
  return code === 95 || code === 96 || code === 99;
}

export function isPrecipCode(code: number): boolean {
  return (
    (code >= 51 && code <= 67) ||
    (code >= 71 && code <= 77) ||
    (code >= 80 && code <= 82) ||
    isStormCode(code)
  );
}
