import { describe, expect, it } from "vitest";
import {
  RS_HORIZ_METRES,
  RS_METRES_PER_WORLD_UNIT,
  altFtToMetres,
} from "./rtl-sdr-airspace-geo";
import {
  CONTRAIL_AGED_HALF_WIDTH_M,
  CONTRAIL_CORE_HALF_WIDTH_M,
  CONTRAIL_MIN_ALT_M,
  CONTRAIL_PEAK_ALPHA,
  EXHAUST_BLOB_COUNT,
  EXHAUST_NOZZLE_RADIUS_MESH,
  EXHAUST_PEAK_OPACITY,
  EXHAUST_PLUME_LENGTH_MESH,
  HEAT_SHIMMER_PEAK_OPACITY,
  HEAT_SHIMMER_SCALE_MESH,
  contrailAlpha,
  contrailHalfWidthM,
  contrailHalfWidthWu,
  contrailVisible,
  exhaustAlongOpacity,
  exhaustAlongScaleMesh,
  heatShimmerOpacity,
} from "./rtl-sdr-airspace-exhaust";

describe("rtl-sdr-airspace exhaust / contrail helpers", () => {
  it("documents physical scale constants relative to nacelle and world units", () => {
    expect(RS_METRES_PER_WORLD_UNIT).toBeCloseTo(62.5, 6);
    expect(CONTRAIL_MIN_ALT_M).toBe(8000);
    // Plume stays smaller than a typical turbofan exit (~0.115 mesh) and short vs fuselage (~5.1).
    expect(EXHAUST_NOZZLE_RADIUS_MESH).toBeLessThan(0.115);
    expect(EXHAUST_PLUME_LENGTH_MESH).toBeLessThan(1.0);
    expect(EXHAUST_BLOB_COUNT).toBeGreaterThanOrEqual(3);
    expect(EXHAUST_BLOB_COUNT).toBeLessThanOrEqual(6);
    expect(HEAT_SHIMMER_SCALE_MESH).toBeLessThan(0.35);
    expect(EXHAUST_PEAK_OPACITY).toBeLessThan(0.35);
    expect(HEAT_SHIMMER_PEAK_OPACITY).toBeLessThan(EXHAUST_PEAK_OPACITY);
    // Contrail stays thin vs the old 1.0 wu (62.5 m) hard floor.
    expect(CONTRAIL_CORE_HALF_WIDTH_M).toBeLessThan(12);
    expect(CONTRAIL_AGED_HALF_WIDTH_M).toBeLessThan(50);
    expect(CONTRAIL_AGED_HALF_WIDTH_M).toBeGreaterThan(CONTRAIL_CORE_HALF_WIDTH_M);
  });

  it("gates contrails to high-cruise jets above ~8000 m", () => {
    const fl250Ft = CONTRAIL_MIN_ALT_M / 0.3048; // ≈ FL262
    expect(altFtToMetres(fl250Ft)).toBeCloseTo(CONTRAIL_MIN_ALT_M, 4);

    expect(contrailVisible(10_000, 0)).toBe(false); // ~3048 m
    expect(contrailVisible(20_000, 0)).toBe(false); // ~6096 m
    expect(contrailVisible(fl250Ft - 100, 0)).toBe(false);
    expect(contrailVisible(fl250Ft + 10, 0)).toBe(true);
    expect(contrailVisible(36_000, 0)).toBe(true);
    // Regional turboprops never leave persistent condensation trails.
    expect(contrailVisible(36_000, 0.5)).toBe(false);
    expect(contrailVisible(36_000, 1)).toBe(false);
    expect(contrailVisible(NaN, 0)).toBe(false);
  });

  it("widens contrails slowly with age and converts metres to world units", () => {
    const fresh = contrailHalfWidthM(0);
    const mid = contrailHalfWidthM(0.5);
    const aged = contrailHalfWidthM(1);
    expect(fresh).toBeCloseTo(CONTRAIL_CORE_HALF_WIDTH_M, 6);
    expect(aged).toBeCloseTo(CONTRAIL_AGED_HALF_WIDTH_M, 6);
    expect(mid).toBeGreaterThan(fresh);
    expect(mid).toBeLessThan(aged);

    const wu = contrailHalfWidthWu(0, RS_HORIZ_METRES);
    expect(wu).toBeCloseTo(CONTRAIL_CORE_HALF_WIDTH_M / RS_METRES_PER_WORLD_UNIT, 6);
    // At default span, fresh half-width ≪ 1 wu (the old angular ribbon floor).
    expect(wu).toBeLessThan(0.25);
  });

  it("fades contrail alpha with age and aircraft opacity", () => {
    const near = contrailAlpha(0.05, 1, 1);
    const far = contrailAlpha(0.9, 1, 1);
    expect(near).toBeGreaterThan(far);
    expect(near).toBeLessThanOrEqual(CONTRAIL_PEAK_ALPHA + 1e-9);
    expect(contrailAlpha(0.2, 0.5, 1)).toBeCloseTo(contrailAlpha(0.2, 1, 1) * 0.5, 6);
    expect(contrailAlpha(0.2, 0, 1)).toBe(0);
    expect(contrailAlpha(1, 1, 1)).toBe(0);
  });

  it("tapers exhaust plume opacity and scale with distance behind the nozzle", () => {
    const nozzle = exhaustAlongOpacity(0, 1);
    const tip = exhaustAlongOpacity(1, 1);
    expect(nozzle).toBeCloseTo(EXHAUST_PEAK_OPACITY, 6);
    expect(tip).toBe(0);
    expect(exhaustAlongOpacity(0.4, 1)).toBeGreaterThan(exhaustAlongOpacity(0.8, 1));
    expect(exhaustAlongOpacity(0.3, 0.5)).toBeCloseTo(exhaustAlongOpacity(0.3, 1) * 0.5, 6);

    const s0 = exhaustAlongScaleMesh(0);
    const sMid = exhaustAlongScaleMesh(0.45);
    const sTip = exhaustAlongScaleMesh(1);
    // Soft swell then fade — mid can exceed nozzle, tip shrinks.
    expect(s0).toBeGreaterThan(0);
    expect(s0).toBeLessThan(0.35); // still small vs nacelle body
    expect(sMid).toBeGreaterThan(s0 * 0.9);
    expect(sTip).toBeLessThan(sMid);
  });

  it("keeps heat shimmer calm and subtler than the jet wash", () => {
    const a = heatShimmerOpacity(1, 0, 0);
    const b = heatShimmerOpacity(1, Math.PI / (2 * 1.15), 0);
    expect(a).toBeGreaterThan(0);
    expect(a).toBeLessThanOrEqual(HEAT_SHIMMER_PEAK_OPACITY + 1e-9);
    expect(b).toBeGreaterThan(0);
    expect(b).toBeLessThanOrEqual(HEAT_SHIMMER_PEAK_OPACITY + 1e-9);
    // Slow sine only — relative swing stays modest (non-twitchy).
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    expect(hi / lo).toBeLessThan(1.35);
    expect(heatShimmerOpacity(0, 1, 0)).toBe(0);
  });
});
