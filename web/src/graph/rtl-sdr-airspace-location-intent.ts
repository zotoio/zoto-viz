/**
 * Host-side intent so a Settings / HUD location PUT updates scenery terrain + HUD
 * on the same switch — without waiting for the next collector tick or a remount.
 */

export type AirspaceLocationIntent = {
  lat: number;
  lon: number;
  name: string;
  title?: string;
  airport?: string;
  iata?: string;
  city?: string;
  country?: string;
  source?: "local" | "virtual";
};

let intent: AirspaceLocationIntent | null = null;

export function setAirspaceLocationIntent(next: AirspaceLocationIntent): void {
  if (!Number.isFinite(next.lat) || !Number.isFinite(next.lon)) return;
  intent = {
    lat: next.lat,
    lon: next.lon,
    name: (next.name || "").trim(),
    title: (next.title || "").trim() || undefined,
    airport: (next.airport || "").trim() || undefined,
    iata: (next.iata || "").trim().toUpperCase() || undefined,
    city: (next.city || "").trim() || undefined,
    country: (next.country || "").trim() || undefined,
    source: next.source === "local" || next.source === "virtual" ? next.source : undefined,
  };
}

export function peekAirspaceLocationIntent(): AirspaceLocationIntent | null {
  return intent;
}

export function clearAirspaceLocationIntent(): void {
  intent = null;
}

/** Drop the intent once packed meta / feed has caught up to it. */
export function clearAirspaceLocationIntentIfNear(lat: number, lon: number, eps = 0.05): void {
  if (!intent) return;
  if (Math.hypot(lat - intent.lat, lon - intent.lon) < eps) {
    intent = null;
  }
}
