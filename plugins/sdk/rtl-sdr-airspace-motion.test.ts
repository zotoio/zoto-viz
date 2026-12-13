import { describe, expect, it } from "vitest";
import {
  blendTrackAndTangentHeading,
  createContinuousTrack,
  getTrackTelemetry,
  gsKtToWorldSpeed,
  ingestContinuousSample,
  lerpHeadingDeg,
  stepContinuousTrack,
  summarizeMotionTelemetry,
  unwrapHeadingDeg,
} from "./rtl-sdr-airspace-motion";
import { RS_WORLD_SPAN, altFtToSceneMetres, RS_VERT_SCENE_METRES } from "./rtl-sdr-airspace-geo";

describe("rtl-sdr-airspace adaptive jitter buffer & airspeed-driven motion", () => {
  it("builds adaptive playout delay on a 1 Hz feed and glides via Hermite interpolation with near-zero velocity variance", () => {
    const horizMetres = 50_000;
    const gsKt = 420;
    const expectedSpeed = gsKtToWorldSpeed(gsKt, horizMetres);
    const headingDeg = 90; // due East (+X)

    const track = createContinuousTrack(
      {
        t: 0,
        x: -200,
        y: 190,
        z: 40,
        heading: headingDeg,
        gsKt,
        vertRateFpm: 0,
        lifecycle: 1,
      },
      horizMetres,
    );

    const frameSpeeds: number[] = [];
    const dt = 1 / 60;
    let prevX = track.x;
    let prevZ = track.z;
    let interpolatedFrames = 0;

    // Simulate 16 seconds at 60 FPS with 1 Hz ADS-B packet arrivals (duplicate UBO reads in between)
    for (let f = 1; f <= 960; f++) {
      const simT = f * dt;
      const tickSec = Math.floor(simT);
      const fixX = -200 + expectedSpeed * tickSec;
      ingestContinuousSample(
        track,
        {
          t: simT,
          x: fixX,
          y: 190,
          z: 40,
          heading: headingDeg,
          gsKt,
          vertRateFpm: 0,
          lifecycle: 1,
        },
        horizMetres,
      );

      const pose = stepContinuousTrack(track, simT, dt, false);
      if (pose.playoutMode === "interpolating") interpolatedFrames += 1;
      // Playout never runs backwards along Eastbound travel
      expect(pose.x).toBeGreaterThanOrEqual(prevX - 1e-6);

      const instSpeed = Math.hypot(pose.x - prevX, pose.z - prevZ) / dt;
      // Measure steady-state after initial delay ramp-up completes
      if (f >= 660) frameSpeeds.push(instSpeed);
      prevX = pose.x;
      prevZ = pose.z;
    }

    const tel = getTrackTelemetry(track);
    expect(tel.playoutMode).toBe("interpolating");
    expect(tel.adaptiveDelayMs).toBeGreaterThan(1000);
    expect(tel.adaptiveDelayMs).toBeLessThan(2000);
    expect(tel.intervalMs).toBeGreaterThan(900);
    expect(tel.intervalMs).toBeLessThan(1100);
    expect(tel.bufferHeadroomMs).toBeGreaterThan(0);
    expect(interpolatedFrames).toBeGreaterThan(200);

    const mean = frameSpeeds.reduce((s, v) => s + v, 0) / frameSpeeds.length;
    const variance = frameSpeeds.reduce((s, v) => s + (v - mean) * (v - mean), 0) / frameSpeeds.length;
    const stddev = Math.sqrt(variance);
    const minSpeed = Math.min(...frameSpeeds);
    const maxSpeed = Math.max(...frameSpeeds);

    expect(mean).toBeGreaterThan(expectedSpeed * 0.92);
    expect(mean).toBeLessThan(expectedSpeed * 1.08);
    expect(stddev / mean).toBeLessThan(0.06);
    expect(minSpeed).toBeGreaterThan(expectedSpeed * 0.82);
    expect(maxSpeed).toBeLessThan(expectedSpeed * 1.18);
  });

  it("widens adaptive playout delay under packet jitter and dead-reckons smoothly across late packets without snaps", () => {
    const horizMetres = 50_000;
    const gsKt = 380;
    const vWorld = gsKtToWorldSpeed(gsKt, horizMetres);

    // Arrival schedule with strong network jitter + one 2.8s late packet gap
    const arrivals = [0, 0.7, 1.9, 2.6, 4.1, 4.8, 6.2, 7.0, 9.8, 10.6, 11.7, 12.8, 13.9, 15.0];
    const track = createContinuousTrack(
      { t: 0, x: -300, y: 150, z: 0, heading: 90, gsKt, vertRateFpm: 0, lifecycle: 1 },
      horizMetres,
    );

    const dt = 1 / 60;
    let nextIdx = 1;
    let prevX = track.x;
    let maxFrameStep = 0;
    let minFrameStep = Infinity;
    let sawDeadReckoning = false;

    for (let f = 1; f <= 960; f++) {
      const simT = f * dt;
      while (nextIdx < arrivals.length && simT >= arrivals[nextIdx]!) {
        const at = arrivals[nextIdx]!;
        ingestContinuousSample(
          track,
          { t: at, x: -300 + vWorld * at, y: 150, z: 0, heading: 90, gsKt, vertRateFpm: 0, lifecycle: 1 },
          horizMetres,
        );
        nextIdx += 1;
      }

      const pose = stepContinuousTrack(track, simT, dt, false);
      if (pose.playoutMode === "dead-reckoning") sawDeadReckoning = true;

      // Never reverses / rubber-bands even across the 2.8s late-packet recovery
      expect(pose.x).toBeGreaterThanOrEqual(prevX - 1e-4);
      const step = Math.hypot(pose.x - prevX, pose.z);
      maxFrameStep = Math.max(maxFrameStep, step);
      minFrameStep = Math.min(minFrameStep, step);
      prevX = pose.x;
    }

    const tel = getTrackTelemetry(track);
    // Jitter EWMA expanded target delay well above a steady 1 Hz feed
    expect(tel.jitterMs).toBeGreaterThan(150);
    expect(tel.targetDelayMs).toBeGreaterThan(1800);
    // Zero violent snap jumps and zero zero-speed freezes across the entire 16s jittery stream
    const expectedStep = vWorld * dt;
    expect(maxFrameStep).toBeLessThan(expectedStep * 1.45);
    expect(minFrameStep).toBeGreaterThan(expectedStep * 0.65);
    expect(sawDeadReckoning).toBe(true);
  });

  it("adapts smoothly to slower 3.5s virtual web ADS-B polling cadence while holding reported airspeed", () => {
    const horizMetres = 80_000;
    const gsKt = 460;
    const vWorld = gsKtToWorldSpeed(gsKt, horizMetres);

    const track = createContinuousTrack(
      { t: 0, x: -200, y: 240, z: 100, heading: 45, gsKt, vertRateFpm: 0, lifecycle: 1 },
      horizMetres,
    );
    const ux = Math.sin(Math.PI / 4);
    const uz = -Math.cos(Math.PI / 4);

    const dt = 1 / 60;
    let nextPollT = 3.5;
    let prevX = track.x;
    let prevZ = track.z;
    const speeds: number[] = [];

    for (let f = 1; f <= 1800; f++) {
      const simT = f * dt;
      if (simT >= nextPollT) {
        ingestContinuousSample(
          track,
          {
            t: nextPollT,
            x: -200 + ux * vWorld * nextPollT,
            y: 240,
            z: 100 + uz * vWorld * nextPollT,
            heading: 45,
            gsKt,
            vertRateFpm: 0,
            lifecycle: 1,
          },
          horizMetres,
        );
        nextPollT += 3.5;
      }
      const pose = stepContinuousTrack(track, simT, dt, false);
      const spd = Math.hypot(pose.x - prevX, pose.z - prevZ) / dt;
      if (f > 60) speeds.push(spd);
      prevX = pose.x;
      prevZ = pose.z;
    }

    const tel = getTrackTelemetry(track);
    expect(tel.intervalMs).toBeGreaterThan(3000);
    expect(tel.targetDelayMs).toBeGreaterThan(3800);
    const mean = speeds.reduce((s, v) => s + v, 0) / speeds.length;
    expect(mean).toBeGreaterThan(vWorld * 0.85);
    expect(mean).toBeLessThan(vWorld * 1.15);
    expect(Math.min(...speeds)).toBeGreaterThan(vWorld * 0.7);
  });

  it("interpolates curved banked turns and climbs smoothly using Hermite tangents & summarizes telemetry", () => {
    const horizMetres = 50_000;
    const gsKt = 360;
    const vWorld = gsKtToWorldSpeed(gsKt, horizMetres);
    const turnRateDegS = 3;

    const track = createContinuousTrack(
      { t: 0, x: 0, y: 60, z: 0, heading: 0, gsKt, vertRateFpm: 1500, lifecycle: 1 },
      horizMetres,
    );

    let trueX = 0;
    let trueY = 60;
    let trueZ = 0;
    let trueHdg = 0;
    let maxRollAbs = 0;
    let lastPose = stepContinuousTrack(track, 0, 1 / 60, false);

    const dt = 1 / 60;
    for (let f = 1; f <= 480; f++) {
      const simT = f * dt;
      trueHdg = (trueHdg + turnRateDegS * dt) % 360;
      const rad = (trueHdg * Math.PI) / 180;
      trueX += Math.sin(rad) * vWorld * dt;
      trueZ += -Math.cos(rad) * vWorld * dt;
      trueY += 3.5 * dt;

      if (f % 60 === 0) {
        ingestContinuousSample(
          track,
          { t: simT, x: trueX, y: trueY, z: trueZ, heading: trueHdg, gsKt, vertRateFpm: 1500, lifecycle: 1 },
          horizMetres,
        );
      }

      lastPose = stepContinuousTrack(track, simT, dt, false);
      maxRollAbs = Math.max(maxRollAbs, Math.abs(lastPose.roll));
    }

    expect(maxRollAbs).toBeGreaterThan(2);
    expect(maxRollAbs).toBeLessThan(24);
    expect(lastPose.pitch).toBeGreaterThan(1);
    expect(lastPose.y).toBeGreaterThan(75);

    const summary = summarizeMotionTelemetry([track]);
    expect(summary.trackedCount).toBe(1);
    expect(summary.avgDelayMs).toBeGreaterThan(500);
    // Arrival EWMA stays near the 1 Hz ingest cadence (chord vs arc can pull media knots slightly).
    expect(summary.avgIntervalMs).toBeGreaterThan(700);
    expect(summary.avgIntervalMs).toBeLessThan(1400);
  });

  it("snaps cleanly on large teleport jumps without flying backwards across the map", () => {
    const track = createContinuousTrack(
      { t: 0, x: -500, y: 120, z: -500, heading: 45, gsKt: 300, vertRateFpm: 0, lifecycle: 1 },
      50_000,
    );
    ingestContinuousSample(
      track,
      { t: 1, x: 500, y: 200, z: 500, heading: 180, gsKt: 320, vertRateFpm: 0, lifecycle: 1 },
      50_000,
    );
    const pose = stepContinuousTrack(track, 1.016, 1 / 60, false);
    expect(Math.hypot(pose.x - 500, pose.z - 500)).toBeLessThan(10);
  });

  it("blends medium discontinuities with residual instead of hard-snapping at 120 world units", () => {
    const horizMetres = 50_000;
    const gsKt = 280;
    const vWorld = gsKtToWorldSpeed(gsKt, horizMetres);
    const track = createContinuousTrack(
      { t: 0, x: 0, y: 100, z: 0, heading: 90, gsKt, vertRateFpm: 0, lifecycle: 1 },
      horizMetres,
    );

    // Steady 1 Hz cruise until the adaptive buffer is warm and interpolating.
    const dt = 1 / 60;
    let lastPose = stepContinuousTrack(track, 0, dt, false);
    for (let f = 1; f <= 420; f++) {
      const simT = f * dt;
      if (f % 60 === 0) {
        const tick = f / 60;
        ingestContinuousSample(
          track,
          {
            t: simT,
            x: vWorld * tick,
            y: 100,
            z: 0,
            heading: 90,
            gsKt,
            vertRateFpm: 0,
            lifecycle: 1,
          },
          horizMetres,
        );
      }
      lastPose = stepContinuousTrack(track, simT, dt, false);
    }
    expect(lastPose.playoutMode).toBe("interpolating");
    const beforeX = lastPose.x;

    // Mid-sized discontinuity (~150 wu) that previously hard-snapped (≥120) with no residual.
    const jumpTo = beforeX + 150;
    ingestContinuousSample(
      track,
      {
        t: 7.5,
        x: jumpTo,
        y: 100,
        z: 0,
        heading: 90,
        gsKt,
        vertRateFpm: 0,
        lifecycle: 1,
      },
      horizMetres,
    );
    const after = stepContinuousTrack(track, 7.016, dt, false);
    // Frame-to-frame travel must stay far below the 150 wu teleport — residual absorbs it.
    expect(Math.abs(after.x - beforeX)).toBeLessThan(40);
    expect(after.x).toBeGreaterThan(beforeX - 5);
  });

  it("retimes jittered arrivals kinematically so cruise speed tracks reported airspeed", () => {
    // True fixes every 1.0s at constant airspeed, but delivery timestamps jitter ±0.4s.
    // Without kinematic re-timing, chord speed would stretch/compress with arrival jitter.
    const horizMetres = 50_000;
    const gsKt = 400;
    const vWorld = gsKtToWorldSpeed(gsKt, horizMetres);
    const track = createContinuousTrack(
      { t: 0, x: 0, y: 180, z: 0, heading: 90, gsKt, vertRateFpm: 0, lifecycle: 1 },
      horizMetres,
    );

    const jitter = [0, 0.35, -0.25, 0.4, -0.15, 0.3, -0.35, 0.2, -0.1, 0.25];
    for (let i = 1; i < jitter.length; i++) {
      const trueT = i * 1.0;
      const arrivalT = trueT + jitter[i]!;
      ingestContinuousSample(
        track,
        {
          t: arrivalT,
          x: vWorld * trueT,
          y: 180,
          z: 0,
          heading: 90,
          gsKt,
          vertRateFpm: 0,
          lifecycle: 1,
        },
        horizMetres,
      );
    }

    const dt = 1 / 60;
    const speeds: number[] = [];
    let prevX = track.x;
    for (let f = 1; f <= 600; f++) {
      const simT = f * dt;
      const pose = stepContinuousTrack(track, simT, dt, false);
      if (f >= 180 && pose.playoutMode === "interpolating") {
        speeds.push(Math.abs(pose.x - prevX) / dt);
      }
      prevX = pose.x;
    }
    expect(speeds.length).toBeGreaterThan(60);
    const mean = speeds.reduce((s, v) => s + v, 0) / speeds.length;
    // Kinematic re-timing absorbs ±0.4s arrival jitter; allow a modest band around true airspeed.
    expect(mean).toBeGreaterThan(vWorld * 0.82);
    expect(mean).toBeLessThan(vWorld * 1.18);
  });

  it("rejects reversed Hermite tangents so heading never snaps ~180° toward a cusp", () => {
    // Track says north; spline tangent says south — classic mid-interval velocity reversal.
    expect(blendTrackAndTangentHeading(0, 180, 5.0)).toBeCloseTo(0, 5);
    expect(blendTrackAndTangentHeading(90, 270, 2.0)).toBeCloseTo(90, 5);
    // Agreeing tangent still blends softly toward the spline.
    const blended = blendTrackAndTangentHeading(90, 100, 2.0, 0.35, 70);
    const expected = lerpHeadingDeg(90, 100, 0.35);
    expect(Math.abs(unwrapHeadingDeg(blended, expected) - blended)).toBeLessThan(0.05);
    // Slow / stopped: keep track heading.
    expect(blendTrackAndTangentHeading(45, 200, 0.1)).toBeCloseTo(45, 5);
  });

  it("keeps yaw stable on steady demo elliptical flight (no spurious per-frame/per-poll flips)", () => {
    const horizMetres = 50_000;
    const dt = 1 / 60;
    const p0 = 0.25;
    const rad_m = 11_500;
    const omega = 0.0088;
    const base_alt = 3_200;
    const alt_amp = 320;
    const alt_freq = 0.032;

    function sampleAt(t: number) {
      const ang = p0 + t * omega;
      const rx = rad_m * 1.08;
      const rz = rad_m * 0.92;
      const east_m = Math.cos(ang) * rx;
      const north_m = Math.sin(ang) * rz;
      const v_east = -omega * Math.sin(ang) * rx;
      const v_north = omega * Math.cos(ang) * rz;
      const track = (((Math.atan2(v_east, v_north) * 180) / Math.PI) + 360) % 360;
      const gsKt = Math.hypot(v_east, v_north) / 0.514444;
      const altFt = Math.max(1_200, base_alt + Math.sin(t * alt_freq + p0) * alt_amp);
      const vertRateFpm = alt_amp * alt_freq * Math.cos(t * alt_freq + p0) * 60;
      const x = (east_m / horizMetres) * RS_WORLD_SPAN;
      const z = (-north_m / horizMetres) * RS_WORLD_SPAN;
      const y = (altFtToSceneMetres(altFt) / RS_VERT_SCENE_METRES) * RS_WORLD_SPAN;
      return { t, x, y, z, heading: track, gsKt, vertRateFpm, lifecycle: 1 };
    }

    let tr = createContinuousTrack(sampleAt(0), horizMetres);
    let prevH: number | null = null;
    let prevVx = 0;
    let prevVz = 0;
    let maxAbsDh = 0;
    let velocityReversals = 0;
    let largeFlipFrames = 0;

    for (let f = 1; f <= 1800; f++) {
      const simT = f * dt;
      if (Math.abs(simT - Math.round(simT)) < 1e-9) {
        ingestContinuousSample(tr, sampleAt(simT), horizMetres);
      }
      const pose = stepContinuousTrack(tr, simT, dt, false);
      // Ignore warmup while adaptive delay is still expanding.
      if (f < 300) {
        prevH = pose.heading;
        prevVx = pose.vx;
        prevVz = pose.vz;
        continue;
      }
      if (prevH != null) {
        let dh = pose.heading - prevH;
        while (dh > 180) dh -= 360;
        while (dh < -180) dh += 360;
        maxAbsDh = Math.max(maxAbsDh, Math.abs(dh));
        if (Math.abs(dh) > 25) largeFlipFrames += 1;

        const v0 = Math.hypot(prevVx, prevVz);
        const v1 = Math.hypot(pose.vx, pose.vz);
        const vdot = prevVx * pose.vx + prevVz * pose.vz;
        // Position velocity may cusp; heading must not follow a 180° reverse.
        if (v0 > 0.2 && v1 > 0.2 && vdot < 0 && Math.abs(dh) > 40) {
          velocityReversals += 1;
        }
      }
      prevH = pose.heading;
      prevVx = pose.vx;
      prevVz = pose.vz;
    }

    expect(largeFlipFrames).toBe(0);
    expect(velocityReversals).toBe(0);
    // Steady elliptical cruise: heading changes only a fraction of a degree per 60 Hz frame.
    expect(maxAbsDh).toBeLessThan(8);
  });

  it("does not yank nose 180° when reported track opposes the position chord", () => {
    // Eastbound fixes with a westbound reported track — Hermite endpoint velocities fight the chord.
    const horizMetres = 50_000;
    const track = createContinuousTrack(
      { t: 0, x: 0, y: 100, z: 0, heading: 270, gsKt: 400, vertRateFpm: 0, lifecycle: 1 },
      horizMetres,
    );
    const dt = 1 / 60;
    let prevH: number | null = null;
    let maxAbsDh = 0;
    let largeFlipFrames = 0;

    for (let f = 1; f <= 600; f++) {
      const simT = f * dt;
      if (Math.abs(simT - Math.round(simT)) < 1e-9) {
        ingestContinuousSample(
          track,
          {
            t: simT,
            x: 3.5 * simT,
            y: 100,
            z: 0,
            heading: 270,
            gsKt: 400,
            vertRateFpm: 0,
            lifecycle: 1,
          },
          horizMetres,
        );
      }
      const pose = stepContinuousTrack(track, simT, dt, false);
      if (f < 180) {
        prevH = pose.heading;
        continue;
      }
      if (prevH != null) {
        let dh = pose.heading - prevH;
        while (dh > 180) dh -= 360;
        while (dh < -180) dh += 360;
        maxAbsDh = Math.max(maxAbsDh, Math.abs(dh));
        if (Math.abs(dh) > 25) largeFlipFrames += 1;
      }
      prevH = pose.heading;
    }

    expect(largeFlipFrames).toBe(0);
    expect(maxAbsDh).toBeLessThan(15);
  });
});
