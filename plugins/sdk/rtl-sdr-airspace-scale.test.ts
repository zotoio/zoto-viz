import { describe, expect, it } from "vitest";
import {
  RS_HORIZ_METRES,
  RS_METRES_PER_WORLD_UNIT,
  RS_VERTICAL_SCALE,
  metresToWorldUnits,
} from "./rtl-sdr-airspace-geo";
import {
  AIRCRAFT_MAX_PERCEPTUAL_BOOST,
  AIRCRAFT_MIN_SCREEN_PX,
  MODEL_JET_LENGTH,
  MODEL_JET_WINGSPAN,
  distanceAwareAircraftScale,
  perceptualAircraftScale,
  projectedModelPixels,
  resolveAircraftSize,
  trueAircraftWorldScale,
  trueScaleForAircraft,
} from "./rtl-sdr-airspace-scale";

describe("rtl-sdr-airspace physical aircraft scale", () => {
  it("resolves type sizes for common airliners and class fallbacks", () => {
    expect(resolveAircraftSize("A320").wingspanM).toBeCloseTo(35.8, 5);
    expect(resolveAircraftSize("B738").wingspanM).toBeCloseTo(35.79, 5);
    expect(resolveAircraftSize("B77W").wingspanM).toBeCloseTo(64.8, 5);
    expect(resolveAircraftSize("A388").wingspanM).toBeCloseTo(79.75, 5);
    expect(resolveAircraftSize("SF34").wingspanM).toBeLessThan(30);
    // Unknown type + regional airframe slot → regional class
    expect(resolveAircraftSize(undefined, 1).wingspanM).toBeCloseTo(25, 5);
    // Unknown jet → narrowbody class
    expect(resolveAircraftSize("ZZZZ", 0).wingspanM).toBeCloseTo(36, 5);
  });

  it("sizes models from real wingspan in shared world units", () => {
    const a320 = trueScaleForAircraft("A320", 0);
    const b77w = trueScaleForAircraft("B77W", 0);
    const a388 = trueScaleForAircraft("A388", 0);
    const regional = trueScaleForAircraft("SF34", 1);

    // A320 ≈ 35.8 m / 62.5 m/u / 4.76 model span
    const expectedA320 = metresToWorldUnits(35.8) / MODEL_JET_WINGSPAN;
    expect(a320).toBeCloseTo(expectedA320, 6);
    expect(a320).toBeCloseTo(35.8 / RS_METRES_PER_WORLD_UNIT / MODEL_JET_WINGSPAN, 6);

    expect(b77w).toBeGreaterThan(a320);
    expect(a388).toBeGreaterThan(b77w);
    expect(regional).toBeLessThan(a320);

    // Absolute sanity: A320 true scale is ≪ the old arbitrary ~11–22 scales.
    expect(a320).toBeGreaterThan(0.05);
    expect(a320).toBeLessThan(0.25);
  });

  it("keeps trueAircraftWorldScale proportional to radar span", () => {
    const at50 = trueAircraftWorldScale({ lengthM: 38, wingspanM: 36 }, MODEL_JET_WINGSPAN, 50_000);
    const at100 = trueAircraftWorldScale({ lengthM: 38, wingspanM: 36 }, MODEL_JET_WINGSPAN, 100_000);
    expect(at100).toBeCloseTo(at50 * 0.5, 6);
  });

  it("applies a gentle clamped screen-space minimum that fades out up close", () => {
    const trueScale = trueScaleForAircraft("A320", 0);
    const near = perceptualAircraftScale(trueScale, 2.0);
    const mid = perceptualAircraftScale(trueScale, 80);
    const far = perceptualAircraftScale(trueScale, 1200);

    // Near camera: true scale (no boost).
    expect(near).toBeCloseTo(trueScale, 6);

    // Far: boosted but never above max boost.
    expect(far).toBeGreaterThan(trueScale);
    expect(far).toBeLessThanOrEqual(trueScale * AIRCRAFT_MAX_PERCEPTUAL_BOOST + 1e-9);

    // Monotonic in distance (non-decreasing boost as we go farther).
    expect(mid).toBeGreaterThanOrEqual(near - 1e-9);
    expect(far).toBeGreaterThanOrEqual(mid - 1e-9);

    // Far projected size stays near the min-pixel floor (never balloons).
    const farPx = projectedModelPixels(far, 1200, { modelExtent: MODEL_JET_LENGTH });
    expect(farPx).toBeGreaterThanOrEqual(AIRCRAFT_MIN_SCREEN_PX - 0.05);
    expect(farPx).toBeLessThan(AIRCRAFT_MIN_SCREEN_PX * 1.35);

    // Near projected size is above the floor at true scale.
    const nearPx = projectedModelPixels(near, 2.0, { modelExtent: MODEL_JET_LENGTH });
    expect(nearPx).toBeGreaterThan(AIRCRAFT_MIN_SCREEN_PX);
  });

  it("never balloons past the max perceptual boost", () => {
    const tiny = 1e-4;
    const boosted = perceptualAircraftScale(tiny, 50_000);
    expect(boosted).toBeLessThanOrEqual(tiny * AIRCRAFT_MAX_PERCEPTUAL_BOOST + 1e-12);
  });

  it("distanceAwareAircraftScale is continuous and type-aware", () => {
    const jetNear = distanceAwareAircraftScale(3, 0.8, 0, { aircraftType: "A320" });
    const jetFar = distanceAwareAircraftScale(1500, 0.8, 0, { aircraftType: "A320" });
    const heavyFar = distanceAwareAircraftScale(1500, 0.8, 0, { aircraftType: "A388" });
    expect(jetNear).toBeLessThan(jetFar);
    expect(heavyFar).toBeGreaterThan(jetFar * 0.9);
    // Up close matches true scale.
    expect(jetNear).toBeCloseTo(trueScaleForAircraft("A320"), 5);
  });

  it("documents the shared world scale constants", () => {
    expect(RS_HORIZ_METRES / 800).toBeCloseTo(RS_METRES_PER_WORLD_UNIT, 10);
    expect(RS_VERTICAL_SCALE).toBeCloseTo(0.85, 5);
    expect(AIRCRAFT_MIN_SCREEN_PX).toBe(5);
  });
});
