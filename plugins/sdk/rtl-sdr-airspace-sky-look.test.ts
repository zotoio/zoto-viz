import { describe, expect, it } from "vitest";
import { solarPosition, starVisibilityFromSolarElevation } from "./rtl-sdr-airspace-astro";
import { groundDayNightTint } from "./rtl-sdr-airspace-earth";
import {
  nightLightsActive,
  resolveEffectiveSolarElevation,
  skyDayNightLook,
} from "./rtl-sdr-airspace-sky-look";

const SYDNEY = { lat: -33.874, lon: 151.206 };

/** Golden sunset orange that must NOT persist past civil twilight. */
function isGoldenSunsetOrange(horizon: readonly [number, number, number]): boolean {
  const [r, g, b] = horizon;
  return r > 0.75 && g > 0.4 && g < 0.7 && b < 0.45 && r - b > 0.4;
}

describe("skyDayNightLook — Sydney 8:37 PM AEDT (civil twilight ended)", () => {
  it("at 2026-12-13T09:37:00Z is deep night / late-dusk, not golden sunset", () => {
    const when = new Date("2026-12-13T09:37:00Z");
    const sun = solarPosition(SYDNEY.lat, SYDNEY.lon, when);
    expect(sun.altitudeDeg).toBeCloseTo(-7.26, 1);

    const look = skyDayNightLook(sun.altitudeDeg);
    expect(look.isNight).toBe(true);
    expect(isGoldenSunsetOrange(look.horizon)).toBe(false);
    // Cool night horizon — blue-ish, low brightness
    expect(look.horizon[2]).toBeGreaterThan(look.horizon[0]);
    expect(look.skyBright).toBeLessThan(0.2);
    expect(look.keyIntensity).toBeLessThan(0.5);
    expect(look.keyColor[2]).toBeGreaterThan(look.keyColor[0]); // cool key, not warm gold

    const stars = starVisibilityFromSolarElevation(sun.altitudeDeg);
    expect(stars).toBeGreaterThan(0.45);

    expect(nightLightsActive(sun.altitudeDeg)).toBe(true);
    const ground = groundDayNightTint(sun.altitudeDeg);
    expect(ground.warmth).toBeLessThan(0.2);
  });
});

describe("skyDayNightLook — smooth day→night transition", () => {
  const checkpoints = [5, 0, -3, -6, -12] as const;

  it("skyBright and keyIntensity fall monotonically with no abrupt jumps", () => {
    const samples: { el: number; bright: number; keyI: number; horR: number }[] = [];
    for (let el = 5; el >= -12; el -= 0.5) {
      const look = skyDayNightLook(el);
      samples.push({
        el,
        bright: look.skyBright,
        keyI: look.keyIntensity,
        horR: look.horizon[0],
      });
    }

    for (let i = 1; i < samples.length; i++) {
      const prev = samples[i - 1]!;
      const cur = samples[i]!;
      // As solar elevation falls, overall brightness must not increase.
      expect(cur.bright).toBeLessThanOrEqual(prev.bright + 1e-9);
      expect(cur.keyI).toBeLessThanOrEqual(prev.keyI + 1e-9);
      // No abrupt jump between adjacent 0.5° samples.
      expect(Math.abs(cur.bright - prev.bright)).toBeLessThan(0.12);
      expect(Math.abs(cur.keyI - prev.keyI)).toBeLessThan(0.35);
      expect(Math.abs(cur.horR - prev.horR)).toBeLessThan(0.25);
    }

    const byEl = Object.fromEntries(
      checkpoints.map((el) => [el, skyDayNightLook(el)]),
    ) as Record<(typeof checkpoints)[number], ReturnType<typeof skyDayNightLook>>;

    expect(byEl[5]!.skyBright).toBeGreaterThan(byEl[0]!.skyBright);
    expect(byEl[0]!.skyBright).toBeGreaterThan(byEl[-3]!.skyBright);
    expect(byEl[-3]!.skyBright).toBeGreaterThan(byEl[-6]!.skyBright);
    expect(byEl[-6]!.isNight).toBe(true);
    expect(byEl[-12]!.isNight).toBe(true);

    // Peak golden around sunset, gone by civil end.
    expect(isGoldenSunsetOrange(byEl[0]!.horizon)).toBe(true);
    expect(isGoldenSunsetOrange(byEl[-6]!.horizon)).toBe(false);
    expect(isGoldenSunsetOrange(byEl[-12]!.horizon)).toBe(false);
  });

  it("stars ramp through civil/nautical twilight", () => {
    expect(starVisibilityFromSolarElevation(5)).toBe(0);
    expect(starVisibilityFromSolarElevation(0)).toBe(0);
    const civil = starVisibilityFromSolarElevation(-3);
    const night = starVisibilityFromSolarElevation(-6);
    const deep = starVisibilityFromSolarElevation(-12);
    expect(civil).toBeGreaterThan(0.2);
    expect(night).toBeGreaterThan(civil);
    expect(deep).toBeGreaterThan(night);
    expect(deep).toBeGreaterThan(0.75);
  });
});

describe("resolveEffectiveSolarElevation", () => {
  it("uses live ephemeris in live mode and pins override elevation otherwise", () => {
    expect(resolveEffectiveSolarElevation("live", -7.26, 44)).toBeCloseTo(-7.26, 5);
    expect(resolveEffectiveSolarElevation("sunset", -7.26, 4.5)).toBeCloseTo(4.5, 5);
    expect(resolveEffectiveSolarElevation("night", 40, -28)).toBeCloseTo(-28, 5);
    expect(resolveEffectiveSolarElevation("clear-day", -7.26, 44)).toBeCloseTo(44, 5);
  });
});

describe("groundDayNightTint civil warmth", () => {
  it("does not keep orange warmth past civil twilight end", () => {
    const sunset = groundDayNightTint(0);
    const dusk = groundDayNightTint(-3);
    const night = groundDayNightTint(-7.26);
    expect(sunset.warmth).toBeGreaterThan(dusk.warmth);
    expect(dusk.warmth).toBeGreaterThan(night.warmth);
    expect(night.warmth).toBeLessThan(0.2);
  });
});
