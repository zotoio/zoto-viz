/**
 * Pure formatters for the airspace top title strip when the camera follows an aircraft.
 * Omits unknown / placeholder fields — never emits "undefined", empty arrows, or junk labels.
 */

/** Generic livery fallback — not a real airline name for the title strip. */
const PLACEHOLDER_AIRLINES = new Set(["commercial airliner", "unknown", "n/a", "na", "-"]);

export type FollowTitleFields = {
  callsign?: string | null;
  /** Distinct flight number when known and different from callsign (omit when unknown). */
  flightNumber?: string | null;
  airlineName?: string | null;
  aircraftType?: string | null;
  registration?: string | null;
  originCity?: string | null;
  destinationCity?: string | null;
  altFt?: number | null;
  gsKt?: number | null;
  heading?: number | null;
  vertRateFpm?: number | null;
};

export type FollowTitleLiveSlots = {
  alt: string;
  trend: string;
  gs: string;
  hdg: string;
};

export type FollowTitleParts = {
  /** Callsign / flight number · airline · type · registration (empty segments omitted). */
  identity: string;
  /** `From → To` when any side is known; empty when neither is. */
  route: string;
  /** Structured live telemetry for fixed-width DOM slots. */
  live: FollowTitleLiveSlots;
  /** Single-line join of identity · route · live (for aria / tooltip). */
  plain: string;
};

/** Trim and drop blank / placeholder strings. */
export function cleanFollowText(value?: string | null): string {
  if (typeof value !== "string") return "";
  const t = value.trim();
  if (!t) return "";
  const lower = t.toLowerCase();
  if (lower === "undefined" || lower === "null" || lower === "unknown" || lower === "n/a" || lower === "na" || lower === "-") {
    return "";
  }
  return t;
}

export function cleanAirlineName(value?: string | null): string {
  const t = cleanFollowText(value);
  if (!t) return "";
  if (PLACEHOLDER_AIRLINES.has(t.toLowerCase())) return "";
  return t;
}

export function cleanAircraftType(value?: string | null): string {
  const t = cleanFollowText(value);
  if (!t) return "";
  if (t.toLowerCase() === "unknown" || t === "?" || t === "N/A") return "";
  return t.toUpperCase();
}

export function cleanRegistration(value?: string | null): string {
  const t = cleanFollowText(value);
  if (!t) return "";
  return t.toUpperCase().replace(/\s+/g, "");
}

/**
 * Prefer a trimmed callsign; when missing, fall back to a distinct flight number.
 * Never invent ICAO hex placeholders here — callers supply identity.
 */
export function formatFollowCallsignLine(callsign?: string | null, flightNumber?: string | null): string {
  const cs = cleanFollowText(callsign).toUpperCase().replace(/\s+/g, "");
  const fn = cleanFollowText(flightNumber).toUpperCase().replace(/\s+/g, "");
  if (cs && fn && fn !== cs) return `${cs} · ${fn}`;
  return cs || fn;
}

/** Vertical trend glyph from vertical rate (fpm). Calm deadband matches aircraft tags. */
export function formatVerticalTrend(vertRateFpm?: number | null): string {
  const vr = typeof vertRateFpm === "number" && Number.isFinite(vertRateFpm) ? vertRateFpm : 0;
  if (vr > 160) return "↗";
  if (vr < -160) return "↘";
  return "→";
}

export function formatFollowAltitudeFt(altFt?: number | null): string {
  if (typeof altFt !== "number" || !Number.isFinite(altFt)) return "";
  const ft = Math.max(0, Math.round(altFt / 50) * 50);
  return `${ft.toLocaleString("en-US")} ft`;
}

export function formatFollowGroundSpeedKt(gsKt?: number | null): string {
  if (typeof gsKt !== "number" || !Number.isFinite(gsKt)) return "";
  return `${Math.round(Math.max(0, gsKt))} kt`;
}

export function formatFollowHeadingDeg(heading?: number | null): string {
  if (typeof heading !== "number" || !Number.isFinite(heading)) return "";
  const hdg = String(Math.round(((heading % 360) + 360) % 360)).padStart(3, "0");
  return `${hdg}°`;
}

/** Format `From → To`. Empty when neither city is known (no lone `→`). */
export function formatFollowRouteLine(originCity?: string | null, destinationCity?: string | null): string {
  const from = cleanFollowText(originCity);
  const to = cleanFollowText(destinationCity);
  if (from && to) return `${from} → ${to}`;
  if (from) return `${from} →`;
  if (to) return `→ ${to}`;
  return "";
}

export function formatFollowIdentity(fields: FollowTitleFields): string {
  const call = formatFollowCallsignLine(fields.callsign, fields.flightNumber);
  const airline = cleanAirlineName(fields.airlineName);
  const type = cleanAircraftType(fields.aircraftType);
  const reg = cleanRegistration(fields.registration);
  const typeReg = type && reg ? `${type} ${reg}` : type || reg;
  return [call, airline, typeReg].filter(Boolean).join(" · ");
}

export function formatFollowLiveSlots(fields: FollowTitleFields): FollowTitleLiveSlots {
  return {
    alt: formatFollowAltitudeFt(fields.altFt),
    trend: formatVerticalTrend(fields.vertRateFpm),
    gs: formatFollowGroundSpeedKt(fields.gsKt),
    hdg: formatFollowHeadingDeg(fields.heading),
  };
}

export function formatFollowLivePlain(live: FollowTitleLiveSlots): string {
  const parts = [live.alt, live.trend, live.gs, live.hdg].filter(Boolean);
  return parts.join(" · ");
}

/** Build identity / route / live parts for the follow title strip. */
export function formatFollowTitleParts(fields: FollowTitleFields): FollowTitleParts {
  const identity = formatFollowIdentity(fields);
  const route = formatFollowRouteLine(fields.originCity, fields.destinationCity);
  const live = formatFollowLiveSlots(fields);
  const livePlain = formatFollowLivePlain(live);
  const plain = [identity, route, livePlain].filter(Boolean).join(" · ");
  return { identity, route, live, plain };
}

/** True when there is enough identity to show a follow title (not just live numbers). */
export function hasFollowTitleIdentity(fields: FollowTitleFields): boolean {
  return Boolean(formatFollowCallsignLine(fields.callsign, fields.flightNumber));
}
