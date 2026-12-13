/** Airline livery + airframe class & brand specifications from ADS-B callsigns (offline, zero fetches). */

/** Base slot divisor (kept at 10 for UBO slot compatibility: liveryId / 10). */
export const RS_LIVERY_COUNT = 10;
export const RS_LIVERY_MAX_ID = 10;

export enum LiveryId {
  Default = 0,
  Qantas = 1,
  VirginAustralia = 2,
  Jetstar = 3,
  Rex = 4,
  Singapore = 5,
  AirNewZealand = 6,
  Emirates = 7,
  Qatar = 8,
  CathayPacific = 9,
  AirAsia = 10,
}

export enum AirframeClass {
  Jet = 0,
  Regional = 1,
}

export type LiverySpec = {
  id: LiveryId;
  airframe: AirframeClass;
  airlineName: string;
  /** Default ICAO aircraft type code when ADS-B feed omits type. */
  defaultType: string;
  /** Primary fuselage title printed along upper cabin. */
  titleText: string;
  /** Optional subtitle printed near windows/forward cabin. */
  subtitleText?: string;
  fuselage: string;
  tail: string;
  accent: string;
  belly: string;
  engine: string;
  cheatline: string;
  windowBand: string;
  winglet: string;
  /** Base fuselage metalness (0.14 gloss paint vs ~0.68 brushed Jetstar aluminum). */
  fuselageMetalness: number;
  fuselageRoughness: number;
  /** High-contrast accent colour for per-aircraft HUD telemetry callout badges. */
  hudAccent: string;
};

const DEFAULT_LIVERIES: Record<LiveryId, Omit<LiverySpec, "id" | "airframe">> = {
  [LiveryId.Default]: {
    airlineName: "Commercial Airliner",
    defaultType: "B738",
    titleText: "AIRLINE",
    fuselage: "#eff3f8",
    tail: "#2c5f8a",
    accent: "#5aa8e8",
    belly: "#ccd6e2",
    engine: "#d2dae4",
    cheatline: "#3b7cb8",
    windowBand: "#182330",
    winglet: "#2c5f8a",
    fuselageMetalness: 0.16,
    fuselageRoughness: 0.24,
    hudAccent: "#67c3ff",
  },
  [LiveryId.Qantas]: {
    airlineName: "Qantas",
    defaultType: "B738",
    titleText: "QANTAS",
    subtitleText: "Spirit of Australia",
    fuselage: "#f8f9fb",
    tail: "#e40000",
    accent: "#e40000",
    belly: "#d2d7de",
    engine: "#f2f4f7",
    cheatline: "#c4cbd4",
    windowBand: "#14181f",
    winglet: "#e40000",
    fuselageMetalness: 0.14,
    fuselageRoughness: 0.2,
    hudAccent: "#ff3b3b",
  },
  [LiveryId.VirginAustralia]: {
    airlineName: "Virgin Australia",
    defaultType: "B738",
    titleText: "virgin australia",
    fuselage: "#f7f8fa",
    tail: "#d80b27",
    accent: "#d80b27",
    belly: "#dce1e7",
    engine: "#d80b27",
    cheatline: "#c8ced6",
    windowBand: "#191e26",
    winglet: "#d80b27",
    fuselageMetalness: 0.15,
    fuselageRoughness: 0.21,
    hudAccent: "#ff2d55",
  },
  [LiveryId.Jetstar]: {
    airlineName: "Jetstar",
    defaultType: "A320",
    titleText: "Jetstar",
    fuselage: "#bfc6ce",
    tail: "#ff5100",
    accent: "#ff5100",
    belly: "#ff5100",
    engine: "#c4cbd2",
    cheatline: "#ff661a",
    windowBand: "#1b2028",
    winglet: "#ff5100",
    fuselageMetalness: 0.64,
    fuselageRoughness: 0.26,
    hudAccent: "#ff7a1a",
  },
  [LiveryId.Rex]: {
    airlineName: "Rex",
    defaultType: "SF34",
    titleText: "rex.",
    subtitleText: "Regional Express",
    fuselage: "#f8f9fc",
    tail: "#00338d",
    accent: "#f2b705",
    belly: "#e5eaf2",
    engine: "#00338d",
    cheatline: "#f2b705",
    windowBand: "#141d30",
    winglet: "#00338d",
    fuselageMetalness: 0.15,
    fuselageRoughness: 0.23,
    hudAccent: "#f5c542",
  },
  [LiveryId.Singapore]: {
    airlineName: "Singapore Airlines",
    defaultType: "A359",
    titleText: "SINGAPORE AIRLINES",
    fuselage: "#f7f8fb",
    tail: "#0b2972",
    accent: "#d4a43a",
    belly: "#e4e8ef",
    engine: "#eef1f6",
    cheatline: "#0b2972",
    windowBand: "#151c28",
    winglet: "#0b2972",
    fuselageMetalness: 0.15,
    fuselageRoughness: 0.21,
    hudAccent: "#e5b84b",
  },
  [LiveryId.AirNewZealand]: {
    airlineName: "Air New Zealand",
    defaultType: "A20N",
    titleText: "AIR NEW ZEALAND",
    fuselage: "#f4f6f8",
    tail: "#111317",
    accent: "#d0d7e0",
    belly: "#191c22",
    engine: "#e8ecf0",
    cheatline: "#14171c",
    windowBand: "#101318",
    winglet: "#111317",
    fuselageMetalness: 0.18,
    fuselageRoughness: 0.2,
    hudAccent: "#cfd8e6",
  },
  [LiveryId.Emirates]: {
    airlineName: "Emirates",
    defaultType: "B77W",
    titleText: "Emirates",
    fuselage: "#f7f8fa",
    tail: "#d21034",
    accent: "#d4a843",
    belly: "#d21034",
    engine: "#f0f2f5",
    cheatline: "#007a3d",
    windowBand: "#192028",
    winglet: "#d21034",
    fuselageMetalness: 0.16,
    fuselageRoughness: 0.2,
    hudAccent: "#eab949",
  },
  [LiveryId.Qatar]: {
    airlineName: "Qatar Airways",
    defaultType: "A35K",
    titleText: "QATAR",
    fuselage: "#e6e9ef",
    tail: "#5c0632",
    accent: "#5c0632",
    belly: "#d3d8e0",
    engine: "#e0e4eb",
    cheatline: "#5c0632",
    windowBand: "#1a202a",
    winglet: "#5c0632",
    fuselageMetalness: 0.2,
    fuselageRoughness: 0.23,
    hudAccent: "#c84d82",
  },
  [LiveryId.CathayPacific]: {
    airlineName: "Cathay Pacific",
    defaultType: "A359",
    titleText: "CATHAY PACIFIC",
    fuselage: "#f4f6f7",
    tail: "#006564",
    accent: "#006564",
    belly: "#dde3e6",
    engine: "#eef2f4",
    cheatline: "#007a78",
    windowBand: "#162026",
    winglet: "#006564",
    fuselageMetalness: 0.15,
    fuselageRoughness: 0.22,
    hudAccent: "#28b8ad",
  },
  [LiveryId.AirAsia]: {
    airlineName: "AirAsia",
    defaultType: "A320",
    titleText: "AirAsia",
    fuselage: "#f8f9fb",
    tail: "#e30613",
    accent: "#e30613",
    belly: "#e30613",
    engine: "#e30613",
    cheatline: "#e30613",
    windowBand: "#1a1e24",
    winglet: "#e30613",
    fuselageMetalness: 0.15,
    fuselageRoughness: 0.2,
    hudAccent: "#ff3344",
  },
};

