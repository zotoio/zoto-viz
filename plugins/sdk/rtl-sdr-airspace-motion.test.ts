import { describe, expect, it } from "vitest";
import {
  dampEase,
  lerpHeadingDeg,
  pushSample,
  sampleDelayedPose,
  type MotionSample,
  unwrapHeadingDeg,
} from "./rtl-sdr-airspace-motion";

describe("rtl-sdr-airspace motion easing", () => {
  it("unwraps heading across 359→1 without a 358° jump", () => {
    expect(unwrapHeadingDeg(359, 1)).toBeCloseTo(361, 5);
    const mid = lerpHeadingDeg(359, 1, 0.5);
    expect(mid).toBeGreaterThan(358);
    expect(mid).toBeLessThan(362);
  });

  it("interpolates delayed samples smoothly without NaNs", () => {
    const ring: MotionSample[] = [];
    pushSample(ring, { t: 0, x: 0, y: 100, z: 0, heading: 90, vertRate: 0, lifecycle: 1 }, 8);
    pushSample(ring, { t: 2, x: 200, y: 120, z: 40, heading: 110, vertRate: 200, lifecycle: 1 }, 8);
    pushSample(ring, { t: 4, x: 400, y: 140, z: 80, heading: 130, vertRate: 100, lifecycle: 1 }, 8);

    let prevX = -Infinity;
    for (const now of [4.5, 5, 5.5, 6, 6.5]) {
      const pose = sampleDelayedPose(ring, now, 2.0, false);
      expect(pose).not.toBeNull();
      expect(Number.isFinite(pose!.x)).toBe(true);
      expect(pose!.x).toBeGreaterThanOrEqual(prevX - 1);
      prevX = pose!.x;
    }
  });

  it("eases opacity toward target monotonically from zero", () => {
    let v = 0;
    for (let i = 0; i < 30; i++) {
      const next = dampEase(v, 1, 1 / 60, 0.35);
      expect(next).toBeGreaterThanOrEqual(v);
      expect(next).toBeLessThanOrEqual(1);
      v = next;
    }
    expect(v).toBeGreaterThan(0.6);
  });
});