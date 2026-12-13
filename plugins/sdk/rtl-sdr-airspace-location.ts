/**
 * Plugin-config location presets for rtl-sdr-airspace.
 * Keep in sync with service/rtlsdr_location.py `PLUGIN_LOCATION_PRESETS` / `location_patch_from_plugin_config`.
 */

import {
  enrichLocationPlaceMeta,
  formatAirspaceLocationTitle,
  type LocationPlaceMeta,
} from "./rtl-sdr-airspace-airports.ts";

export {
  enrichLocationPlaceMeta,
  formatAirspaceLocationTitle,
  nearestMajorAirport,
  MAJOR_AIRPORTS,
  type LocationPlaceMeta,
  type MajorAirport,
} from "./rtl-sdr-airspace-airports.ts";

export type AirspaceLocationSource = "local" | "virtual";

export type AirspaceLocationId =
  | "local"
  | "sydney"
  | "melbourne"
  | "san-francisco"
  | "saigon"
  | "london"
  | "new-york"
  | "tokyo"
  | "dubai"
  | "singapore"
  | "custom";

export type ResolvedAirspaceLocation = {
  id: AirspaceLocationId;
  source: AirspaceLocationSource;
  lat: number;
  lon: number;
  name: string;
  airport: string;
  iata: string;
  city: string;
  country: string;
  title: string;
};

export type AirspaceLocationPatch = {
  source: AirspaceLocationSource;
  lat: number;
  lon: number;
  name: string;
  airport?: string;
  iata?: string;
  city?: string;
  country?: string;
};

/** Default receiver (local Sydney) — matches backend DEFAULT_* and idle seed. */
export const AIRSPACE_DEFAULT_LOCATION: ResolvedAirspaceLocation = {
  id: "local",
  source: "local",
  lat: -33.874,
  lon: 151.206,
  name: "Sydney, Australia",
  airport: "Sydney Kingsford Smith",
  iata: "SYD",
  city: "Sydney",
  country: "Australia",
  title: "Sydney Kingsford Smith (SYD) · Sydney, Australia",
};

function withTitle(
  partial: Omit<ResolvedAirspaceLocation, "title">,
): ResolvedAirspaceLocation {
  return {
    ...partial,
    title: formatAirspaceLocationTitle(partial),
  };
}

export const AIRSPACE_LOCATION_PRESETS: Readonly<
  Record<Exclude<AirspaceLocationId, "custom">, ResolvedAirspaceLocation>
> = {
  local: { ...AIRSPACE_DEFAULT_LOCATION },
  sydney: withTitle({
    id: "sydney",
    source: "virtual",
    lat: -33.874,
    lon: 151.206,
    name: "Sydney",
    airport: "Sydney Kingsford Smith",
    iata: "SYD",
    city: "Sydney",
    country: "Australia",
  }),
  melbourne: withTitle({
    id: "melbourne",
    source: "virtual",
    lat: -37.669,
    lon: 144.841,
    name: "Melbourne",
    airport: "Melbourne Tullamarine",
    iata: "MEL",
    city: "Melbourne",
    country: "Australia",
  }),
  "san-francisco": withTitle({
    id: "san-francisco",
    source: "virtual",
    // City centre (not SFO airport) — operator-requested coordinates.
    lat: 37.7749,
    lon: -122.4194,
    name: "San Francisco",
    airport: "San Francisco International",
    iata: "SFO",
    city: "San Francisco",
    country: "United States",
  }),
  saigon: withTitle({
    id: "saigon",
    source: "virtual",
    lat: 10.8231,
    lon: 106.6297,
    name: "Ho Chi Minh City (Saigon)",
    airport: "Tan Son Nhat International",
    iata: "SGN",
    city: "Ho Chi Minh City",
    country: "Vietnam",
  }),
  london: withTitle({
    id: "london",
    source: "virtual",
    lat: 51.47,
    lon: -0.4543,
    name: "London",
    airport: "London Heathrow",
    iata: "LHR",
    city: "London",
    country: "United Kingdom",
  }),
  "new-york": withTitle({
    id: "new-york",
    source: "virtual",
    lat: 40.6413,
    lon: -73.7781,
    name: "New York",
    airport: "New York JFK",
    iata: "JFK",
    city: "New York",
    country: "United States",
  }),
  tokyo: withTitle({
    id: "tokyo",
    source: "virtual",
    lat: 35.5494,
    lon: 139.7798,
    name: "Tokyo",
    airport: "Tokyo Haneda",
    iata: "HND",
    city: "Tokyo",
    country: "Japan",
  }),
  dubai: withTitle({
    id: "dubai",
    source: "virtual",
    lat: 25.2532,
    lon: 55.3657,
    name: "Dubai",
    airport: "Dubai International",
    iata: "DXB",
    city: "Dubai",
    country: "United Arab Emirates",
  }),
  singapore: withTitle({
    id: "singapore",
    source: "virtual",
    lat: 1.3644,
    lon: 103.9915,
    name: "Singapore",
    airport: "Singapore Changi",
    iata: "SIN",
    city: "Singapore",
    country: "Singapore",
  }),
};

const LOCATION_IDS = new Set<string>([
  "local",
  "sydney",
  "melbourne",
  "san-francisco",
  "saigon",
  "london",
  "new-york",
  "tokyo",
  "dubai",
  "singapore",
  "custom",
]);

export function isAirspaceLocationId(raw: string | undefined | null): raw is AirspaceLocationId {
  return typeof raw === "string" && LOCATION_IDS.has(raw);
}

