/** Airline livery + airframe class from ADS-B callsign prefixes (offline, no textures fetch). */

import type { HarmonyTemplate } from "./munsell";
import { harmonyHues, munsellHueToRgb } from "./munsell";

export const RS_LIVERY_COUNT = 10;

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
}

export enum AirframeClass {
  Jet = 0,
  Regional = 1,
}

export type LiverySpec = {
  id: LiveryId;
  airframe: AirframeClass;
  fuselage: string;
  tail: string;
  accent: string;
  belly: string;
  engine: string;
  cheatline: string;
  windowBand: string;
};

const DEFAULT_LIVERIES: Record<LiveryId, Omit<LiverySpec, "id" | "airframe">> = {
  [LiveryId.Default]: {
    fuselage: "#c8d4e4",
    tail: "#5a8ab0",
    accent: "#88b8e8",
    belly: "#a8bdd4",
    engine: "#8a9aaa",
    cheatline: "#7aa0c8",
    windowBand: "#1a2430",
  },
  [LiveryId.Qantas]: {
    fuselage: "#f4f6f8",
    tail: "#c8102e",
    accent: "#c8102e",
    belly: "#b80e28",
    engine: "#d8dce0",
    cheatline: "#c8102e",
    windowBand: "#181c22",
  },
  [LiveryId.VirginAustralia]: {
    fuselage: "#eef0f2",
    tail: "#e10a2b",
    accent: "#8b1a5c",
    belly: "#dfe2e6",
    engine: "#e10a2b",
    cheatline: "#9b2d82",
    windowBand: "#1c2228",
  },
  [LiveryId.Jetstar]: {
    fuselage: "#b8bcc4",
    tail: "#ff6f00",
    accent: "#ff6f00",
    belly: "#a0a6b0",
    engine: "#9aa0a8",
    cheatline: "#ff8f20",
    windowBand: "#222830",
  },
  [LiveryId.Rex]: {
    fuselage: "#f8f9fb",
    tail: "#0d1f4a",
    accent: "#c9a227",
    belly: "#eef1f5",
    engine: "#8890a0",
    cheatline: "#0d1f4a",
    windowBand: "#1a2030",
  },
  [LiveryId.Singapore]: {
    fuselage: "#f5f7fa",
    tail: "#0b2972",
    accent: "#c9a84c",
    belly: "#e8ecf0",
    engine: "#b0b8c4",
    cheatline: "#0b2972",
    windowBand: "#181e28",
  },
  [LiveryId.AirNewZealand]: {
    fuselage: "#f0f2f4",
    tail: "#1a1c1e",
    accent: "#b8c0c8",
    belly: "#282c30",
    engine: "#9098a0",
    cheatline: "#606870",
    windowBand: "#101418",
  },
  [LiveryId.Emirates]: {
    fuselage: "#f4f6f8",
    tail: "#c8102e",
    accent: "#c9a227",
    belly: "#d4a84a",
    engine: "#c0c8d0",
    cheatline: "#00843d",
    windowBand: "#1a2228",
  },
  [LiveryId.Qatar]: {
    fuselage: "#e8eaee",
    tail: "#5c0630",
    accent: "#5c0630",
    belly: "#d8dce2",
    engine: "#b0b6c0",
    cheatline: "#5c0630",
    windowBand: "#1c242c",
  },
  [LiveryId.CathayPacific]: {
    fuselage: "#f6f8fa",
    tail: "#005d63",
    accent: "#005d63",
    belly: "#e8ecf0",
    engine: "#a8b0b8",
    cheatline: "#006d75",
    windowBand: "#182028",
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
      return { liveryId: LiveryId.Qantas, airframe: AirframeClass.Jet };
    case "VOZ":
      return { liveryId: LiveryId.VirginAustralia, airframe: AirframeClass.Jet };
    case "JST":
      return { liveryId: LiveryId.Jetstar, airframe: AirframeClass.Jet };
    case "RXA":
      return { liveryId: LiveryId.Rex, airframe: AirframeClass.Regional };
    case "SIA":
      return { liveryId: LiveryId.Singapore, airframe: AirframeClass.Jet };
    case "ANZ":
      return { liveryId: LiveryId.AirNewZealand, airframe: AirframeClass.Jet };
    case "UAE":
      return { liveryId: LiveryId.Emirates, airframe: AirframeClass.Jet };
    case "QTR":
      return { liveryId: LiveryId.Qatar, airframe: AirframeClass.Jet };
    case "CPA":
      return { liveryId: LiveryId.CathayPacific, airframe: AirframeClass.Jet };
    default:
      return { liveryId: LiveryId.Default, airframe: AirframeClass.Jet };
  }
}

function rgbToHex(r: number, g: number, b: number): string {
  const c = (n: number) => Math.round(n * 255).toString(16).padStart(2, "0");
  return `#${c(r)}${c(g)}${c(b)}`;
}

export function defaultHarmonyLivery(harmony: HarmonyTemplate): LiverySpec {
  const h = harmonyHues(harmony)[0]!;
  const [r, g, b] = munsellHueToRgb(h, 0.5, 0.68);
  const [r2, g2, b2] = munsellHueToRgb(h, 0.62, 0.55);
  return {
    id: LiveryId.Default,
    airframe: AirframeClass.Jet,
    fuselage: rgbToHex(r * 0.92 + 0.06, g * 0.92 + 0.06, b * 0.92 + 0.08),
    tail: rgbToHex(r2, g2, b2),
    accent: rgbToHex(r, g, b),
    belly: rgbToHex(r * 0.75, g * 0.75, b * 0.78),
    engine: "#9098a4",
    cheatline: rgbToHex(r * 0.85, g * 0.85, b * 0.88),
    windowBand: "#1a2430",
  };
}

export function getLiverySpec(liveryId: LiveryId, harmony: HarmonyTemplate = "Y"): LiverySpec {
  if (liveryId === LiveryId.Default) return defaultHarmonyLivery(harmony);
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
  return (h >>> 0) / 4294967296;
}

export function liveryIdFromSlot(v: number): LiveryId {
  const id = Math.round(v * RS_LIVERY_COUNT);
  return Math.max(0, Math.min(RS_LIVERY_COUNT - 1, id)) as LiveryId;
}

export function vertRateNorm(vertRateFpm: number): number {
  return Math.max(0, Math.min(1, (vertRateFpm + 3000) / 6000));
}