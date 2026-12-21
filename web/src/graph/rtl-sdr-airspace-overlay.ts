import * as THREE from "three";
import { llToLocal, RS_HORIZ_METRES, RS_WORLD_SPAN } from "../../../plugins/sdk/rtl-sdr-airspace-geo";
import {
  formatAirspaceLocationTitle,
  pluginConfigFromLocationDoc,
} from "../../../plugins/sdk/rtl-sdr-airspace-location";
import { apiFetch } from "../core/http";
import { writePluginConfig } from "../plugins/plugin";
import {
  formatFollowTitleParts,
  hasFollowTitleIdentity,
  type FollowTitleFields,
} from "./rtl-sdr-airspace-follow-title";
import { setAirspaceLocationIntent } from "./rtl-sdr-airspace-location-intent";
import { createAirspaceRadio } from "./rtl-sdr-airspace-radio";

export type GroundPlace = {
  name: string;
  lat: number;
  lon: number;
  kind: "airport" | "city" | "town" | "suburb" | "landmark";
  importance: number;
  worldX: number;
  worldZ: number;
  stalkHeight: number;
};

export type AircraftLabelInput = {
  hash: number;
  callsign: string;
  /** Distinct flight number when known and different from callsign. */
  flightNumber?: string;
  airlineName: string;
  aircraftType: string;
  /** Tail registration when known (e.g. VH-VZX). */
  registration?: string;
  hudAccent: string;
  x: number;
  y: number;
  z: number;
  altFt: number;
  gsKt: number;
  heading: number;
  vertRateFpm: number;
  lat: number;
  lon: number;
  squawk?: string;
  /** Published route origin city when known (omit when absent — never empty/`undefined` text). */
  originCity?: string;
  /** Published route destination city when known. */
  destinationCity?: string;
  isFollowed: boolean;
  opacity: number;
};

export type AirspaceHudStatus = {
  source: "local" | "virtual" | "sim";
  live: boolean;
  simulated: boolean;
  locationName: string;
  /** Formatted `Airport (IATA) · City, Country` title (top-centre overlay). */
  locationTitle?: string;
  locationAirport?: string;
  locationIata?: string;
  locationCity?: string;
  locationCountry?: string;
  /**
   * True until GET /location (or a seeded Settings location / live feed) resolves.
   * HUD must not show Sydney defaults or LOCAL·DEMO during this window.
   */
  locationPending?: boolean;
  lat: number;
  lon: number;
  aircraftCount: number;
  cameraPhase: string;
  followedCallsign?: string;
  /** Optional `From → To` for the followed aircraft (shown in the follow cam tag). */
  followedRoute?: string;
  mode: "adsb" | "spectrum";
  rangeKm: number;
  bufferDelayMs?: number;
  bufferJitterMs?: number;
  bufferTargetMs?: number;
  bufferSpanMs?: number;
  interpolatingCount?: number;
};

/** Extra gap below the measured header so the title clearly breathes (ultrawide-safe). */
export const LOCATION_TITLE_BELOW_BAR_PX = 24;
/** Mosaic panes already start under the header — same visual breathing room. */
export const LOCATION_TITLE_MOSAIC_TOP_PX = 24;
/** Calm live telemetry refresh while following (~2 Hz). */
export const FOLLOW_TITLE_LIVE_HZ = 2;

export type GeocodeCandidate = {
  name: string;
  displayName: string;
  lat: number;
  lon: number;
  country?: string;
};

const QUICK_PRESETS: readonly GeocodeCandidate[] = [
  { name: "Sydney", displayName: "Sydney, Australia", lat: -33.874, lon: 151.206, country: "Australia" },
  { name: "London Heathrow", displayName: "London Heathrow Airport (LHR)", lat: 51.47, lon: -0.4543, country: "UK" },
  { name: "New York JFK", displayName: "New York JFK Airport (JFK)", lat: 40.6413, lon: -73.7781, country: "USA" },
  { name: "Tokyo Haneda", displayName: "Tokyo Haneda Airport (HND)", lat: 35.5494, lon: 139.7798, country: "Japan" },
  { name: "Los Angeles", displayName: "Los Angeles LAX", lat: 33.9416, lon: -118.4085, country: "USA" },
  { name: "Paris", displayName: "Paris Charles de Gaulle (CDG)", lat: 49.0097, lon: 2.5479, country: "France" },
];

/** Instant built-in fallback places so stalks & town names paint on frame 1 even before /places responds. */
const FALLBACK_HUB_PLACES: readonly Omit<GroundPlace, "worldX" | "worldZ" | "stalkHeight">[] = [
  // Sydney & NSW
  { name: "Sydney", lat: -33.8688, lon: 151.2093, kind: "city", importance: 10 },
  { name: "Sydney Airport (SYD)", lat: -33.9461, lon: 151.1772, kind: "airport", importance: 10 },
  { name: "Parramatta", lat: -33.815, lon: 151.0011, kind: "city", importance: 9 },
  { name: "Manly", lat: -33.7969, lon: 151.284, kind: "town", importance: 8 },
  { name: "Bondi", lat: -33.8915, lon: 151.2767, kind: "suburb", importance: 8 },
  { name: "Cronulla", lat: -34.0574, lon: 151.1522, kind: "town", importance: 8 },
  { name: "Penrith", lat: -33.7507, lon: 150.6877, kind: "city", importance: 9 },
  { name: "Chatswood", lat: -33.7969, lon: 151.1831, kind: "suburb", importance: 7 },
  { name: "Liverpool", lat: -33.9209, lon: 150.9231, kind: "town", importance: 8 },
  { name: "Campbelltown", lat: -34.065, lon: 150.8142, kind: "town", importance: 8 },
  { name: "Katoomba", lat: -33.7124, lon: 150.3119, kind: "town", importance: 9 },
  { name: "Wollongong", lat: -34.4278, lon: 150.8931, kind: "city", importance: 9 },
  { name: "Gosford", lat: -33.4269, lon: 151.3417, kind: "city", importance: 9 },
  { name: "Sydney Harbour", lat: -33.8548, lon: 151.236, kind: "landmark", importance: 8 },
  { name: "Botany Bay", lat: -33.989, lon: 151.196, kind: "landmark", importance: 8 },
  { name: "Bankstown Airport", lat: -33.9244, lon: 150.9883, kind: "airport", importance: 8 },
  { name: "Hornsby", lat: -33.7025, lon: 151.0994, kind: "town", importance: 7 },
  { name: "Palm Beach", lat: -33.601, lon: 151.321, kind: "landmark", importance: 7 },
  // London Heathrow
  { name: "London", lat: 51.5074, lon: -0.1278, kind: "city", importance: 10 },
  { name: "Heathrow (LHR)", lat: 51.47, lon: -0.4543, kind: "airport", importance: 10 },
  { name: "Gatwick (LGW)", lat: 51.1537, lon: -0.1821, kind: "airport", importance: 9 },
  { name: "Windsor", lat: 51.4839, lon: -0.6044, kind: "town", importance: 8 },
  { name: "Reading", lat: 51.4543, lon: -0.9781, kind: "city", importance: 8 },
  { name: "Guildford", lat: 51.2362, lon: -0.5704, kind: "town", importance: 8 },
  { name: "Croydon", lat: 51.3762, lon: -0.0982, kind: "town", importance: 8 },
  { name: "Canary Wharf", lat: 51.5054, lon: -0.0235, kind: "landmark", importance: 8 },
  // New York JFK
  { name: "New York City", lat: 40.7128, lon: -74.006, kind: "city", importance: 10 },
  { name: "JFK Airport (JFK)", lat: 40.6413, lon: -73.7781, kind: "airport", importance: 10 },
  { name: "LaGuardia (LGA)", lat: 40.7769, lon: -73.874, kind: "airport", importance: 9 },
  { name: "Newark (EWR)", lat: 40.6895, lon: -74.1745, kind: "airport", importance: 9 },
  { name: "Manhattan", lat: 40.7831, lon: -73.9712, kind: "landmark", importance: 9 },
  { name: "Brooklyn", lat: 40.6782, lon: -73.9442, kind: "suburb", importance: 8 },
  // Tokyo Haneda
  { name: "Tokyo", lat: 35.6762, lon: 139.6503, kind: "city", importance: 10 },
  { name: "Haneda (HND)", lat: 35.5494, lon: 139.7798, kind: "airport", importance: 10 },
  { name: "Yokohama", lat: 35.4437, lon: 139.638, kind: "city", importance: 9 },
  { name: "Kawasaki", lat: 35.5308, lon: 139.703, kind: "city", importance: 8 },
  { name: "Chiba", lat: 35.6074, lon: 140.1065, kind: "city", importance: 8 },
  { name: "Tokyo Bay", lat: 35.48, lon: 139.88, kind: "landmark", importance: 8 },
  // Los Angeles
  { name: "Los Angeles", lat: 34.0522, lon: -118.2437, kind: "city", importance: 10 },
  { name: "LAX Airport (LAX)", lat: 33.9416, lon: -118.4085, kind: "airport", importance: 10 },
  { name: "Santa Monica", lat: 34.0195, lon: -118.4912, kind: "town", importance: 8 },
  { name: "Long Beach", lat: 33.7701, lon: -118.1937, kind: "city", importance: 9 },
  { name: "Pasadena", lat: 34.1478, lon: -118.1445, kind: "city", importance: 8 },
  // Paris
  { name: "Paris", lat: 48.8566, lon: 2.3522, kind: "city", importance: 10 },
  { name: "Charles de Gaulle (CDG)", lat: 49.0097, lon: 2.5479, kind: "airport", importance: 10 },
  { name: "Paris Orly (ORY)", lat: 48.7262, lon: 2.3652, kind: "airport", importance: 9 },
  { name: "Versailles", lat: 48.8049, lon: 2.1204, kind: "town", importance: 8 },
];