function clampLat(n: number): number {
  return Math.max(-85, Math.min(85, n));
}

function clampLon(n: number): number {
  return Math.max(-180, Math.min(180, n));
}

function placeFromCfg(cfg: Record<string, string> | undefined | null): LocationPlaceMeta {
  return {
    airport: (cfg?.locationAirport || "").trim() || undefined,
    city: (cfg?.locationCity || "").trim() || undefined,
    country: (cfg?.locationCountry || "").trim() || undefined,
    name: (cfg?.locationName || "").trim() || undefined,
  };
}

/** Resolve plugin.yml `location` / custom fields into a concrete ADS-B origin. */
export function resolveAirspaceLocation(cfg: Record<string, string> | undefined | null): ResolvedAirspaceLocation {
  const idRaw = (cfg?.location || "local").trim().toLowerCase();
  const id: AirspaceLocationId = isAirspaceLocationId(idRaw) ? idRaw : "local";
  if (id !== "custom") {
    return { ...AIRSPACE_LOCATION_PRESETS[id] };
  }
  const latNum = Number(cfg?.locationLat);
  const lonNum = Number(cfg?.locationLon);
  const lat = Number.isFinite(latNum) ? clampLat(latNum) : AIRSPACE_DEFAULT_LOCATION.lat;
  const lon = Number.isFinite(lonNum) ? clampLon(lonNum) : AIRSPACE_DEFAULT_LOCATION.lon;
  const roundedLat = Math.round(lat * 1e5) / 1e5;
  const roundedLon = Math.round(lon * 1e5) / 1e5;
  const enriched = enrichLocationPlaceMeta(roundedLat, roundedLon, placeFromCfg(cfg));
  return withTitle({
    id: "custom",
    source: "virtual",
    lat: roundedLat,
    lon: roundedLon,
    name: enriched.name,
    airport: enriched.airport,
    iata: enriched.iata,
    city: enriched.city,
    country: enriched.country,
  });
}

/** Body for PUT /api/plugins/rtl-sdr-airspace/location from plugin config. */
export function locationPatchFromPluginConfig(cfg: Record<string, string> | undefined | null): AirspaceLocationPatch {
  const resolved = resolveAirspaceLocation(cfg);
  return {
    source: resolved.source,
    lat: resolved.lat,
    lon: resolved.lon,
    name: resolved.name,
    airport: resolved.airport,
    iata: resolved.iata,
    city: resolved.city,
    country: resolved.country,
  };
}

function placeFieldsFromDoc(doc: {
  airport?: string;
  iata?: string;
  city?: string;
  country?: string;
}): Record<string, string> {
  return {
    locationAirport: (doc.airport || "").trim(),
    locationCity: (doc.city || "").trim(),
    locationCountry: (doc.country || "").trim(),
  };
}

/** Map a backend location doc back onto plugin config keys (HUD / file → settings drawer). */
export function pluginConfigFromLocationDoc(doc: {
  source?: string;
  lat?: number;
  lon?: number;
  name?: string;
  airport?: string;
  iata?: string;
  city?: string;
  country?: string;
}): Record<string, string> {
  const source = String(doc.source || "local").toLowerCase() === "virtual" ? "virtual" : "local";
  const lat = typeof doc.lat === "number" && Number.isFinite(doc.lat) ? doc.lat : AIRSPACE_DEFAULT_LOCATION.lat;
  const lon = typeof doc.lon === "number" && Number.isFinite(doc.lon) ? doc.lon : AIRSPACE_DEFAULT_LOCATION.lon;
  const name = (doc.name || "").trim() || AIRSPACE_DEFAULT_LOCATION.name;

  if (source === "local") {
    return {
      location: "local",
      locationLat: String(AIRSPACE_DEFAULT_LOCATION.lat),
      locationLon: String(AIRSPACE_DEFAULT_LOCATION.lon),
      locationName: AIRSPACE_DEFAULT_LOCATION.name,
      locationAirport: AIRSPACE_DEFAULT_LOCATION.airport,
      locationCity: AIRSPACE_DEFAULT_LOCATION.city,
      locationCountry: AIRSPACE_DEFAULT_LOCATION.country,
    };
  }

  for (const preset of Object.values(AIRSPACE_LOCATION_PRESETS)) {
    if (preset.source !== "virtual") continue;
    // Exact match only (5-dp file precision) — nearby custom coords must stay custom.
    if (Math.abs(preset.lat - lat) < 1e-5 && Math.abs(preset.lon - lon) < 1e-5) {
      return {
        location: preset.id,
        locationLat: String(preset.lat),
        locationLon: String(preset.lon),
        locationName: preset.name,
        locationAirport: preset.airport,
        locationCity: preset.city,
        locationCountry: preset.country,
      };
    }
  }

  const place = placeFieldsFromDoc(doc);
  return {
    location: "custom",
    locationLat: String(Math.round(lat * 1e5) / 1e5),
    locationLon: String(Math.round(lon * 1e5) / 1e5),
    locationName: name.slice(0, 80),
    ...place,
  };
}

/** Stable fingerprint so host sync skips redundant PUTs. */
export function airspaceLocationSyncKey(cfg: Record<string, string> | undefined | null): string {
  const p = locationPatchFromPluginConfig(cfg);
  return `${p.source}|${p.lat.toFixed(5)}|${p.lon.toFixed(5)}|${p.name}|${p.airport || ""}|${p.iata || ""}`;
}
