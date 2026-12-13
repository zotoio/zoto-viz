/**
 * Plugin-config location presets for rtl-sdr-airspace.
 * Keep in sync with service/rtlsdr_location.py `plugin_location_presets` / `location_patch_from_plugin_config`.
 */

export type AirspaceLocationSource = "local" | "virtual";

export type AirspaceLocationId =
  | "local"
  | "sydney"
  | "melbourne"
  | "san-francisco"
  | "saigon"
  | "custom";

export type ResolvedAirspaceLocation = {
  id: AirspaceLocationId;
  source: AirspaceLocationSource;
  lat: number;
  lon: number;
  name: string;
};

export type AirspaceLocationPatch = {
  source: AirspaceLocationSource;
  lat: number;
  lon: number;
  name: string;
};

/** Default receiver (local Sydney) — matches backend DEFAULT_* and idle seed. */
export const AIRSPACE_DEFAULT_LOCATION: ResolvedAirspaceLocation = {
  id: "local",
  source: "local",
  lat: -33.874,
  lon: 151.206,
  name: "Sydney, Australia",
};

export const AIRSPACE_LOCATION_PRESETS: Readonly<Record<Exclude<AirspaceLocationId, "custom">, ResolvedAirspaceLocation>> = {
  local: { ...AIRSPACE_DEFAULT_LOCATION },
  sydney: {
    id: "sydney",
    source: "virtual",
    lat: -33.874,
    lon: 151.206,
    name: "Sydney",
  },
  melbourne: {
    id: "melbourne",
    source: "virtual",
    lat: -37.669,
    lon: 144.841,
    name: "Melbourne",
  },
  "san-francisco": {
    id: "san-francisco",
    source: "virtual",
    // City centre (not SFO airport) — operator-requested coordinates.
    lat: 37.7749,
    lon: -122.4194,
    name: "San Francisco",
  },
  saigon: {
    id: "saigon",
    source: "virtual",
    lat: 10.8231,
    lon: 106.6297,
    name: "Ho Chi Minh City (Saigon)",
  },
};

const LOCATION_IDS = new Set<string>([
  "local",
  "sydney",
  "melbourne",
  "san-francisco",
  "saigon",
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
  const name = (cfg?.locationName || "").trim() || `${lat.toFixed(4)}, ${lon.toFixed(4)}`;
  return {
    id: "custom",
    source: "virtual",
    lat: Math.round(lat * 1e5) / 1e5,
    lon: Math.round(lon * 1e5) / 1e5,
    name: name.slice(0, 80),
  };
}

/** Body for PUT /api/plugins/rtl-sdr-airspace/location from plugin config. */
export function locationPatchFromPluginConfig(cfg: Record<string, string> | undefined | null): AirspaceLocationPatch {
  const resolved = resolveAirspaceLocation(cfg);
  return {
    source: resolved.source,
    lat: resolved.lat,
    lon: resolved.lon,
    name: resolved.name,
  };
}

/** Map a backend location doc back onto plugin config keys (HUD / file → settings drawer). */
export function pluginConfigFromLocationDoc(doc: {
  source?: string;
  lat?: number;
  lon?: number;
  name?: string;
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
      };
    }
  }

  return {
    location: "custom",
    locationLat: String(Math.round(lat * 1e5) / 1e5),
    locationLon: String(Math.round(lon * 1e5) / 1e5),
    locationName: name.slice(0, 80),
  };
}

/** Stable fingerprint so host sync skips redundant PUTs. */
export function airspaceLocationSyncKey(cfg: Record<string, string> | undefined | null): string {
  const p = locationPatchFromPluginConfig(cfg);
  return `${p.source}|${p.lat.toFixed(5)}|${p.lon.toFixed(5)}|${p.name}`;
}