const OVERLAY_STYLE_ID = "rtl-sdr-airspace-overlay-css";

function ensureOverlayStyles(): void {
  if (typeof document === "undefined" || document.getElementById(OVERLAY_STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = OVERLAY_STYLE_ID;
  style.textContent = `
.rs-overlay-root {
  position: absolute;
  inset: 0;
  pointer-events: none;
  overflow: hidden;
  z-index: 4;
  font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
}
.rs-overlay-svg {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
}
.rs-ac-tag {
  position: absolute;
  top: 0;
  left: 0;
  min-width: 158px;
  max-width: 230px;
  padding: 5px 8px 5px 9px;
  border-radius: 6px;
  background: rgba(7, 13, 25, 0.80);
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
  border: 1px solid rgba(152, 198, 240, 0.28);
  border-left: 3px solid #67c3ff;
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.42);
  color: #f1f6ff;
  font-variant-numeric: tabular-nums;
  line-height: 1.28;
  will-change: transform;
  pointer-events: none;
}
.rs-ac-tag.is-followed {
  background: rgba(8, 17, 34, 0.88);
  border-color: rgba(168, 220, 255, 0.56);
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.56);
}
.rs-ac-l1 {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11.5px;
  font-weight: 700;
  letter-spacing: 0.03em;
  color: #ffffff;
}
.rs-ac-type {
  font-size: 9.5px;
  font-weight: 600;
  padding: 1px 4px;
  border-radius: 3px;
  background: rgba(255, 255, 255, 0.12);
  color: #cde6ff;
}
.rs-ac-route {
  margin-top: 1px;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.02em;
  color: #9fd4ff;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.rs-ac-l2 {
  margin-top: 2px;
  font-size: 10.5px;
  font-weight: 600;
  color: #bce4ff;
  white-space: nowrap;
}
.rs-ac-l3 {
  margin-top: 1px;
  font-size: 9.5px;
  color: rgba(196, 218, 242, 0.84);
  white-space: nowrap;
}
.rs-town-tag {
  position: absolute;
  top: 0;
  left: 0;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: 999px;
  background: rgba(9, 17, 30, 0.72);
  backdrop-filter: blur(5px);
  -webkit-backdrop-filter: blur(5px);
  border: 1px solid rgba(140, 206, 238, 0.34);
  color: #e4f3ff;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.02em;
  white-space: nowrap;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.35);
  will-change: transform;
  pointer-events: none;
}
.rs-town-tag.kind-airport {
  border-color: rgba(250, 204, 92, 0.56);
  color: #ffe9b0;
  background: rgba(22, 18, 10, 0.78);
}
.rs-town-tag.kind-city {
  font-size: 10.5px;
  font-weight: 700;
  border-color: rgba(132, 224, 255, 0.52);
  color: #ffffff;
}
.rs-location-title {
  position: absolute;
  /* Sit below the measured header (--bar-h), never under #bar chrome.
     +24px leaves ~12px more air than the original 12px offset (Andrew). */
  top: calc(var(--bar-h, 76px) + 24px);
  left: 50%;
  transform: translateX(-50%);
  max-width: min(1100px, calc(100% - 64px));
  min-height: 1.35em;
  padding: 8px 20px;
  border-radius: 10px;
  background: rgba(8, 14, 26, 0.48);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  border: 1px solid rgba(170, 210, 245, 0.28);
  color: #f4f8ff;
  font-size: clamp(15px, 0.55vw, 22px);
  font-weight: 600;
  letter-spacing: 0.025em;
  line-height: 1.35;
  text-align: center;
  text-shadow:
    0 1px 2px rgba(0, 0, 0, 0.85),
    0 2px 10px rgba(0, 0, 0, 0.55),
    0 0 1px rgba(0, 0, 0, 0.95);
  pointer-events: none;
  z-index: 5;
  overflow: hidden;
  font-variant-numeric: tabular-nums;
}
/* Mosaic panes already start under the header — do not double-offset. */
body.mosaic .rs-location-title {
  top: 24px;
}
.rs-location-title[hidden] {
  display: none;
}
.rs-location-title-stack {
  position: relative;
  display: grid;
  justify-items: center;
  align-items: center;
}
.rs-location-title-stack > .rs-lt-pane {
  grid-area: 1 / 1;
  max-width: 100%;
  transition: opacity 0.45s ease;
  opacity: 0;
  pointer-events: none;
}
.rs-location-title-stack > .rs-lt-pane.is-active {
  opacity: 1;
}
.rs-lt-airport {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.rs-lt-follow {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  align-items: baseline;
  gap: 0.35em 0.75em;
  white-space: normal;
}
.rs-lt-id {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 100%;
}
.rs-lt-route {
  white-space: nowrap;
  opacity: 0.92;
  font-weight: 500;
}
.rs-lt-live {
  display: inline-flex;
  align-items: baseline;
  gap: 0.55em;
  font-variant-numeric: tabular-nums;
  font-feature-settings: "tnum" 1;
  white-space: nowrap;
}
.rs-lt-alt { min-width: 9.5ch; text-align: right; }
.rs-lt-trend { min-width: 1.2ch; text-align: center; }
.rs-lt-gs { min-width: 6.5ch; text-align: right; }
.rs-lt-hdg { min-width: 4.5ch; text-align: right; }
.rs-hud-wrap {
  position: absolute;
  left: 14px;
  bottom: 58px;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
  pointer-events: none;
  z-index: 6;
}
.rs-hud-pill {
  pointer-events: auto;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 6px 11px;
  border-radius: 8px;
  background: rgba(7, 13, 25, 0.80);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  border: 1px solid rgba(140, 194, 238, 0.32);
  color: #eaf4ff;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.42);
  cursor: pointer;
}
.rs-hud-pill:hover {
  border-color: rgba(168, 224, 255, 0.62);
}
.rs-hud-bar {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}
.rs-radio[hidden] { display: none; }
.rs-radio.playing { color: #69f2c7; border-color: #50c6ac; }
.rs-radio-panel p { margin: 6px 0 10px; line-height: 1.45; color: #bbd5ec; }
.rs-radio-panel label { display: flex; align-items: center; gap: 8px; }
.rs-radio-panel input[type=range] { flex: 1; accent-color: #75d9ef; }
.rs-radio-panel [data-radio="local"] { margin-top: 8px; }
.rs-radio-panel [role=status]:not(:empty) { display: block; margin-top: 6px; color: #9bdff7; }
.rs-hud-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex-shrink: 0;
}
.rs-hud-badge {
  font-weight: 800;
  font-size: 9.5px;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  padding: 1px 5px;
  border-radius: 4px;
}
.rs-hud-loc {
  font-weight: 600;
  color: #ffffff;
}
.rs-hud-meta {
  color: rgba(190, 218, 244, 0.82);
  font-size: 10px;
}
.rs-hud-pop {
  pointer-events: auto;
  width: 310px;
  padding: 10px;
  border-radius: 10px;
  background: rgba(8, 15, 29, 0.94);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  border: 1px solid rgba(145, 200, 244, 0.36);
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.58);
  color: #e8f3ff;
  font-size: 11px;
}
.rs-hud-modes {
  display: flex;
  gap: 6px;
  margin-bottom: 8px;
}
.rs-hud-btn {
  flex: 1;
  padding: 5px 8px;
  border-radius: 6px;
  border: 1px solid rgba(140, 194, 238, 0.28);
  background: rgba(255, 255, 255, 0.06);
  color: #cfe6ff;
  font-size: 10.5px;
  font-weight: 600;
  cursor: pointer;
}
.rs-hud-btn.active {
  background: rgba(52, 148, 235, 0.34);
  border-color: rgba(114, 202, 255, 0.8);
  color: #ffffff;
}
.rs-hud-search-row {
  display: flex;
  gap: 5px;
  margin-bottom: 7px;
}
.rs-hud-input {
  flex: 1;
  min-width: 0;
  padding: 5px 8px;
  border-radius: 6px;
  border: 1px solid rgba(140, 194, 238, 0.34);
  background: rgba(3, 8, 16, 0.85);
  color: #ffffff;
  font-size: 11px;
  outline: none;
}
.rs-hud-input:focus {
  border-color: #6bc4ff;
}
.rs-hud-presets {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-bottom: 6px;
}
.rs-hud-chip {
  padding: 3px 7px;
  border-radius: 999px;
  border: 1px solid rgba(140, 194, 238, 0.28);
  background: rgba(255, 255, 255, 0.07);
  color: #d8ecff;
  font-size: 10px;
  cursor: pointer;
}
.rs-hud-chip:hover {
  background: rgba(74, 164, 240, 0.28);
  color: #ffffff;
}
.rs-hud-results {
  display: flex;
  flex-direction: column;
  gap: 3px;
  max-height: 136px;
  overflow-y: auto;
}
.rs-hud-res-row {
  text-align: left;
  padding: 5px 7px;
  border-radius: 5px;
  border: 1px solid transparent;
  background: rgba(255, 255, 255, 0.05);
  color: #e6f2ff;
  font-size: 10.5px;
  cursor: pointer;
}
.rs-hud-res-row:hover {
  background: rgba(74, 164, 240, 0.25);
  border-color: rgba(130, 200, 250, 0.45);
}
`;
  document.head.appendChild(style);
}

function networkEnabled(): boolean {
  if (typeof process !== "undefined" && process.env.VITEST === "true") return false;
  const env =
    typeof import.meta !== "undefined"
      ? (import.meta as ImportMeta & { env?: { VITEST?: boolean; MODE?: string } }).env
      : undefined;
  if (env?.VITEST || env?.MODE === "test") return false;
  return true;
}

function formatAltitudeLine(altFt: number, vertRateFpm: number, gsKt: number, heading: number): string {
  const ft = Math.max(0, Math.round(altFt / 50) * 50);
  const fl = ft >= 10_000 ? ` (FL${Math.round(ft / 100)})` : "";
  const trend = vertRateFpm > 160 ? "↗" : vertRateFpm < -160 ? "↘" : "→";
  const kt = Math.round(Math.max(0, gsKt));
  const hdg = String(Math.round(((heading % 360) + 360) % 360)).padStart(3, "0");
  return `${ft.toLocaleString("en-US")} ft${fl} ${trend} · ${kt} kt · ${hdg}°`;
}

function formatCoordLine(lat: number, lon: number, vertRateFpm: number, squawk?: string): string {
  const vr = Math.abs(vertRateFpm) >= 120 ? ` · ${vertRateFpm > 0 ? "+" : ""}${Math.round(vertRateFpm)} fpm` : "";
  const sq = squawk ? ` · SQ ${squawk}` : "";
  return `${lat.toFixed(3)}°, ${lon.toFixed(3)}°${vr}${sq}`;
}

/** Format `From → To` for aircraft labels. Empty when neither city is known (no lone `→`). */
export function formatRouteLine(originCity?: string, destinationCity?: string): string {
  const from = typeof originCity === "string" ? originCity.trim() : "";
  const to = typeof destinationCity === "string" ? destinationCity.trim() : "";
  if (from && to) return `${from} → ${to}`;
  if (from) return `${from} →`;
  if (to) return `→ ${to}`;
  return "";
}

function stalkHeightForKind(kind: GroundPlace["kind"], importance: number): number {
  if (kind === "airport") return 26;
  if (kind === "city") return importance >= 10 ? 25 : 21;
  if (kind === "landmark") return 19;
  if (kind === "town") return 17;
  return 14;
}

type Rect2D = { x: number; y: number; w: number; h: number };

function rectsOverlap(a: Rect2D, b: Rect2D, pad = 6): boolean {
  return !(
    a.x + a.w + pad < b.x ||
    b.x + b.w + pad < a.x ||
    a.y + a.h + pad < b.y ||
    b.y + b.h + pad < a.y
  );
}

export type AirspaceOverlayController = {
  /** Update receiver coordinates to resolve ground town/airport places around `(lat, lon)`. */
  syncPlaces(lat: number, lon: number, rangeKm: number): void;
  /** Current resolved ground places in local world space (used by 3D stalk geometry). */
  getPlaces(): readonly GroundPlace[];
  /**
   * Project aircraft telemetry tags + ground town labels onto the viewport for this frame.
   * Returns indices of non-culled visible ground places so 3D stalks match labels 1:1.
   */
  render(params: {
    container: HTMLElement | null;
    camera: THREE.Camera;
    aircraft: readonly AircraftLabelInput[];
    showAircraftLabels: boolean;
    showGroundLabels: boolean;
    isFollowShot: boolean;
    surfaceYAt: (wx: number, wz: number) => number;
    hud: AirspaceHudStatus;
  }): number[];
  setHidden(hidden: boolean): void;
  dispose(): void;
};

export function createAirspaceOverlay(): AirspaceOverlayController {
  let hostEl: HTMLElement | null = null;
  let rootEl: HTMLDivElement | null = null;
  let svgEl: SVGSVGElement | null = null;
  let acLayerEl: HTMLDivElement | null = null;
  let townLayerEl: HTMLDivElement | null = null;
  let hudWrapEl: HTMLDivElement | null = null;
  let locationTitleEl: HTMLDivElement | null = null;
  let locationTitleAirportEl: HTMLDivElement | null = null;
  let locationTitleFollowEl: HTMLDivElement | null = null;
  let locationTitleIdEl: HTMLSpanElement | null = null;
  let locationTitleRouteEl: HTMLSpanElement | null = null;
  let locationTitleAltEl: HTMLSpanElement | null = null;
  let locationTitleTrendEl: HTMLSpanElement | null = null;
  let locationTitleGsEl: HTMLSpanElement | null = null;
  let locationTitleHdgEl: HTMLSpanElement | null = null;
  let radio: ReturnType<typeof createAirspaceRadio> | null = null;
  let hudPillEl: HTMLButtonElement | null = null;
  let hudPopEl: HTMLDivElement | null = null;
  let popOpen = false;
  let searchResults: GeocodeCandidate[] = [];
  let searchBusy = false;
  let lastHudSig = "";
  let lastTitleMode: "airport" | "follow" | "hidden" = "hidden";
  let lastFollowIdentitySig = "";
  /** Hash of the aircraft whose title is currently shown — forces atomic refresh on retarget. */
  let lastFollowTitleHash: number | null = null;
  let lastFollowLiveMs = 0;
  let lastFollowLiveSig = "";

  const acPool = new Map<number, HTMLDivElement>();
  /** Town labels keyed by stable place id (lat/lon) — avoids index-swap flicker when declutter order changes. */
  const townPool = new Map<string, HTMLDivElement>();
  /** Sticky last-chosen screen rect per aircraft hash for hysteresis against declutter jitter. */
  const acStickyRect = new Map<number, Rect2D>();
  /** Subpixel-smoothed aircraft reticle + tag screen positions (attachment stability). */
  const acScreenSmooth = new Map<number, { sx: number; sy: number; tx: number; ty: number }>();
  const townScreenSmooth = new Map<string, { x: number; y: number }>();
  const acFade = new Map<number, number>();
  const townFade = new Map<string, number>();

  let places: GroundPlace[] = [];
  let lastPlacesKey = "";
  let placesAbort: AbortController | null = null;
  let disposed = false;
  let lastOverlayMs = 0;

  const proj = new THREE.Vector3();

  function dampScreen(current: number, target: number, dt: number, tau: number): number {
    const a = 1 - Math.exp(-Math.max(0, dt) / Math.max(0.001, tau));
    return current + (target - current) * a;
  }

  function placeId(p: GroundPlace): string {
    return `${p.lat.toFixed(4)},${p.lon.toFixed(4)}`;
  }

  function buildPlacesFromRaw(
    raw: ReadonlyArray<{ name: string; lat: number; lon: number; kind: string; importance: number }>,
    originLat: number,
    originLon: number,
    rangeKm: number,
  ): GroundPlace[] {
    const horizMetres = Math.max(25_000, Math.min(180_000, rangeKm * 1000));
    const maxWorldR = RS_WORLD_SPAN * 1.48;
    const out: GroundPlace[] = [];
    for (const r of raw) {
      const [xm, , zm] = llToLocal(r.lat, r.lon, { lat: originLat, lon: originLon });
      const wx = (xm / horizMetres) * RS_WORLD_SPAN;
      const wz = (zm / horizMetres) * RS_WORLD_SPAN;
      if (Math.hypot(wx, wz) > maxWorldR) continue;
      const kind: GroundPlace["kind"] =
        r.kind === "airport" || r.kind === "city" || r.kind === "town" || r.kind === "suburb" || r.kind === "landmark"
          ? r.kind
          : "town";
      const imp = Math.max(1, Math.min(10, Number(r.importance) || 5));
      out.push({
        name: r.name,
        lat: r.lat,
        lon: r.lon,
        kind,
        importance: imp,
        worldX: wx,
        worldZ: wz,
        stalkHeight: stalkHeightForKind(kind, imp),
      });
    }
    out.sort((a, b) => b.importance - a.importance || Math.hypot(a.worldX, a.worldZ) - Math.hypot(b.worldX, b.worldZ));
    return out.slice(0, 40);
  }

  function syncPlaces(lat: number, lon: number, rangeKm: number): void {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
    const key = `${lat.toFixed(2)}:${lon.toFixed(2)}:${Math.round(rangeKm)}`;
    if (key === lastPlacesKey) return;
    lastPlacesKey = key;

    // Drop stale town pins from the previous virtual location so labels don't linger.
    for (const el of townPool.values()) el.remove();
    townPool.clear();
    townFade.clear();
    townScreenSmooth.clear();

    // Immediately populate from built-in hub catalog so ground labels appear on frame 1
    places = buildPlacesFromRaw(FALLBACK_HUB_PLACES, lat, lon, rangeKm);

    if (!networkEnabled() || disposed) return;
    placesAbort?.abort();
    const ctrl = new AbortController();
    placesAbort = ctrl;
    const radKm = Math.max(55, Math.min(130, Math.round(rangeKm * 1.4)));
    void apiFetch(
      `/api/plugins/rtl-sdr-airspace/places?lat=${lat.toFixed(4)}&lon=${lon.toFixed(4)}&radiusKm=${radKm}`,
      { signal: ctrl.signal },
    )
      .then((res) => (res.ok ? res.json() : null))
      .then((doc: { places?: Array<{ name: string; lat: number; lon: number; kind: string; importance: number }> } | null) => {
        if (disposed || ctrl.signal.aborted || !doc?.places?.length) return;
        places = buildPlacesFromRaw(doc.places, lat, lon, rangeKm);
      })
      .catch(() => {
        /* fallback catalog stays active */
      });
  }

  async function applyLocationPatch(patch: Record<string, unknown>): Promise<void> {
    if (!networkEnabled()) return;
    try {
      const res = await apiFetch("/api/plugins/rtl-sdr-airspace/location", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      if (res.ok) {
        const doc = (await res.json()) as {
          source?: string;
          lat?: number;
          lon?: number;
          name?: string;
          title?: string;
          airport?: string;
          iata?: string;
          city?: string;
          country?: string;
        };
        if (typeof doc.lat === "number" && typeof doc.lon === "number") {
          setAirspaceLocationIntent({
            lat: doc.lat,
            lon: doc.lon,
            name: doc.name || "",
            title: doc.title,
            airport: doc.airport,
            iata: doc.iata,
            city: doc.city,
            country: doc.country,
            source: String(doc.source || "").toLowerCase() === "virtual" ? "virtual" : "local",
          });
        }
        try {
          writePluginConfig("rtl-sdr-airspace", pluginConfigFromLocationDoc(doc));
        } catch {
          /* ignore storage failures */
        }
      }
    } catch {
      /* ignore transient offline error */
    }
  }

  function renderPopoverContent(hud: AirspaceHudStatus): void {
    if (!hudPopEl) return;
    hudPopEl.replaceChildren();

    const modeRow = document.createElement("div");
    modeRow.className = "rs-hud-modes";
    const localBtn = document.createElement("button");
    localBtn.type = "button";
    localBtn.className = `rs-hud-btn${hud.source !== "virtual" ? " active" : ""}`;
    localBtn.textContent = "Local RTL-SDR";
    localBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      void applyLocationPatch({ source: "local" });
    });

    const virtBtn = document.createElement("button");
    virtBtn.type = "button";
    virtBtn.className = `rs-hud-btn${hud.source === "virtual" ? " active" : ""}`;
    virtBtn.textContent = "Virtual ADS-B";
    virtBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      void applyLocationPatch({ source: "virtual", lat: hud.lat, lon: hud.lon, name: hud.locationName });
    });
    modeRow.append(localBtn, virtBtn);

    const searchRow = document.createElement("div");
    searchRow.className = "rs-hud-search-row";
    const input = document.createElement("input");
    input.type = "search";
    input.className = "rs-hud-input";
    input.placeholder = "Search city, airport, or lat, lon…";
    input.setAttribute("data-airspace-place-input", "1");

    const goBtn = document.createElement("button");
    goBtn.type = "button";
    goBtn.className = "rs-hud-btn";
    goBtn.style.flex = "0 0 auto";
    goBtn.textContent = searchBusy ? "…" : "Search";

    const runSearch = async () => {
      const q = input.value.trim();
      if (!q || !networkEnabled()) return;
      searchBusy = true;
      goBtn.textContent = "…";
      try {
        const res = await apiFetch(`/api/plugins/rtl-sdr-airspace/geocode?q=${encodeURIComponent(q)}`);
        const doc = (await res.json()) as { results?: GeocodeCandidate[] };
        searchResults = Array.isArray(doc.results) ? doc.results : [];
        renderResults();
      } catch {
        searchResults = [];
      } finally {
        searchBusy = false;
        goBtn.textContent = "Search";
      }
    };

    goBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      void runSearch();
    });
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") {
        e.preventDefault();
        void runSearch();
      }
    });
    searchRow.append(input, goBtn);

    const presetsEl = document.createElement("div");
    presetsEl.className = "rs-hud-presets";
    for (const p of QUICK_PRESETS) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "rs-hud-chip";
      chip.textContent = p.name;
      chip.addEventListener("click", (e) => {
        e.stopPropagation();
        void applyLocationPatch({ source: "virtual", lat: p.lat, lon: p.lon, name: p.name });
        popOpen = false;
        if (hudPopEl) hudPopEl.hidden = true;
      });
      presetsEl.appendChild(chip);
    }

    const resEl = document.createElement("div");
    resEl.className = "rs-hud-results";
    const renderResults = () => {
      resEl.replaceChildren();
      for (const r of searchResults) {
        const row = document.createElement("button");
        row.type = "button";
        row.className = "rs-hud-res-row";
        row.textContent = `${r.name} · ${r.lat.toFixed(3)}°, ${r.lon.toFixed(3)}°`;
        row.title = r.displayName;
        row.addEventListener("click", (e) => {
          e.stopPropagation();
          void applyLocationPatch({ source: "virtual", lat: r.lat, lon: r.lon, name: r.name });
          popOpen = false;
          if (hudPopEl) hudPopEl.hidden = true;
        });
        resEl.appendChild(row);
      }
    };
    renderResults();

    hudPopEl.append(modeRow, searchRow, presetsEl, resEl);
  }

  function ensureMounted(container: HTMLElement): void {
    if (typeof document === "undefined") return;
    if (hostEl === container && rootEl && container.contains(rootEl)) return;
    radio?.dispose();
    lastHudSig = "";
    popOpen = false;
    if (rootEl) rootEl.remove();
    ensureOverlayStyles();
    hostEl = container;

    rootEl = document.createElement("div");
    rootEl.className = "rs-overlay-root";
    rootEl.setAttribute("data-airspace-overlay", "1");

    svgEl = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svgEl.setAttribute("class", "rs-overlay-svg");

    townLayerEl = document.createElement("div");
    acLayerEl = document.createElement("div");

    hudWrapEl = document.createElement("div");
    hudWrapEl.className = "rs-hud-wrap";

    hudPopEl = document.createElement("div");
    hudPopEl.className = "rs-hud-pop";
    hudPopEl.hidden = true;
    hudPopEl.addEventListener("pointerdown", (e) => e.stopPropagation());
    hudPopEl.addEventListener("wheel", (e) => e.stopPropagation());

    hudPillEl = document.createElement("button");
    hudPillEl.type = "button";
    hudPillEl.className = "rs-hud-pill";
    hudPillEl.setAttribute("data-airspace-hud-badge", "1");
    hudPillEl.title = "Click to switch between Local RTL-SDR and Virtual ADS-B locations";
    hudPillEl.addEventListener("pointerdown", (e) => e.stopPropagation());
    hudPillEl.addEventListener("click", (e) => {
      e.stopPropagation();
      popOpen = !popOpen;
      if (hudPopEl) hudPopEl.hidden = !popOpen;
    });

    locationTitleEl = document.createElement("div");
    locationTitleEl.className = "rs-location-title";
    locationTitleEl.setAttribute("data-airspace-location-title", "1");
    locationTitleEl.setAttribute("aria-live", "polite");

    const stack = document.createElement("div");
    stack.className = "rs-location-title-stack";

    locationTitleAirportEl = document.createElement("div");
    locationTitleAirportEl.className = "rs-lt-pane rs-lt-airport";
    locationTitleAirportEl.setAttribute("data-airspace-title-airport", "1");
    locationTitleAirportEl.setAttribute("aria-hidden", "true");

    locationTitleFollowEl = document.createElement("div");
    locationTitleFollowEl.className = "rs-lt-pane rs-lt-follow";
    locationTitleFollowEl.setAttribute("data-airspace-title-follow", "1");
    locationTitleFollowEl.setAttribute("aria-hidden", "true");

    locationTitleIdEl = document.createElement("span");
    locationTitleIdEl.className = "rs-lt-id";
    locationTitleIdEl.setAttribute("data-airspace-title-id", "1");

    locationTitleRouteEl = document.createElement("span");
    locationTitleRouteEl.className = "rs-lt-route";
    locationTitleRouteEl.setAttribute("data-airspace-title-route", "1");
    locationTitleRouteEl.hidden = true;

    const liveEl = document.createElement("span");
    liveEl.className = "rs-lt-live";
    liveEl.setAttribute("data-airspace-title-live", "1");

    locationTitleAltEl = document.createElement("span");
    locationTitleAltEl.className = "rs-lt-alt";
    locationTitleTrendEl = document.createElement("span");
    locationTitleTrendEl.className = "rs-lt-trend";
    locationTitleGsEl = document.createElement("span");
    locationTitleGsEl.className = "rs-lt-gs";
    locationTitleHdgEl = document.createElement("span");
    locationTitleHdgEl.className = "rs-lt-hdg";
    liveEl.append(locationTitleAltEl, locationTitleTrendEl, locationTitleGsEl, locationTitleHdgEl);

    locationTitleFollowEl.append(locationTitleIdEl, locationTitleRouteEl, liveEl);
    stack.append(locationTitleAirportEl, locationTitleFollowEl);
    locationTitleEl.appendChild(stack);

    lastTitleMode = "hidden";
    lastFollowIdentitySig = "";
    lastFollowTitleHash = null;
    lastFollowLiveMs = 0;
    lastFollowLiveSig = "";

    radio = createAirspaceRadio();
    const bar = document.createElement("div");
    bar.className = "rs-hud-bar";
    bar.append(hudPillEl, radio.button);
    hudWrapEl.append(hudPopEl, radio.panel, bar);
    rootEl.append(svgEl, townLayerEl, acLayerEl, locationTitleEl, hudWrapEl);
    container.appendChild(rootEl);
  }

  function resolveLocationTitle(hud: AirspaceHudStatus): string {
    const explicit = (hud.locationTitle || "").trim();
    if (explicit) return explicit;
    return formatAirspaceLocationTitle({
      airport: hud.locationAirport,
      iata: hud.locationIata,
      city: hud.locationCity,
      country: hud.locationCountry,
      name: hud.locationName,
    });
  }

  function setTitleMode(mode: "airport" | "follow" | "hidden"): void {
    if (!locationTitleEl || !locationTitleAirportEl || !locationTitleFollowEl) return;
    if (mode === "hidden") {
      locationTitleEl.hidden = true;
      locationTitleAirportEl.classList.remove("is-active");
      locationTitleFollowEl.classList.remove("is-active");
      locationTitleAirportEl.setAttribute("aria-hidden", "true");
      locationTitleFollowEl.setAttribute("aria-hidden", "true");
      lastTitleMode = "hidden";
      return;
    }
    locationTitleEl.hidden = false;
    const showAirport = mode === "airport";
    locationTitleAirportEl.classList.toggle("is-active", showAirport);
    locationTitleFollowEl.classList.toggle("is-active", !showAirport);
    // Opacity alone leaves the inactive pane in the a11y tree (aria-live would read both).
    locationTitleAirportEl.setAttribute("aria-hidden", showAirport ? "false" : "true");
    locationTitleFollowEl.setAttribute("aria-hidden", showAirport ? "true" : "false");
    lastTitleMode = mode;
  }

  function writeFollowLiveSlots(fields: FollowTitleFields, force: boolean, nowMs: number): void {
    if (!locationTitleAltEl || !locationTitleTrendEl || !locationTitleGsEl || !locationTitleHdgEl) return;
    const minIntervalMs = 1000 / FOLLOW_TITLE_LIVE_HZ;
    if (!force && nowMs - lastFollowLiveMs < minIntervalMs) return;
    const parts = formatFollowTitleParts(fields);
    const liveSig = `${parts.live.alt}|${parts.live.trend}|${parts.live.gs}|${parts.live.hdg}`;
    if (!force && liveSig === lastFollowLiveSig) {
      lastFollowLiveMs = nowMs;
      return;
    }
    lastFollowLiveMs = nowMs;
    lastFollowLiveSig = liveSig;
    locationTitleAltEl.textContent = parts.live.alt;
    locationTitleTrendEl.textContent = parts.live.trend;
    locationTitleGsEl.textContent = parts.live.gs;
    locationTitleHdgEl.textContent = parts.live.hdg;
    locationTitleAltEl.hidden = !parts.live.alt;
    locationTitleGsEl.hidden = !parts.live.gs;
    locationTitleHdgEl.hidden = !parts.live.hdg;
    if (locationTitleEl) locationTitleEl.title = parts.plain;
  }

  function updateLocationTitleStrip(
    hud: AirspaceHudStatus,
    followed: AircraftLabelInput | null,
    nowMs: number,
  ): void {
    if (!locationTitleEl || !locationTitleAirportEl || !locationTitleFollowEl) return;
    const pending = hud.locationPending === true;
    const airportTitle = pending ? "" : resolveLocationTitle(hud);
    const following =
      !pending &&
      hud.mode === "adsb" &&
      followed !== null &&
      (hud.cameraPhase === "follow" || hud.cameraPhase === "to-follow") &&
      followed.isFollowed &&
      hasFollowTitleIdentity(followed);

    if (following && followed) {
      const fields: FollowTitleFields = {
        callsign: followed.callsign,
        flightNumber: followed.flightNumber,
        airlineName: followed.airlineName,
        aircraftType: followed.aircraftType,
        registration: followed.registration,
        originCity: followed.originCity,
        destinationCity: followed.destinationCity,
        altFt: followed.altFt,
        gsKt: followed.gsKt,
        heading: followed.heading,
        vertRateFpm: followed.vertRateFpm,
      };
      const parts = formatFollowTitleParts(fields);
      const idSig = `${parts.identity}|${parts.route}`;
      // Retarget or first enter: identity + live must flip together (no stale altitude).
      const aircraftChanged = lastFollowTitleHash !== followed.hash;
      const forceAll = lastTitleMode !== "follow" || aircraftChanged;
      if (forceAll || idSig !== lastFollowIdentitySig) {
        lastFollowIdentitySig = idSig;
        lastFollowTitleHash = followed.hash;
        if (locationTitleIdEl) locationTitleIdEl.textContent = parts.identity;
        if (locationTitleRouteEl) {
          locationTitleRouteEl.textContent = parts.route;
          locationTitleRouteEl.hidden = !parts.route;
        }
      }
      writeFollowLiveSlots(fields, forceAll, nowMs);
      setTitleMode("follow");
      return;
    }

    lastFollowIdentitySig = "";
    lastFollowTitleHash = null;
    lastFollowLiveSig = "";
    if (!pending && hud.mode === "adsb" && airportTitle) {
      if (locationTitleAirportEl.textContent !== airportTitle) {
        locationTitleAirportEl.textContent = airportTitle;
      }
      locationTitleEl.title = airportTitle;
      setTitleMode("airport");
      return;
    }
    setTitleMode("hidden");
  }

  function updateHud(hud: AirspaceHudStatus, followed: AircraftLabelInput | null, nowMs: number): void {
    if (!hudPillEl) return;
    const pending = hud.locationPending === true;
    const coordsReady = Number.isFinite(hud.lat) && Number.isFinite(hud.lon);
    radio?.update(
      !pending && hud.mode === "adsb" && coordsReady
        ? `${hud.source}:${hud.lat.toFixed(3)}:${hud.lon.toFixed(3)}`
        : "",
    );
    const title = pending ? "" : resolveLocationTitle(hud);
    const followKey = followed
      ? `${followed.hash}|${followed.callsign}|${followed.flightNumber ?? ""}|${followed.registration ?? ""}|${followed.originCity ?? ""}|${followed.destinationCity ?? ""}`
      : "";
    const bufBucket = hud.bufferDelayMs ? Math.round(hud.bufferDelayMs / 100) : 0;
    const sig = `${hud.source}|${hud.live}|${hud.simulated}|${pending}|${hud.locationName}|${title}|${coordsReady ? hud.lat.toFixed(3) : "—"}|${coordsReady ? hud.lon.toFixed(3) : "—"}|${hud.aircraftCount}|${hud.cameraPhase}|${hud.followedCallsign ?? ""}|${hud.followedRoute ?? ""}|${followKey}|${hud.mode}|${hud.rangeKm}|${bufBucket}|${lastTitleMode}`;
    // Always refresh the title strip (2 Hz live + cross-fade) even when the HUD pill sig is stable.
    updateLocationTitleStrip(hud, followed, nowMs);
    if (sig === lastHudSig) return;
    lastHudSig = sig;

    if (pending) {
      hudPillEl.title = "Resolving airspace location…";
      hudPillEl.innerHTML =
        `<span class="rs-hud-dot" style="background:#8aa4c0;box-shadow:0 0 8px #8aa4c0"></span>` +
        `<span class="rs-hud-badge" style="background:rgba(120,150,180,0.22);color:#c5d6ea">LOCATING</span>` +
        `<span class="rs-hud-loc">Resolving location…</span>` +
        `<span class="rs-hud-meta">waiting for /location</span>`;
      return;
    }

    const isVirtual = hud.source === "virtual";
    const isLive = hud.live && !hud.simulated;
    const dotColor = isVirtual ? (isLive ? "#2ee6c5" : "#f5b841") : isLive ? "#45e66f" : "#64b5ff";
    const badgeBg = isVirtual ? "rgba(32, 186, 172, 0.24)" : isLive ? "rgba(44, 198, 92, 0.24)" : "rgba(80, 152, 230, 0.24)";
    const badgeLabel = isVirtual
      ? isLive
        ? "VIRTUAL ADS-B"
        : "VIRTUAL · SIM"
      : isLive
        ? "LOCAL RTL-SDR"
        : "LOCAL · DEMO";
    const camTag =
      hud.cameraPhase === "follow" && hud.followedCallsign
        ? hud.followedRoute
          ? `FOLLOW ${hud.followedCallsign} · ${hud.followedRoute}`
          : `FOLLOW ${hud.followedCallsign}`
        : hud.cameraPhase.toUpperCase();
    const targetS =
      hud.bufferTargetMs && hud.bufferTargetMs > 0 ? (hud.bufferTargetMs / 1000).toFixed(1) : "30.0";
    const spanS =
      hud.bufferSpanMs && hud.bufferSpanMs > 0 ? (hud.bufferSpanMs / 1000).toFixed(1) : undefined;
    // Show active capture depth (span) when it differs from delay — adaptive sparse extension.
    const bufTag =
      hud.bufferDelayMs && hud.bufferDelayMs > 0
        ? spanS
          ? ` · buf ${spanS}s/${(hud.bufferDelayMs / 1000).toFixed(1)}s`
          : ` · buf ${(hud.bufferDelayMs / 1000).toFixed(1)}s`
        : "";
    hudPillEl.title =
      `Click to switch Local RTL-SDR / Virtual ADS-B location` +
      (hud.bufferDelayMs !== undefined
        ? ` · Playout buffer: ${(hud.bufferDelayMs / 1000).toFixed(1)}s` +
          ` (target ${targetS}s` +
          (spanS ? `, capture ${spanS}s` : "") +
          `, jitter ±${hud.bufferJitterMs ?? 0} ms, ${hud.interpolatingCount ?? 0}/${hud.aircraftCount} spline-buffered)`
        : "");

    const coordTag = coordsReady ? `${hud.lat.toFixed(3)}°, ${hud.lon.toFixed(3)}° · ` : "";
    hudPillEl.innerHTML =
      `<span class="rs-hud-dot" style="background:${dotColor};box-shadow:0 0 8px ${dotColor}"></span>` +
      `<span class="rs-hud-badge" style="background:${badgeBg};color:${dotColor}">${badgeLabel}</span>` +
      `<span class="rs-hud-loc">${escapeHtml(hud.locationName)}</span>` +
      `<span class="rs-hud-meta">${coordTag}${hud.aircraftCount} ac · ${escapeHtml(camTag)}${bufTag}</span>`;

    if (hudPopEl && !popOpen) {
      renderPopoverContent(hud);
    }
  }

  function render(params: {
    container: HTMLElement | null;
    camera: THREE.Camera;
    aircraft: readonly AircraftLabelInput[];
    showAircraftLabels: boolean;
    showGroundLabels: boolean;
    isFollowShot: boolean;
    surfaceYAt: (wx: number, wz: number) => number;
    hud: AirspaceHudStatus;
  }): number[] {
    if (!params.container || typeof document === "undefined" || disposed) return [];
    ensureMounted(params.container);
    if (!rootEl || !svgEl || !acLayerEl || !townLayerEl) return [];

    const w = params.container.clientWidth || 1280;
    const h = params.container.clientHeight || 720;
    if (w < 40 || h < 40) return [];

    const nowMs =
      typeof performance !== "undefined" && typeof performance.now === "function"
        ? performance.now()
        : Date.now();
    const overlayDt =
      lastOverlayMs > 0 ? Math.max(0, Math.min(0.05, (nowMs - lastOverlayMs) / 1000)) : 1 / 60;
    lastOverlayMs = nowMs;

    const followed = params.aircraft.find((ac) => ac.isFollowed) ?? null;
    updateHud(params.hud, followed, nowMs);

    const barH =
      typeof getComputedStyle === "function"
        ? parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--bar-h")) || 76
        : 76;
    const mosaic = Boolean(document.body?.classList.contains("mosaic"));
    const titleTop = mosaic ? LOCATION_TITLE_MOSAIC_TOP_PX : barH + LOCATION_TITLE_BELOW_BAR_PX;
    const occupied: Rect2D[] = [
      // Reserve bottom-left for HUD pill, header band, and top-centre title under --bar-h
      { x: 0, y: h - 56, w: 480, h: 56 },
      { x: 0, y: 0, w, h: Math.max(42, barH) },
      { x: Math.max(0, w * 0.5 - 560), y: titleTop, w: Math.min(1100, w), h: 56 },
    ];
    const svgParts: string[] = [];
    const seenAc = new Set<number>();

    // 1. Per-aircraft live telemetry callout tags (priority over ground labels!)
    if (params.showAircraftLabels && params.hud.mode === "adsb") {
      const sortedAc = [...params.aircraft].sort((a, b) => (b.isFollowed ? 1 : 0) - (a.isFollowed ? 1 : 0) || b.y - a.y);
      for (const ac of sortedAc) {
        if (ac.opacity < 0.08) continue;
        proj.set(ac.x, ac.y, ac.z).project(params.camera);
        if (proj.z < -1 || proj.z > 1) continue;
        const sx = (proj.x * 0.5 + 0.5) * w;
        const sy = (-proj.y * 0.5 + 0.5) * h;
        if (sx < -40 || sx > w + 40 || sy < -40 || sy > h + 40) continue;

        seenAc.add(ac.hash);
        let el = acPool.get(ac.hash);
        if (!el) {
          el = document.createElement("div");
          el.className = "rs-ac-tag";
          el.setAttribute("data-airspace-aircraft-label", "1");
          acLayerEl.appendChild(el);
          acPool.set(ac.hash, el);
        }
        el.classList.toggle("is-followed", ac.isFollowed);
        el.style.borderLeftColor = ac.hudAccent;

        const title = ac.callsign || `ICAO-${ac.hash.toString(16).slice(0, 6).toUpperCase()}`;
        const route = formatRouteLine(ac.originCity, ac.destinationCity);
        const l2 = formatAltitudeLine(ac.altFt, ac.vertRateFpm, ac.gsKt, ac.heading);
        const l3 = formatCoordLine(ac.lat, ac.lon, ac.vertRateFpm, ac.squawk);
        const html =
          `<div class="rs-ac-l1"><span>${escapeHtml(title)}</span><span class="rs-ac-type">${escapeHtml(ac.aircraftType)}</span></div>` +
          (route ? `<div class="rs-ac-route">${escapeHtml(route)}</div>` : "") +
          `<div class="rs-ac-l2">${escapeHtml(l2)}</div>` +
          `<div class="rs-ac-l3">${escapeHtml(l3)}</div>`;
        if (el.dataset.sig !== html) {
          el.innerHTML = html;
          el.dataset.sig = html;
        }

        const tagW = 198;
        const tagH = route ? 66 : 54;
        // Candidate offset vectors around the aircraft so callouts never obscure the 3D airframe
        const baseDx = ac.isFollowed ? 84 : 34;
        const baseDy = ac.isFollowed ? -86 : -44;
        const candidates: Array<[number, number]> = [
          [sx + baseDx, sy + baseDy],
          [sx - tagW - baseDx * 0.8, sy + baseDy],
          [sx + baseDx, sy + 24],
          [sx - tagW - baseDx * 0.8, sy + 24],
          [sx - tagW * 0.5, sy - tagH - 36],
        ];
        let chosen: Rect2D | null = null;
        // Sticky hysteresis: reuse previous screen offset from the aircraft if still free.
        const sticky = acStickyRect.get(ac.hash);
        if (sticky) {
          const prefer: Rect2D = {
            x: Math.max(8, Math.min(w - tagW - 8, sx + sticky.x)),
            y: Math.max(46, Math.min(h - tagH - 12, sy + sticky.y)),
            w: tagW,
            h: tagH,
          };
          if (!occupied.some((o) => rectsOverlap(prefer, o, 4))) {
            chosen = prefer;
          }
        }
        if (!chosen) {
          for (const [cx, cy] of candidates) {
            const rx = Math.max(8, Math.min(w - tagW - 8, cx));
            const ry = Math.max(46, Math.min(h - tagH - 12, cy));
            const rect = { x: rx, y: ry, w: tagW, h: tagH };
            if (!occupied.some((o) => rectsOverlap(rect, o, 8))) {
              chosen = rect;
              break;
            }
          }
        }
        if (!chosen) {
          // Always show followed aircraft or high-priority flights even in tight viewports
          const rx = Math.max(8, Math.min(w - tagW - 8, sx + baseDx));
          const ry = Math.max(46, Math.min(h - tagH - 12, sy + baseDy));
          chosen = { x: rx, y: ry, w: tagW, h: tagH };
        }
        // Store offset from aircraft screen pos (not absolute) so stickiness tracks motion.
        acStickyRect.set(ac.hash, { x: chosen.x - sx, y: chosen.y - sy, w: tagW, h: tagH });
        occupied.push(chosen);

        // Subpixel exponential damp of reticle + tag so labels never vibrate on integer pixels.
        const prevScreen = acScreenSmooth.get(ac.hash);
        const smoothSx = prevScreen ? dampScreen(prevScreen.sx, sx, overlayDt, 0.04) : sx;
        const smoothSy = prevScreen ? dampScreen(prevScreen.sy, sy, overlayDt, 0.04) : sy;
        const smoothTx = prevScreen ? dampScreen(prevScreen.tx, chosen.x, overlayDt, 0.05) : chosen.x;
        const smoothTy = prevScreen ? dampScreen(prevScreen.ty, chosen.y, overlayDt, 0.05) : chosen.y;
        acScreenSmooth.set(ac.hash, { sx: smoothSx, sy: smoothSy, tx: smoothTx, ty: smoothTy });

        const prevFade = acFade.get(ac.hash) ?? 0;
        const nextFade = Math.min(1, prevFade + 0.18);
        acFade.set(ac.hash, nextFade);
        el.style.display = "";
        el.style.opacity = String(Math.min(1, ac.opacity * 1.1) * nextFade);
        el.style.transform = `translate3d(${smoothTx.toFixed(2)}px, ${smoothTy.toFixed(2)}px, 0)`;

        // Crisp SVG leader line + precision reticle from aircraft center to nearest tag edge
        const anchorX =
          smoothTx > smoothSx ? smoothTx : smoothTx + chosen.w < smoothSx ? smoothTx + chosen.w : smoothSx;
        const anchorY = smoothTy + chosen.h * 0.5;
        const elbowX = smoothSx + (anchorX - smoothSx) * 0.45;
        svgParts.push(
          `<polyline points="${smoothSx.toFixed(2)},${smoothSy.toFixed(2)} ${elbowX.toFixed(2)},${anchorY.toFixed(2)} ${anchorX.toFixed(2)},${anchorY.toFixed(2)}" fill="none" stroke="${ac.hudAccent}" stroke-opacity="0.72" stroke-width="1.25"/>` +
            `<circle cx="${smoothSx.toFixed(2)}" cy="${smoothSy.toFixed(2)}" r="3.2" fill="none" stroke="${ac.hudAccent}" stroke-opacity="0.88" stroke-width="1.3"/>`,
        );
      }
    }

    for (const [hash, el] of acPool) {
      if (!seenAc.has(hash)) {
        const fade = Math.max(0, (acFade.get(hash) ?? 0) - 0.22);
        acFade.set(hash, fade);
        if (fade <= 0.02) {
          el.style.display = "none";
          acStickyRect.delete(hash);
          acScreenSmooth.delete(hash);
          acFade.delete(hash);
        } else {
          el.style.opacity = fade.toFixed(2);
        }
      }
    }

    // 2. Ground town, suburb, city, airport & landmark labels anchored on 3D stalks
    const visiblePlaceIndices: number[] = [];
    const seenTowns = new Set<string>();

    if (params.showGroundLabels && params.hud.mode === "adsb" && places.length > 0) {
      const camPos = params.camera.position;
      type Cand = { idx: number; place: GroundPlace; sx: number; sy: number; dist: number; score: number };
      const cands: Cand[] = [];
      for (let i = 0; i < places.length; i++) {
        const p = places[i]!;
        const gy = params.surfaceYAt(p.worldX, p.worldZ);
        const topY = gy + p.stalkHeight;
        proj.set(p.worldX, topY, p.worldZ).project(params.camera);
        if (proj.z < -1 || proj.z > 1) continue;
        const sx = (proj.x * 0.5 + 0.5) * w;
        const sy = (-proj.y * 0.5 + 0.5) * h;
        if (sx < 18 || sx > w - 18 || sy < 48 || sy > h - 32) continue;
        const dist = Math.hypot(p.worldX - camPos.x, topY - camPos.y, p.worldZ - camPos.z);
        if (dist > 4200) continue;
        const score = p.importance * 1000 - dist * 0.35;
        cands.push({ idx: i, place: p, sx, sy, dist, score });
      }
      cands.sort((a, b) => b.score - a.score);

      const maxGround = params.isFollowShot ? 10 : 18;
      for (const c of cands) {
        if (visiblePlaceIndices.length >= maxGround) break;
        const estW = Math.min(180, 26 + c.place.name.length * 6.4);
        const estH = 22;
        const rx = c.sx - estW * 0.5;
        const ry = c.sy - estH - 3;
        const rect = { x: rx, y: ry, w: estW, h: estH };
        if (occupied.some((o) => rectsOverlap(rect, o, 9))) continue;
        occupied.push(rect);
        visiblePlaceIndices.push(c.idx);

        const id = placeId(c.place);
        seenTowns.add(id);
        let el = townPool.get(id);
        if (!el) {
          el = document.createElement("div");
          el.className = "rs-town-tag";
          el.setAttribute("data-airspace-town-label", "1");
          townLayerEl.appendChild(el);
          townPool.set(id, el);
        }
        const icon =
          c.place.kind === "airport" ? "✈" : c.place.kind === "city" ? "●" : c.place.kind === "landmark" ? "◆" : "◦";
        el.className = `rs-town-tag kind-${c.place.kind}`;
        const label = `${icon} ${c.place.name}`;
        if (el.textContent !== label) el.textContent = label;
        const distFade = Math.max(0.45, Math.min(1, 1.25 - c.dist / 3600));
        const prevFade = townFade.get(id) ?? 0;
        const nextFade = Math.min(1, prevFade + 0.2);
        townFade.set(id, nextFade);
        const prevTown = townScreenSmooth.get(id);
        const smoothRx = prevTown ? dampScreen(prevTown.x, rx, overlayDt, 0.055) : rx;
        const smoothRy = prevTown ? dampScreen(prevTown.y, ry, overlayDt, 0.055) : ry;
        townScreenSmooth.set(id, { x: smoothRx, y: smoothRy });
        el.style.opacity = (distFade * nextFade).toFixed(2);
        el.style.display = "";
        el.style.transform = `translate3d(${smoothRx.toFixed(2)}px, ${smoothRy.toFixed(2)}px, 0)`;
      }
    }

    for (const [id, el] of townPool) {
      if (!seenTowns.has(id)) {
        const fade = Math.max(0, (townFade.get(id) ?? 0) - 0.25);
        townFade.set(id, fade);
        if (fade <= 0.02) {
          el.style.display = "none";
          townFade.delete(id);
          townScreenSmooth.delete(id);
        } else {
          el.style.opacity = fade.toFixed(2);
        }
      }
    }

    svgEl.innerHTML = svgParts.join("");
    return visiblePlaceIndices;
  }

  function dispose(): void {
    disposed = true;
    radio?.dispose();
    radio = null;
    placesAbort?.abort();
    placesAbort = null;
    rootEl?.remove();
    rootEl = null;
    svgEl = null;
    acLayerEl = null;
    townLayerEl = null;
    hudWrapEl = null;
    hudPillEl = null;
    hudPopEl = null;
    locationTitleEl = null;
    locationTitleAirportEl = null;
    locationTitleFollowEl = null;
    locationTitleIdEl = null;
    locationTitleRouteEl = null;
    locationTitleAltEl = null;
    locationTitleTrendEl = null;
    locationTitleGsEl = null;
    locationTitleHdgEl = null;
    hostEl = null;
    acPool.clear();
    townPool.clear();
    acStickyRect.clear();
    acScreenSmooth.clear();
    townScreenSmooth.clear();
    acFade.clear();
    townFade.clear();
    lastOverlayMs = 0;
    lastTitleMode = "hidden";
    lastFollowIdentitySig = "";
    lastFollowTitleHash = null;
    lastFollowLiveMs = 0;
    lastFollowLiveSig = "";
  }

  return {
    syncPlaces,
    getPlaces: () => places,
    render,
    setHidden(hidden) {
      if (hidden) radio?.update("");
      if (rootEl) rootEl.hidden = hidden;
    },
    dispose,
  };
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