function callsignPrefix(callsign: string): string {
  const t = callsign.trim().toUpperCase();
  if (t.length >= 3) return t.slice(0, 3);
  return t;
}

export function mapCallsignToLivery(callsign: string): { liveryId: LiveryId; airframe: AirframeClass } {
  const p = callsignPrefix(callsign);
  switch (p) {
    case "QFA":
    case "QLK":
    case "QJE":
      return { liveryId: LiveryId.Qantas, airframe: AirframeClass.Jet };
    case "VOZ":
    case "VIR":
      return { liveryId: LiveryId.VirginAustralia, airframe: AirframeClass.Jet };
    case "JST":
    case "JSA":
    case "JJP":
      return { liveryId: LiveryId.Jetstar, airframe: AirframeClass.Jet };
    case "RXA":
    case "SLK":
      return { liveryId: LiveryId.Rex, airframe: AirframeClass.Regional };
    case "SIA":
    case "BAW":
    case "ANA":
    case "AFR":
    case "UAL":
    case "DLH":
      return { liveryId: LiveryId.Singapore, airframe: AirframeClass.Jet };
    case "ANZ":
      return { liveryId: LiveryId.AirNewZealand, airframe: AirframeClass.Jet };
    case "UAE":
    case "JAL":
    case "AAL":
      return { liveryId: LiveryId.Emirates, airframe: AirframeClass.Jet };
    case "QTR":
    case "DAL":
      return { liveryId: LiveryId.Qatar, airframe: AirframeClass.Jet };
    case "CPA":
      return { liveryId: LiveryId.CathayPacific, airframe: AirframeClass.Jet };
    case "AXM":
    case "XAX":
    case "AWQ":
    case "SWA":
      return { liveryId: LiveryId.AirAsia, airframe: AirframeClass.Jet };
    default:
      return { liveryId: LiveryId.Default, airframe: AirframeClass.Jet };
  }
}

export function getLiverySpec(liveryId: LiveryId): LiverySpec {
  const row = DEFAULT_LIVERIES[liveryId] ?? DEFAULT_LIVERIES[LiveryId.Default]!;
  const airframe = liveryId === LiveryId.Rex ? AirframeClass.Regional : AirframeClass.Jet;
  return { id: liveryId, airframe, ...row };
}

/** Stable 0..1 id for correlating slot rows across sorted RSSI reordering. */
export function trackHash01(icao: string): number {
  let h = 2166136261;
  for (let i = 0; i < icao.length; i++) {
    h ^= icao.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  // Round-trip through Float32 so host Float32Array slot packing and live-feed
  // Map lookups always share the same key (double→float32 truncates ~±0.03–0.06 at 1e6 scale).
  return Math.fround((h >>> 0) / 4294967296);
}

/** Integer track key used for Maps / trail rings — must wrap both sides in fround. */
export function trackKeyFromHash01(hash01: number): number {
  return Math.round(Math.fround(hash01) * 1e6);
}

export function liveryIdFromSlot(v: number): LiveryId {
  const id = Math.round(v * RS_LIVERY_COUNT);
  return Math.max(0, Math.min(RS_LIVERY_MAX_ID, id)) as LiveryId;
}

export function vertRateNorm(vertRateFpm: number): number {
  return Math.max(0, Math.min(1, (vertRateFpm + 3000) / 6000));
}

export function vertRateFromNorm(v: number): number {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0.5));
  return clamped * 6000 - 3000;
}
