/** Munsell 100-hue wheel + harmony templates (X,V,Y,T,L) anchored on brand 5PB. */

export type HarmonyTemplate = "X" | "V" | "Y" | "T" | "L";

const BRAND_HUE = 42; // 5PB sector (0..99, 100 equal steps on the wheel)

export function munsellHueToRgb(h100: number, chroma = 0.55, value = 0.72): [number, number, number] {
  const h = ((h100 % 100) + 100) % 100;
  const angle = (h / 100) * Math.PI * 2;
  const c = chroma * 0.9;
  const v = value;
  const r = v + c * Math.cos(angle);
  const g = v + c * Math.cos(angle - (2 * Math.PI) / 3);
  const b = v + c * Math.cos(angle - (4 * Math.PI) / 3);
  return [
    clamp01(r),
    clamp01(g),
    clamp01(b),
  ];
}

function clamp01(n: number): number {
  return Math.min(1, Math.max(0, n));
}

const HARMONY_OFFSETS: Record<HarmonyTemplate, readonly number[]> = {
  X: [0, 25, 50, 75],
  V: [0, 12, 24],
  Y: [0, 30, 330],
  T: [0, 50],
  L: [0, 8, 16],
};

export function harmonyHues(template: HarmonyTemplate, anchor = BRAND_HUE): number[] {
  return HARMONY_OFFSETS[template].map((o) => (anchor + o) % 100);
}

/** Altitude (ft) and climb rate tint on the Y (split) template. */
export function aircraftColour(
  altFt: number,
  vertRateFpm: number,
  template: HarmonyTemplate = "Y",
): [number, number, number] {
  const hues = harmonyHues(template);
  const altT = clamp01((altFt - 2000) / 22000);
  const climbT = clamp01(vertRateFpm / 2000 + 0.5);
  const h = hues[0]! + (hues[1]! - hues[0]!) * altT + (hues[2]! - hues[0]!) * climbT * 0.35;
  const chroma = 0.42 + altT * 0.28;
  const value = 0.55 + altT * 0.35;
  return munsellHueToRgb(h, chroma, value);
}

export function spectrumColour(power: number, bin: number, bins: number, template: HarmonyTemplate = "Y"): [number, number, number] {
  const hues = harmonyHues(template);
  const h = hues[bin % hues.length]! + (bin / Math.max(1, bins)) * 8;
  return munsellHueToRgb(h, 0.35 + power * 0.45, 0.38 + power * 0.5);
}