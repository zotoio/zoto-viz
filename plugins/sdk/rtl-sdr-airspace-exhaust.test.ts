import { describe, expect, it } from "vitest";
import { RS_FT_TO_METRES, RS_METRES_PER_WORLD_UNIT } from "./rtl-sdr-airspace-geo";
import {
  CONTRAIL_HALF_WIDTH_EXIT_M,
  CONTRAIL_HALF_WIDTH_FAR_M,
  CONTRAIL_MIN_ALT_FT,
  CONTRAIL_MIN_ALT_M,
  CONTRAIL_PEAK_OPACITY,
  CONTRAIL_REF_AIRCRAFT_SCALE,
  EXHAUST_HEAT_SHIMMER_FRAC,
  EXHAUST_NACELLE_EXIT_RADIUS_MESH,
  EXHAUST_PLUME_EXIT_RADIUS_FRAC,
  EXHAUST_PLUME_LENGTH_DIAMETERS,
  EXHAUST_PLUME_PEAK_OPACITY,
  EXHAUST_PLUME_SPRITES,
  EXHAUST_PLUME_TIP_EXPAND,
  contrailAlpha,
  contrailAltitudeFactor,
  contrailHalfWidthWu,
  exhaustHeatShimmerScale,
  exhaustPlumeAlongT,
  exhaustPlumeOffsetMesh,
  exhaustPlumeOpacity,
  exhaustPlumeRadiusMesh,
} from "./rtl-sdr-airspace-exhaust";

describe("rtl-sdr-airspace exhaust / contrail helpers", () => {
  it("keeps plume radius small relative to the nacelle exit", () => {
    const exit = exhaustPlumeRadiusMesh(0);
    const tip = exhaustPlumeRadiusMesh(1);
    expect(exit).toBeCloseTo(EXHAUST_NACELLE_EXIT_RADIUS_MESH * EXHAUST_PLUME_EXIT_RADIUS_FRAC, 6);
    expect(exit).toBeLessThan(EXHAUST_NACELLE_EXIT_RADIUS_MESH);
    expect(tip).toBeGreaterThan(exit);
    expect(tip).toBeCloseTo(exit * EXHAUST_PLUME_TIP_EXPAND, 5);
    // Tip still well under a nacelle diameter.
    expect(tip).toBeLessThan(EXHAUST_NACELLE_EXIT_RADIUS_MESH * 2);
  });

  it("fades plume opacity smoothly with distance behind the engine", () => {
    const near = exhaustPlumeOpacity(0, 1);
    const mid = exhaustPlumeOpacity(0.5, 1);
    const far = exhaustPlumeOpacity(1, 1);
    expect(near).toBeCloseTo(EXHAUST_PLUME_PEAK_OPACITY, 6);
    expect(mid).toBeGreaterThan(far);
    expect(mid).toBeLessThan(near);
    expect(far).toBeCloseTo(0, 6);
    expect(exhaustPlumeOpacity(0, 0.5)).toBeCloseTo(EXHAUST_PLUME_PEAK_OPACITY * 0.5, 6);
  });

  it("spaces plume sprites along a short jet-wash length", () => {
    expect(exhaustPlumeAlongT(0)).toBe(0);
    expect(exhaustPlumeAlongT(EXHAUST_PLUME_SPRITES - 1)).toBe(1);
    const tip = exhaustPlumeOffsetMesh(1);
    expect(tip).toBeCloseTo(
      EXHAUST_NACELLE_EXIT_RADIUS_MESH * 2 * EXHAUST_PLUME_LENGTH_DIAMETERS,
      6,
    );
    expect(exhaustPlumeOffsetMesh(0)).toBe(0);
    expect(exhaustPlumeOffsetMesh(0.5)).toBeCloseTo(tip * 0.5, 6);
  });

  it("applies a calm bounded heat shimmer", () => {
    const samples = [0, 0.4, 0.9, 1.3, 2.0].map((t) => exhaustHeatShimmerScale(t, 0.2));
    for (const s of samples) {
      expect(s).toBeGreaterThanOrEqual(1 - EXHAUST_HEAT_SHIMMER_FRAC - 1e-9);
      expect(s).toBeLessThanOrEqual(1 + EXHAUST_HEAT_SHIMMER_FRAC + 1e-9);
    }
    // Continuous-ish: neighbouring samples stay close (non-twitchy).
    expect(Math.abs(samples[1]! - samples[0]!)).toBeLessThan(0.05);
  });

  it("gates contrails to high cruise altitude (~8000 m)", () => {
    expect(CONTRAIL_MIN_ALT_M).toBe(8000);
    expect(CONTRAIL_MIN_ALT_FT).toBeCloseTo(8000 / RS_FT_TO_METRES, 6);
    expect(contrailAltitudeFactor(0)).toBe(0);
    expect(contrailAltitudeFactor(10_000)).toBe(0); // ~3048 m
    expect(contrailAltitudeFactor(20_000)).toBe(0); // ~6096 m
    expect(contrailAltitudeFactor(CONTRAIL_MIN_ALT_FT)).toBe(0);
    expect(contrailAltitudeFactor(CONTRAIL_MIN_ALT_FT + 1)).toBeGreaterThan(0);
    expect(contrailAltitudeFactor(36_000)).toBe(1);
    expect(contrailAltitudeFactor(CONTRAIL_MIN_ALT_FT + 1500 / RS_FT_TO_METRES)).toBeCloseTo(1, 5);
  });

  it("sizes contrails thin in world units and widens with age", () => {
    const alt = 1;
    const exit = contrailHalfWidthWu(0, CONTRAIL_REF_AIRCRAFT_SCALE, alt);
    const far = contrailHalfWidthWu(1, CONTRAIL_REF_AIRCRAFT_SCALE, alt);
    expect(exit).toBeCloseTo(CONTRAIL_HALF_WIDTH_EXIT_M / RS_METRES_PER_WORLD_UNIT, 5);
    expect(far).toBeCloseTo(CONTRAIL_HALF_WIDTH_FAR_M / RS_METRES_PER_WORLD_UNIT, 5);
    expect(far).toBeGreaterThan(exit);
    // Never the old ≥1.0 wu floor (~62.5 m half-width).
    expect(exit).toBeLessThan(0.1);
    expect(far).toBeLessThan(0.5);
    expect(contrailHalfWidthWu(0.5, CONTRAIL_REF_AIRCRAFT_SCALE, 0)).toBe(0);
  });

  it("fades contrail alpha with age and altitude factor", () => {
    const fresh = contrailAlpha(0, 1, 1, 1);
    const aged = contrailAlpha(0.7, 1, 1, 1);
    const gone = contrailAlpha(1, 1, 1, 1);
    expect(fresh).toBeCloseTo(CONTRAIL_PEAK_OPACITY, 5);
    expect(aged).toBeLessThan(fresh);
    expect(aged).toBeGreaterThan(gone);
    expect(gone).toBeCloseTo(0, 5);
    expect(contrailAlpha(0, 1, 0, 1)).toBe(0);
    expect(contrailAlpha(0, 0.5, 1, 1)).toBeCloseTo(CONTRAIL_PEAK_OPACITY * 0.5, 5);
  });
});
