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

export const DEFAULT_RECV = { lat: -33.874, lon: 151.206 };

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

export type ParsedWeatherMeta = VizRtlSdrWeather & { receiverLat: number; receiverLon: number; stormPhase: number };

export function parseWeatherMeta(read: (slot: number, index: number) => number): ParsedWeatherMeta {
  const latSlot = read(0, RS_META_RECV_LAT);
  const lonSlot = read(0, RS_META_RECV_LON);
  const receiverLat = latSlot > 0 ? latSlot * 180 - 90 : DEFAULT_RECV.lat;
  const receiverLon = lonSlot > 0 ? lonSlot * 360 - 180 : DEFAULT_RECV.lon;
  const solarElevationDeg = read(0, RS_META_SOLAR_EL) * 180 - 90;
  return {
    weatherCode: Math.round(read(0, RS_META_WEATHER_CODE) * 100),
    cloudCover: read(0, RS_META_CLOUD) * 100,
    isDay: read(0, RS_META_IS_DAY) >= 0.5,
    precipMm: read(0, RS_META_PRECIP) * 8,
    visibilityM: read(0, RS_META_VISIBILITY) * 25_000,
    windSpeedKmh: read(0, RS_META_WIND) * 80,
    solarElevationDeg,
    description: "",
    receiverLat: Number.isFinite(receiverLat) ? receiverLat : DEFAULT_RECV.lat,
    receiverLon: Number.isFinite(receiverLon) ? receiverLon : DEFAULT_RECV.lon,
    stormPhase: read(0, RS_META_STORM_PHASE),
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