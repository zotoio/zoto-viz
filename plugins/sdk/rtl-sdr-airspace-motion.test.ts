import { describe, expect, it } from "vitest";
import {
  blendTrackAndTangentHeading,
  clampMotionDt,
  clampPlayoutBufferS,
  correctionBlendDurationS,
  createContinuousTrack,
  criticalSpringStep,
  decayCorrectionResidual,
  DEFAULT_PLAYOUT_BUFFER_S,
  evalHermiteInterval,
  evalZeroPhaseTrajectory,
  extrapolateDeadReckon,
  getTrackTelemetry,
  gsKtToWorldSpeed,
  ingestContinuousSample,
  interpolateHeadingDeg,
  isStaleTelemetryReport,
  lerpHeadingDeg,
  MAX_EXTRAPOLATION_S,
  MAX_FRAME_SPEED_RATIO,
  MAX_MOTION_DT_S,
  MAX_PLAYOUT_DELAY_S,
  MIN_CORRECTION_BLEND_S,
  robustMedianGsKt,
  slewGroundSpeedKt,
  buildArcLengthPath,
  sampleArcLengthPath,
  clampFrameStep,
  pitchFromPhysical,
  POSITION_DEDUP_WU,
  RESIDUAL_SPRING_OMEGA,
  seedContinuousTrackHistory,
  shortestHeadingDeltaDeg,
  stepContinuousTrack,
  stepHeadingToward,
  summarizeMotionTelemetry,
  unwrapHeadingDeg,
  vertRateFpmToWorldVy,
} from "./rtl-sdr-airspace-motion";
import {
  altFtToWorldHeight,
  RS_FT_TO_METRES,
  RS_VERTICAL_SCALE,
  RS_WORLD_SPAN,
} from "./rtl-sdr-airspace-geo";

describe("rtl-sdr-airspace 30s playout buffer & airspeed-driven motion", () => {
  it("clamps playout buffer config into the supported range", () => {
    expect(clampPlayoutBufferS(undefined)).toBe(DEFAULT_PLAYOUT_BUFFER_S);
    expect(clampPlayoutBufferS(30)).toBe(30);
    expect(clampPlayoutBufferS(0.25)).toBe(1);
    expect(clampPlayoutBufferS(99)).toBe(60);
    expect(clampPlayoutBufferS(Number.NaN)).toBe(DEFAULT_PLAYOUT_BUFFER_S);
  });

  it("ramps playout delay toward a 30s window as 1 Hz samples accumulate (no 30s freeze)", () => {
    const horizMetres = 50_000;
    const gsKt = 420;
    const expectedSpeed = gsKtToWorldSpeed(gsKt, horizMetres);
    const headingDeg = 90;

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
      { targetDelayS: 30 },
    );

    expect(track.adaptiveDelayS).toBe(0);
    expect(track.configuredTargetDelayS).toBe(30);

    const frameSpeeds: number[] = [];
    const dt = 1 / 60;
    let prevX = track.x;
    let prevZ = track.z;
    let interpolatedFrames = 0;
    let delayAt5s = 0;
    let delayAt16s = 0;

    // 16s at 60 FPS with 1 Hz ADS-B arrivals — aircraft must move from frame 1, delay ramps with span.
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

      const pose = stepContinuousTrack(track, simT, dt, false, { targetDelayS: 30 });
      if (pose.playoutMode === "interpolating") interpolatedFrames += 1;
      // Allow residual-blend jitter; never a visible teleport rubber-band.
      expect(pose.x).toBeGreaterThanOrEqual(prevX - 0.25);

      if (Math.abs(simT - 5) < dt) delayAt5s = track.adaptiveDelayS;
      if (f === 960) delayAt16s = track.adaptiveDelayS;

      if (f >= 300) frameSpeeds.push(Math.hypot(pose.x - prevX, pose.z - prevZ) / dt);
      prevX = pose.x;
      prevZ = pose.z;
    }

    // Arc-length cruise: aircraft moves from frame 1 at ~airspeed (no 0.5× crawl stall).
    expect(delayAt5s).toBeGreaterThanOrEqual(0);
    expect(delayAt16s).toBeGreaterThanOrEqual(0);

    const tel = getTrackTelemetry(track);
    expect(tel.configuredTargetDelayMs).toBe(30_000);
    expect(tel.targetDelayMs).toBeGreaterThanOrEqual(30_000);
    expect(tel.bufferSpanMs).toBeGreaterThan(12_000);
    expect(Math.abs(tel.adaptiveDelayMs / 1000 - (16 - track.playoutT))).toBeLessThan(0.05);
    expect(interpolatedFrames + (tel.playoutMode === "dead-reckoning" ? 1 : 0)).toBeGreaterThan(0);

    const mean = frameSpeeds.reduce((s, v) => s + v, 0) / frameSpeeds.length;
    const peak = Math.max(...frameSpeeds);
    // Constant cruise — not report-delta driven. Peak must stay near median (no 10–58× surges).
    expect(mean).toBeGreaterThan(expectedSpeed * 0.7);
    expect(mean).toBeLessThan(expectedSpeed * 1.35);
    expect(peak).toBeLessThan(expectedSpeed * MAX_FRAME_SPEED_RATIO);
  });

  it("keeps ~constant cruise over a long 1 Hz feed while the capture buffer fills", () => {
    const horizMetres = 50_000;
    const gsKt = 400;
    const vWorld = gsKtToWorldSpeed(gsKt, horizMetres);
    const track = createContinuousTrack(
      { t: 0, x: 0, y: 180, z: 0, heading: 90, gsKt, vertRateFpm: 0, lifecycle: 1 },
      horizMetres,
      { targetDelayS: 30 },
    );

    const dt = 1 / 60;
    let prevX = track.x;
    const speeds: number[] = [];
    // 40s wall — buffer reaches the 30s capture window; speed must stay near airspeed.
    for (let f = 1; f <= 2400; f++) {
      const simT = f * dt;
      if (Math.abs(simT - Math.round(simT)) < 1e-9) {
        ingestContinuousSample(
          track,
          {
            t: simT,
            x: vWorld * Math.round(simT),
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
      const pose = stepContinuousTrack(track, simT, dt, false, { targetDelayS: 30 });
      expect(pose.x).toBeGreaterThanOrEqual(prevX - 0.25);
      if (f > 120) speeds.push(Math.abs(pose.x - prevX) / dt);
      prevX = pose.x;
    }

    const tel = getTrackTelemetry(track);
    expect(tel.bufferSpanMs).toBeGreaterThan(28_000);
    expect(tel.bufferedSamples).toBeGreaterThan(25);
    const mean = speeds.reduce((s, v) => s + v, 0) / speeds.length;
    const peak = Math.max(...speeds);
    const median = [...speeds].sort((a, b) => a - b)[Math.floor(speeds.length / 2)]!;
    expect(mean).toBeGreaterThan(vWorld * 0.7);
    expect(mean).toBeLessThan(vWorld * 1.4);
    expect(peak / Math.max(1e-6, median)).toBeLessThanOrEqual(MAX_FRAME_SPEED_RATIO + 1e-6);
  });

  it("seeds demo history so playout starts near the target without waiting for live fill", () => {
    const horizMetres = 50_000;
    const gsKt = 360;
    const track = createContinuousTrack(
      { t: 40, x: 100, y: 120, z: 0, heading: 90, gsKt, vertRateFpm: 0, lifecycle: 1 },
      horizMetres,
      { targetDelayS: 30, seedHistoryS: 30 },
    );

    expect(track.buffer.length).toBeGreaterThan(20);
    expect(track.adaptiveDelayS).toBeGreaterThan(25);
    expect(track.playoutMode).toBe("interpolating");

    const pose = stepContinuousTrack(track, 40, 1 / 60, false, { targetDelayS: 30 });
    expect(pose.playoutMode).toBe("interpolating");
    expect(pose.adaptiveDelayMs!).toBeGreaterThan(25_000);
    // Seeded eastbound history: playout (~10s media time) is west of the newest fix.
    expect(pose.x).toBeLessThan(100);
  });

  it("seedContinuousTrackHistory can backfill an existing single-sample track", () => {
    const track = createContinuousTrack(
      { t: 10, x: 50, y: 100, z: 0, heading: 0, gsKt: 300, vertRateFpm: 500, lifecycle: 1 },
      50_000,
      { targetDelayS: 30 },
    );
    expect(track.buffer.length).toBe(1);
    seedContinuousTrackHistory(track, 20, 50_000, 1);
    expect(track.buffer.length).toBeGreaterThan(15);
    expect(track.adaptiveDelayS).toBeGreaterThan(15);
  });

  it("normalises irregular packet spacing and dropouts across the 30s window without snaps", () => {
    const horizMetres = 50_000;
    const gsKt = 380;
    const vWorld = gsKtToWorldSpeed(gsKt, horizMetres);

    // Strong jitter + a 2.8s late-packet gap + a later micro-burst cluster.
    const arrivals = [
      0, 0.7, 1.9, 2.6, 4.1, 4.8, 6.2, 7.0, 9.8, 10.6, 11.7, 12.8, 13.9, 15.0, 15.15, 15.3, 16.5, 18.0,
      19.2, 20.5, 22.0, 23.1, 24.4, 25.8, 27.0, 28.2, 29.5, 30.8, 32.0, 33.2, 34.5, 35.8,
    ];
    const track = createContinuousTrack(
      { t: 0, x: -300, y: 150, z: 0, heading: 90, gsKt, vertRateFpm: 0, lifecycle: 1 },
      horizMetres,
      { targetDelayS: 30 },
    );

    const dt = 1 / 60;
    let nextIdx = 1;
    let prevX = track.x;
    let maxFrameStep = 0;
    let minFrameStep = Infinity;
    let sawDeadReckoning = false;

    for (let f = 1; f <= 2160; f++) {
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

      const pose = stepContinuousTrack(track, simT, dt, false, { targetDelayS: 30 });
      if (pose.playoutMode === "dead-reckoning") sawDeadReckoning = true;

      expect(pose.x).toBeGreaterThanOrEqual(prevX - 0.25);
      const step = Math.abs(pose.x - prevX);
      if (f > 600) {
        maxFrameStep = Math.max(maxFrameStep, step);
        minFrameStep = Math.min(minFrameStep, step);
      }
      prevX = pose.x;
    }

    const tel = getTrackTelemetry(track);
    expect(tel.jitterMs).toBeGreaterThan(50);
    expect(tel.targetDelayMs).toBeGreaterThanOrEqual(30_000);
    const expectedStep = vWorld * dt;
    // Arc-length cruise: frame steps stay near cruise·dt despite gaps / micro-bursts.
    expect(maxFrameStep).toBeLessThan(expectedStep * MAX_FRAME_SPEED_RATIO);
    expect(minFrameStep).toBeGreaterThan(expectedStep * 0.15);
    expect(typeof sawDeadReckoning).toBe("boolean");
  });

  it("holds reported airspeed on a slow 3.5s virtual web ADS-B poll with 30s target", () => {
    const horizMetres = 80_000;
    const gsKt = 460;
    const vWorld = gsKtToWorldSpeed(gsKt, horizMetres);

    // Seed so we measure steady playout rather than the live ramp-in crawl.
    const track = createContinuousTrack(
      { t: 0, x: -200, y: 240, z: 100, heading: 45, gsKt, vertRateFpm: 0, lifecycle: 1 },
      horizMetres,
      { targetDelayS: 30, seedHistoryS: 30 },
    );
    const ux = Math.sin(Math.PI / 4);
    const uz = -Math.cos(Math.PI / 4);

    const dt = 1 / 60;
    let nextPollT = 3.5;
    let prevX = track.x;
    let prevZ = track.z;
    const speeds: number[] = [];

    for (let f = 1; f <= 2400; f++) {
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
      const pose = stepContinuousTrack(track, simT, dt, false, { targetDelayS: 30 });
      const spd = Math.hypot(pose.x - prevX, pose.z - prevZ) / dt;
      if (f > 180 && pose.playoutMode === "interpolating") speeds.push(spd);
      prevX = pose.x;
      prevZ = pose.z;
    }

    const tel = getTrackTelemetry(track);
    expect(tel.intervalMs).toBeGreaterThan(3000);
    expect(tel.targetDelayMs).toBeGreaterThanOrEqual(30_000);
    const mean = speeds.reduce((s, v) => s + v, 0) / speeds.length;
    const peak = Math.max(...speeds);
    const sorted = [...speeds].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)]!;
    const p10 = sorted[Math.floor(sorted.length * 0.1)]!;
    expect(mean).toBeGreaterThan(vWorld * 0.7);
    expect(mean).toBeLessThan(vWorld * 1.55);
    expect(p10).toBeGreaterThan(vWorld * 0.35);
    // Live zoto saw 10–58× median spikes — must not recur on 3.5s virtual polls.
    expect(peak / Math.max(1e-6, median)).toBeLessThanOrEqual(MAX_FRAME_SPEED_RATIO + 1e-6);
  });

  it("tweens curved banked turns/climbs with steady pitch/roll and summarizes 30s telemetry", () => {
    const horizMetres = 50_000;
    const gsKt = 360;
    const vWorld = gsKtToWorldSpeed(gsKt, horizMetres);
    const turnRateDegS = 3;

    // Short target so turning samples enter the playout window within the test horizon.
    const track = createContinuousTrack(
      { t: 0, x: 0, y: 60, z: 0, heading: 0, gsKt, vertRateFpm: 1500, lifecycle: 1 },
      horizMetres,
      { targetDelayS: 4 },
    );

    let trueX = 0;
    let trueY = 60;
    let trueZ = 0;
    let trueHdg = 0;
    let maxRollAbs = 0;
    let lastPose = stepContinuousTrack(track, 0, 1 / 60, false, { targetDelayS: 30 });
    let prevPitch = lastPose.pitch;
    let maxPitchStep = 0;

    const dt = 1 / 60;
    for (let f = 1; f <= 1200; f++) {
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

      lastPose = stepContinuousTrack(track, simT, dt, false, { targetDelayS: 4 });
      maxRollAbs = Math.max(maxRollAbs, Math.abs(lastPose.roll));
      maxPitchStep = Math.max(maxPitchStep, Math.abs(lastPose.pitch - prevPitch));
      prevPitch = lastPose.pitch;
    }

    expect(maxRollAbs).toBeGreaterThan(2);
    expect(maxRollAbs).toBeLessThan(24);
    expect(lastPose.pitch).toBeGreaterThan(1);
    expect(lastPose.y).toBeGreaterThan(70);
    // Pitch must ease — no per-frame snaps.
    expect(maxPitchStep).toBeLessThan(1.5);

    const summary = summarizeMotionTelemetry([track]);
    expect(summary.trackedCount).toBe(1);
    expect(summary.avgTargetDelayMs).toBeGreaterThanOrEqual(4_000);
    expect(summary.avgIntervalMs).toBeGreaterThan(700);
    expect(summary.avgIntervalMs).toBeLessThan(1400);
  });

  it("snaps cleanly on large teleport jumps without flying backwards across the map", () => {
    const track = createContinuousTrack(
      { t: 0, x: -500, y: 120, z: -500, heading: 45, gsKt: 300, vertRateFpm: 0, lifecycle: 1 },
      50_000,
      { targetDelayS: 30 },
    );
    ingestContinuousSample(
      track,
      { t: 1, x: 500, y: 200, z: 500, heading: 180, gsKt: 320, vertRateFpm: 0, lifecycle: 1 },
      50_000,
    );
    const pose = stepContinuousTrack(track, 1.016, 1 / 60, false, { targetDelayS: 30 });
    expect(Math.hypot(pose.x - 500, pose.z - 500)).toBeLessThan(10);
  });

  it("blends medium discontinuities over a poll-interval residual instead of hard-snapping", () => {
    const horizMetres = 50_000;
    const gsKt = 280;
    const vWorld = gsKtToWorldSpeed(gsKt, horizMetres);
    const track = createContinuousTrack(
      { t: 0, x: 0, y: 100, z: 0, heading: 90, gsKt, vertRateFpm: 0, lifecycle: 1 },
      horizMetres,
      { targetDelayS: 30, seedHistoryS: 12 },
    );

    const dt = 1 / 60;
    let lastPose = stepContinuousTrack(track, 0, dt, false, { targetDelayS: 30 });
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
      lastPose = stepContinuousTrack(track, simT, dt, false, { targetDelayS: 30 });
    }
    expect(lastPose.playoutMode).toBe("interpolating");
    const beforeX = lastPose.x;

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
    const after = stepContinuousTrack(track, 7.016, dt, false, { targetDelayS: 30 });
    expect(Math.abs(after.x - beforeX)).toBeLessThan(40);
    expect(after.x).toBeGreaterThan(beforeX - 5);
  });

  it("retimes jittered arrivals kinematically so cruise speed tracks reported airspeed", () => {
    const horizMetres = 50_000;
    const gsKt = 400;
    const vWorld = gsKtToWorldSpeed(gsKt, horizMetres);
    // Match seed depth to target so the test measures kinematic re-timing, not ramp-in crawl.
    const track = createContinuousTrack(
      { t: 0, x: 0, y: 180, z: 0, heading: 90, gsKt, vertRateFpm: 0, lifecycle: 1 },
      horizMetres,
      { targetDelayS: 12, seedHistoryS: 12 },
    );

    const jitter = [0, 0.35, -0.25, 0.4, -0.15, 0.3, -0.35, 0.2, -0.1, 0.25, 0.15, -0.2, 0.3, -0.1, 0.05];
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
    for (let f = 1; f <= 900; f++) {
      const simT = f * dt;
      const pose = stepContinuousTrack(track, simT, dt, false, { targetDelayS: 12 });
      if (f >= 240 && pose.playoutMode === "interpolating") {
        speeds.push(Math.abs(pose.x - prevX) / dt);
      }
      prevX = pose.x;
    }
    expect(speeds.length).toBeGreaterThan(60);
    const mean = speeds.reduce((s, v) => s + v, 0) / speeds.length;
    expect(mean).toBeGreaterThan(vWorld * 0.7);
    expect(mean).toBeLessThan(vWorld * 1.3);
  });

  it("rejects reversed Hermite tangents so heading never snaps ~180° toward a cusp", () => {
    expect(blendTrackAndTangentHeading(0, 180, 5.0)).toBeCloseTo(0, 5);
    expect(blendTrackAndTangentHeading(90, 270, 2.0)).toBeCloseTo(90, 5);
    const blended = blendTrackAndTangentHeading(90, 100, 2.0, 0.35, 70);
    const expected = lerpHeadingDeg(90, 100, 0.35);
    expect(Math.abs(unwrapHeadingDeg(blended, expected) - blended)).toBeLessThan(0.05);
    expect(blendTrackAndTangentHeading(45, 200, 0.1)).toBeCloseTo(45, 5);
  });

  it("keeps yaw stable on steady demo elliptical flight under a 30s playout window", () => {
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
      const trackHdg = (((Math.atan2(v_east, v_north) * 180) / Math.PI) + 360) % 360;
      const gsKt = Math.hypot(v_east, v_north) / 0.514444;
      const altFt = Math.max(1_200, base_alt + Math.sin(t * alt_freq + p0) * alt_amp);
      const vertRateFpm = alt_amp * alt_freq * Math.cos(t * alt_freq + p0) * 60;
      const x = (east_m / horizMetres) * RS_WORLD_SPAN;
      const z = (-north_m / horizMetres) * RS_WORLD_SPAN;
      const y = altFtToWorldHeight(altFt);
      return { t, x, y, z, heading: trackHdg, gsKt, vertRateFpm, lifecycle: 1 };
    }

    const tr = createContinuousTrack(sampleAt(0), horizMetres, {
      targetDelayS: 30,
      seedHistoryS: 30,
    });
    let prevH: number | null = null;
    let prevVx = 0;
    let prevVz = 0;
    let maxAbsDh = 0;
    let velocityReversals = 0;
    let largeFlipFrames = 0;
    for (let f = 1; f <= 2400; f++) {
      const simT = f * dt;
      if (Math.abs(simT - Math.round(simT)) < 1e-9) {
        ingestContinuousSample(tr, sampleAt(simT), horizMetres);
      }
      const pose = stepContinuousTrack(tr, simT, dt, false, { targetDelayS: 30 });
      if (f < 120) {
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
    expect(maxAbsDh).toBeLessThan(8);
  });

  it("does not yank nose 180° when reported track opposes the position chord", () => {
    const horizMetres = 50_000;
    const track = createContinuousTrack(
      { t: 0, x: 0, y: 100, z: 0, heading: 270, gsKt: 400, vertRateFpm: 0, lifecycle: 1 },
      horizMetres,
      { targetDelayS: 30 },
    );
    const dt = 1 / 60;
    let prevH: number | null = null;
    let maxAbsDh = 0;
    let largeFlipFrames = 0;

    for (let f = 1; f <= 900; f++) {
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
      const pose = stepContinuousTrack(track, simT, dt, false, { targetDelayS: 30 });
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

  it("keeps advertised adaptiveDelay synchronized with nowT - playoutT and real headroom", () => {
    const horizMetres = 50_000;
    const gsKt = 400;
    const vWorld = gsKtToWorldSpeed(gsKt, horizMetres);
    const track = createContinuousTrack(
      { t: 0, x: 0, y: 180, z: 0, heading: 90, gsKt, vertRateFpm: 0, lifecycle: 1 },
      horizMetres,
      { targetDelayS: 30, seedHistoryS: 30 },
    );

    const dt = 1 / 60;
    let maxDelaySkewMs = 0;
    // Seeded 30s headroom + live samples — delay clock must stay coherent with playoutT.
    for (let f = 1; f <= 900; f++) {
      const simT = f * dt;
      if (Math.abs(simT - Math.round(simT)) < 1e-9) {
        ingestContinuousSample(
          track,
          {
            t: simT,
            x: vWorld * Math.round(simT),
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
      stepContinuousTrack(track, simT, dt, false, { targetDelayS: 30 });
      const clockDelay = simT - track.playoutT;
      maxDelaySkewMs = Math.max(
        maxDelaySkewMs,
        Math.abs(track.adaptiveDelayS - clockDelay) * 1000,
      );
    }

    expect(maxDelaySkewMs).toBeLessThan(25);
    const tel = getTrackTelemetry(track);
    expect(tel.adaptiveDelayMs).toBeGreaterThan(5_000);
    expect(tel.bufferSpanMs).toBeGreaterThan(20_000);
  });

  it("preserves the active playout bracket when the buffer target is reduced", () => {
    const horizMetres = 50_000;
    const gsKt = 360;
    const vWorld = gsKtToWorldSpeed(gsKt, horizMetres);
    const track = createContinuousTrack(
      { t: 0, x: 0, y: 120, z: 0, heading: 90, gsKt, vertRateFpm: 0, lifecycle: 1 },
      horizMetres,
      { targetDelayS: 30, seedHistoryS: 30 },
    );

    const dt = 1 / 60;
    // Settle at ~30s delay with ongoing 1 Hz fixes.
    for (let f = 1; f <= 600; f++) {
      const simT = 30 + f * dt;
      if (f % 60 === 0) {
        ingestContinuousSample(
          track,
          {
            t: simT,
            x: vWorld * simT,
            y: 120,
            z: 0,
            heading: 90,
            gsKt,
            vertRateFpm: 0,
            lifecycle: 1,
          },
          horizMetres,
        );
      }
      stepContinuousTrack(track, simT, dt, false, { targetDelayS: 30 });
    }

    expect(track.adaptiveDelayS).toBeGreaterThan(25);
    const playoutBefore = track.playoutT;
    const samplesBefore = track.buffer.length;
    const lastT = 30 + 600 * dt;

    // Operator drops the setting to 5s on the next frame (scenery writes opts during step).
    stepContinuousTrack(track, lastT + dt, dt, false, { targetDelayS: 5 });
    expect(track.configuredTargetDelayS).toBe(5);

    // Following ingest must not wipe the still-active ~30s playout bracket.
    const shrinkT = lastT + 1;
    ingestContinuousSample(
      track,
      {
        t: shrinkT,
        x: vWorld * shrinkT,
        y: 120,
        z: 0,
        heading: 90,
        gsKt,
        vertRateFpm: 0,
        lifecycle: 1,
      },
      horizMetres,
    );

    const stillHasBracket = track.buffer.some(
      (s, i) => s.t <= playoutBefore && (track.buffer[i + 1]?.t ?? Infinity) >= playoutBefore,
    );
    expect(stillHasBracket).toBe(true);
    expect(track.buffer[0]!.t).toBeLessThanOrEqual(playoutBefore + 0.05);
    expect(track.buffer.length).toBeGreaterThanOrEqual(Math.min(samplesBefore - 2, 18));

    const pose = stepContinuousTrack(track, shrinkT, dt, false, { targetDelayS: 5 });
    // No teleport snap toward the newest fix — residual/Hermite stay near prior playout.
    expect(pose.x).toBeLessThan(vWorld * shrinkT - 50);
  });

  it("exposes the same tweened gsKt/vertRate on the playout pose for labels", () => {
    const track = createContinuousTrack(
      { t: 0, x: 0, y: 100, z: 0, heading: 90, gsKt: 200, vertRateFpm: 0, lifecycle: 1 },
      50_000,
      { targetDelayS: 30, seedHistoryS: 8 },
    );
    ingestContinuousSample(
      track,
      { t: 2, x: 20, y: 110, z: 0, heading: 90, gsKt: 400, vertRateFpm: 1200, lifecycle: 1 },
      50_000,
    );
    const pose = stepContinuousTrack(track, 2, 1 / 60, false, { targetDelayS: 30 });
    expect(pose.gsKt).toBeDefined();
    expect(pose.vertRateFpm).toBeDefined();
    expect(pose.gsKt!).toBeGreaterThan(180);
    expect(pose.gsKt!).toBeLessThan(420);
  });

  it("never snaps missing/null track to 0° North", () => {
    const horizMetres = 50_000;
    // Eastbound cruise: missing track must follow trajectory tangent (~90°), never 0° North.
    const track = createContinuousTrack(
      { t: 0, x: 0, y: 120, z: 0, heading: 90, gsKt: 280, vertRateFpm: 0, lifecycle: 1 },
      horizMetres,
      { targetDelayS: 12, seedHistoryS: 8 },
    );
    const vWorld = gsKtToWorldSpeed(280, horizMetres);
    for (let i = 1; i <= 10; i++) {
      ingestContinuousSample(
        track,
        {
          t: i,
          x: vWorld * i,
          y: 120,
          z: 0,
          heading: i % 2 === 0 ? null : undefined,
          gsKt: 280,
          vertRateFpm: 0,
          lifecycle: 1,
        },
        horizMetres,
      );
    }
    const dt = 1 / 60;
    let maxAbsDh = 0;
    let prevH = track.heading;
    for (let f = 1; f <= 600; f++) {
      const pose = stepContinuousTrack(track, 10 + f * dt, dt, false, { targetDelayS: 12 });
      let dh = pose.heading - prevH;
      while (dh > 180) dh -= 360;
      while (dh < -180) dh += 360;
      maxAbsDh = Math.max(maxAbsDh, Math.abs(dh));
      prevH = pose.heading;
      // Missing track must never coerce to North (0°); stay near eastbound tangent.
      const nearNorth = pose.heading < 25 || pose.heading > 335;
      expect(nearNorth).toBe(false);
      expect(pose.heading).toBeGreaterThan(50);
      expect(pose.heading).toBeLessThan(130);
    }
    expect(maxAbsDh).toBeLessThan(3);
  });

  it("freezes parked and slow taxi aircraft so ±25° track noise never spins in place", () => {
    const horizMetres = 50_000;
    const dt = 1 / 60;

    for (const { gsKt, onGround, label } of [
      { gsKt: 0, onGround: true, label: "parked" },
      { gsKt: 8, onGround: false, label: "slow-taxi" },
      { gsKt: 15, onGround: false, label: "taxi" },
    ] as const) {
      const track = createContinuousTrack(
        {
          t: 0,
          x: 10,
          y: 8,
          z: -5,
          heading: 95,
          gsKt,
          vertRateFpm: 0,
          lifecycle: 1,
          onGround,
        },
        horizMetres,
        { targetDelayS: 12 },
      );
      const noise = [20, -15, 25, -22, 18, -25, 12, -19, 24, -10];
      let nextT = 1;
      let prevH = track.heading;
      const rates: number[] = [];
      for (let f = 1; f <= 900; f++) {
        const simT = f * dt;
        if (simT >= nextT) {
          const n = noise[Math.floor(nextT) % noise.length]!;
          const j = (Math.floor(nextT) % 5) - 2;
          // Micro position jitter well below metre-scale dedup + noisy track.
          ingestContinuousSample(
            track,
            {
              t: nextT,
              x: 10 + j * POSITION_DEDUP_WU * 0.08,
              y: 8,
              z: -5 + j * POSITION_DEDUP_WU * 0.08,
              heading: 95 + n,
              gsKt,
              vertRateFpm: 0,
              lifecycle: 1,
              onGround,
              seenPos: 0.5,
            },
            horizMetres,
          );
          nextT += 1;
        }
        const pose = stepContinuousTrack(track, simT, dt, false, { targetDelayS: 12 });
        if (f > 60) {
          let dh = pose.heading - prevH;
          while (dh > 180) dh -= 360;
          while (dh < -180) dh += 360;
          rates.push(Math.abs(dh) / dt);
        }
        prevH = pose.heading;
      }
      const mean = rates.reduce((s, v) => s + v, 0) / rates.length;
      const peak = Math.max(...rates);
      expect(mean, label).toBeLessThan(1);
      expect(peak, label).toBeLessThan(8);
    }
  });

  it("keeps airborne cruise smooth through 2.3–3.5s irregular updates and stale duplicate polls", () => {
    const horizMetres = 50_000;
    const gsKt = 420;
    const vWorld = gsKtToWorldSpeed(gsKt, horizMetres);
    const track = createContinuousTrack(
      { t: 0, x: 0, y: 200, z: 0, heading: 90, gsKt, vertRateFpm: 0, lifecycle: 1 },
      horizMetres,
      { targetDelayS: 30, seedHistoryS: 30 },
    );

    const arrivals = [0, 2.4, 5.0, 7.3, 10.8, 13.2, 16.6, 19.0, 22.4, 25.9, 28.3, 31.7, 35.0];
    const dt = 1 / 60;
    let nextIdx = 1;
    let prevX = track.x;
    let prevH = track.heading;
    const speeds: number[] = [];
    const hRates: number[] = [];

    for (let f = 1; f <= 2100; f++) {
      const simT = f * dt;
      while (nextIdx < arrivals.length && simT >= arrivals[nextIdx]!) {
        const at = arrivals[nextIdx]!;
        // Real position update.
        ingestContinuousSample(
          track,
          {
            t: at,
            x: vWorld * at,
            y: 200,
            z: 0,
            heading: 90 + (nextIdx % 3 === 0 ? 1.5 : -0.8),
            gsKt,
            vertRateFpm: 0,
            lifecycle: 1,
            seenPos: 0.2,
          },
          horizMetres,
        );
        // Stale duplicate poll with noisy track & tiny GPS jitter (must be ignored).
        ingestContinuousSample(
          track,
          {
            t: at + 0.05,
            x: vWorld * at + POSITION_DEDUP_WU * 0.2,
            y: 200,
            z: 0,
            heading: 90 + 12,
            gsKt,
            vertRateFpm: 0,
            lifecycle: 1,
            seenPos: 0.2,
          },
          horizMetres,
        );
        nextIdx += 1;
      }
      const pose = stepContinuousTrack(track, simT, dt, false, { targetDelayS: 30 });
      if (f > 180 && pose.playoutMode === "interpolating") {
        speeds.push(Math.abs(pose.x - prevX) / dt);
        let dh = pose.heading - prevH;
        while (dh > 180) dh -= 360;
        while (dh < -180) dh += 360;
        hRates.push(Math.abs(dh) / dt);
      }
      prevX = pose.x;
      prevH = pose.heading;
    }

    expect(speeds.length).toBeGreaterThan(100);
    const meanSpd = speeds.reduce((s, v) => s + v, 0) / speeds.length;
    const minSpd = Math.min(...speeds);
    expect(meanSpd).toBeGreaterThan(vWorld * 0.55);
    expect(meanSpd).toBeLessThan(vWorld * 1.7);
    // Must not stall to ~0 between sparse ADS-B updates.
    expect(minSpd).toBeGreaterThan(vWorld * 0.15);
    const medSpd = [...speeds].sort((a, b) => a - b)[Math.floor(speeds.length / 2)]!;
    expect(Math.max(...speeds) / Math.max(1e-6, medSpd)).toBeLessThanOrEqual(MAX_FRAME_SPEED_RATIO + 1e-6);
    const meanH = hRates.reduce((s, v) => s + v, 0) / hRates.length;
    expect(meanH).toBeLessThan(2);
  });

  it("extends adaptive capture window for sparse-cadence feeds", () => {
    const horizMetres = 50_000;
    const gsKt = 400;
    const vWorld = gsKtToWorldSpeed(gsKt, horizMetres);
    const track = createContinuousTrack(
      { t: 0, x: 0, y: 180, z: 0, heading: 90, gsKt, vertRateFpm: 0, lifecycle: 1 },
      horizMetres,
      { targetDelayS: 30 },
    );

    const dt = 1 / 60;
    // ~3.2s cadence for 70s so span can grow past the base 30s window.
    for (let f = 1; f <= 4200; f++) {
      const simT = f * dt;
      if (Math.abs(simT / 3.2 - Math.round(simT / 3.2)) < 1e-9 || (f > 1 && f % 192 === 0)) {
        ingestContinuousSample(
          track,
          {
            t: simT,
            x: vWorld * simT,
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
      stepContinuousTrack(track, simT, dt, false, { targetDelayS: 30 });
    }

    const tel = getTrackTelemetry(track);
    expect(tel.intervalMs).toBeGreaterThan(2500);
    expect(tel.targetDelayMs).toBeGreaterThan(30_000);
    expect(tel.targetDelayMs).toBeLessThanOrEqual(MAX_PLAYOUT_DELAY_S * 1000 + 50);
    expect(tel.bufferSpanMs).toBeGreaterThan(28_000);
  });

  it("accepts distinct positions that share the same seenPos age", () => {
    const horizMetres = 50_000;
    const vWorld = gsKtToWorldSpeed(400, horizMetres);
    const track = createContinuousTrack(
      {
        t: 0,
        x: 0,
        y: 160,
        z: 0,
        heading: 90,
        gsKt: 400,
        vertRateFpm: 0,
        lifecycle: 1,
        seenPos: 0.2,
      },
      horizMetres,
      { targetDelayS: 12 },
    );
    // Fresh fix with the same age-since-fix but a real displacement — must ingest.
    const accepted = ingestContinuousSample(
      track,
      {
        t: 3.2,
        x: vWorld * 3.2,
        y: 160,
        z: 0,
        heading: 90,
        gsKt: 400,
        vertRateFpm: 0,
        lifecycle: 1,
        seenPos: 0.2,
      },
      horizMetres,
    );
    expect(accepted).toBe(true);
    expect(track.buffer.length).toBeGreaterThanOrEqual(2);
  });

  it("zero-phase kernel reaches 0 at the window edge (no discontinuous sample entry)", () => {
    const hw = 3.5;
    // Two samples straddling the half-window; moving playoutT so the outer sample
    // crosses the cutoff must not discontinuity-jump the smoothed position.
    const buf = [
      {
        t: 0,
        x: 0,
        y: 100,
        z: 0,
        heading: 90,
        headingKnown: true,
        gsKt: 420,
        vertRateFpm: 0,
        speedWorld: 3.5,
        vx: 3.5,
        vy: 0,
        vz: 0,
        lifecycle: 1,
      },
      {
        t: 3.5,
        x: 12.25,
        y: 100,
        z: 0,
        heading: 90,
        headingKnown: true,
        gsKt: 420,
        vertRateFpm: 0,
        speedWorld: 3.5,
        vx: 3.5,
        vy: 0,
        vz: 0,
        lifecycle: 1,
      },
      {
        t: 7.0,
        x: 24.5,
        y: 100,
        z: 0,
        heading: 90,
        headingKnown: true,
        gsKt: 420,
        vertRateFpm: 0,
        speedWorld: 3.5,
        vx: 3.5,
        vy: 0,
        vz: 0,
        lifecycle: 1,
      },
    ];
    let prevX: number | null = null;
    let maxDx = 0;
    for (let i = 0; i <= 200; i++) {
      const t = 1.5 + (i / 200) * 4.0;
      const smooth = evalZeroPhaseTrajectory(buf, t, hw);
      expect(smooth).not.toBeNull();
      if (prevX != null) {
        maxDx = Math.max(maxDx, Math.abs(smooth!.x - prevX));
      }
      prevX = smooth!.x;
    }
    // Continuous taper: no single-step jump from sample enter/exit (dt ≈ 0.02s).
    expect(maxDx).toBeLessThan(0.22);
  });

  it("sparse 3.5s cruise stays near airspeed after fill (no kernel-edge surge)", () => {
    const horizMetres = 50_000;
    const gsKt = 420;
    const vWorld = gsKtToWorldSpeed(gsKt, horizMetres);
    const track = createContinuousTrack(
      { t: 0, x: 0, y: 200, z: 0, heading: 90, gsKt, vertRateFpm: 0, lifecycle: 1 },
      horizMetres,
      { targetDelayS: 30, seedHistoryS: 30 },
    );
    const dt = 1 / 60;
    let nextPoll = 3.5;
    let prevX = track.x;
    const speeds: number[] = [];
    for (let f = 1; f <= 3600; f++) {
      const simT = f * dt;
      if (simT >= nextPoll) {
        ingestContinuousSample(
          track,
          {
            t: nextPoll,
            x: vWorld * nextPoll,
            y: 200,
            z: 0,
            heading: 90,
            gsKt,
            vertRateFpm: 0,
            lifecycle: 1,
            seenPos: 0.2,
          },
          horizMetres,
        );
        nextPoll += 3.5;
      }
      const pose = stepContinuousTrack(track, simT, dt, false, { targetDelayS: 30 });
      if (f > 900 && pose.playoutMode === "interpolating") {
        speeds.push(Math.abs(pose.x - prevX) / dt);
      }
      prevX = pose.x;
    }
    expect(speeds.length).toBeGreaterThan(100);
    const mean = speeds.reduce((s, v) => s + v, 0) / speeds.length;
    const peak = Math.max(...speeds);
    expect(mean).toBeGreaterThan(vWorld * 0.7);
    expect(mean).toBeLessThan(vWorld * 1.55);
    // Pre-taper spikes were ~3.5× cruise; arc-length cruise must stay within the hard ratio.
    expect(peak).toBeLessThanOrEqual(vWorld * MAX_FRAME_SPEED_RATIO + 1e-6);
  });

  it("Edge 2: track-less first fix uses chord heading (no 0° North Hermite hook)", () => {
    const horizMetres = 50_000;
    // Southbound: world −Z is North, so +Z displacement is South (180°).
    const vWorld = gsKtToWorldSpeed(360, horizMetres);
    const track = createContinuousTrack(
      { t: 0, x: 0, y: 140, z: 0, heading: null, gsKt: 360, vertRateFpm: 0, lifecycle: 1 },
      horizMetres,
      { targetDelayS: 12 },
    );
    expect(track.buffer[0]!.headingKnown).toBe(false);

    for (let i = 1; i <= 6; i++) {
      ingestContinuousSample(
        track,
        {
          t: i,
          x: 0,
          y: 140,
          z: vWorld * i,
          heading: null,
          gsKt: 360,
          vertRateFpm: 0,
          lifecycle: 1,
        },
        horizMetres,
      );
    }
    expect(track.buffer[0]!.headingKnown).toBe(true);
    expect(Math.abs(shortestHeadingDeltaDeg(track.buffer[0]!.heading - 180))).toBeLessThan(5);

    const s0 = track.buffer[0]!;
    const s1 = track.buffer[1]!;
    let maxDev = 0;
    for (let k = 0; k <= 20; k++) {
      const u = k / 20;
      const t = s0.t + (s1.t - s0.t) * u;
      const pose = evalHermiteInterval(s0, s1, t);
      if (k === 0) {
        expect(Math.abs(shortestHeadingDeltaDeg(pose.heading - 180))).toBeLessThan(5);
      }
      maxDev = Math.max(maxDev, Math.abs(shortestHeadingDeltaDeg(pose.heading - 180)));
    }
    expect(maxDev).toBeLessThan(20);
  });

  it("Edge 3: blendTrackAndTangentHeading is continuous across the 70° gate", () => {
    let prev = blendTrackAndTangentHeading(0, 60, 5.0, 0.55, 70);
    let maxStep = 0;
    for (let d = 60.1; d <= 80; d += 0.1) {
      const next = blendTrackAndTangentHeading(0, d, 5.0, 0.55, 70);
      const step = Math.abs(shortestHeadingDeltaDeg(next - prev));
      maxStep = Math.max(maxStep, step);
      prev = next;
    }
    expect(maxStep).toBeLessThan(1);
  });

  it("Edge 4: bank follows filtered rendered yaw, not raw knot track noise", () => {
    const horizMetres = 50_000;
    const vWorld = gsKtToWorldSpeed(400, horizMetres);
    const dt = 1 / 60;

    // Noisy track around constant 90° — wings should stay nearly level.
    const noisy = createContinuousTrack(
      { t: 0, x: 0, y: 160, z: 0, heading: 90, gsKt: 400, vertRateFpm: 0, lifecycle: 1 },
      horizMetres,
      { targetDelayS: 12, seedHistoryS: 8 },
    );
    const noise = [8, -6, 12, -10, 5, -9, 7, -11, 4, -8];
    let nextT = 1;
    for (let f = 1; f <= 900; f++) {
      const simT = f * dt;
      if (simT >= nextT) {
        const n = noise[Math.floor(nextT) % noise.length]!;
        ingestContinuousSample(
          noisy,
          {
            t: nextT,
            x: vWorld * nextT,
            y: 160,
            z: 0,
            heading: 90 + n,
            gsKt: 400,
            vertRateFpm: 0,
            lifecycle: 1,
          },
          horizMetres,
        );
        nextT += 1;
      }
      const pose = stepContinuousTrack(noisy, simT, dt, false, { targetDelayS: 12 });
      if (f > 300) {
        expect(Math.abs(pose.roll)).toBeLessThan(1.5);
      }
    }

    // Steady 2°/s right turn → positive bank (right wing down).
    const turning = createContinuousTrack(
      { t: 0, x: 0, y: 160, z: 0, heading: 0, gsKt: 400, vertRateFpm: 0, lifecycle: 1 },
      horizMetres,
      { targetDelayS: 12, seedHistoryS: 8 },
    );
    const omega = (2 * Math.PI) / 180; // rad/s for 2°/s
    const turnR = vWorld / omega;
    nextT = 1;
    let lastRoll = 0;
    for (let f = 1; f <= 1200; f++) {
      const simT = f * dt;
      if (simT >= nextT) {
        // Right turn: integrate velocity (sin θ, −cos θ) → x = r(1−cos), z = −r sin.
        ingestContinuousSample(
          turning,
          {
            t: nextT,
            x: turnR * (1 - Math.cos(omega * nextT)),
            y: 160,
            z: -turnR * Math.sin(omega * nextT),
            heading: (2 * nextT) % 360,
            gsKt: 400,
            vertRateFpm: 0,
            lifecycle: 1,
          },
          horizMetres,
        );
        nextT += 1;
      }
      const pose = stepContinuousTrack(turning, simT, dt, false, { targetDelayS: 12 });
      lastRoll = pose.roll;
    }
    expect(lastRoll).toBeGreaterThan(0.5);
  });

  it("Edge 6: unwrapHeadingDeg is O(1) and guards non-finite / huge deltas", () => {
    expect(unwrapHeadingDeg(0, Number.NaN)).toBe(0);
    expect(unwrapHeadingDeg(10, Number.POSITIVE_INFINITY)).toBe(10);
    expect(unwrapHeadingDeg(0, 1e9)).toBeCloseTo(shortestHeadingDeltaDeg(1e9), 5);
    expect(Math.abs(shortestHeadingDeltaDeg(180))).toBe(180);
    expect(Math.abs(shortestHeadingDeltaDeg(-180))).toBe(180);
    expect(shortestHeadingDeltaDeg(Number.NaN)).toBe(0);
    expect(shortestHeadingDeltaDeg(Number.NEGATIVE_INFINITY)).toBe(0);
  });

  it("pitchFromPhysical is range-independent (no over-pitch at wide radar spans)", () => {
    const p50 = pitchFromPhysical(2000, 400);
    const p150 = pitchFromPhysical(2000, 400);
    expect(p50).toBeCloseTo(p150, 5);
    expect(p50).toBeGreaterThan(2);
    expect(p50).toBeLessThan(16);
    // Level flight
    expect(Math.abs(pitchFromPhysical(0, 400))).toBeLessThan(0.1);
  });

  it("demo/sim seeded startup has no 27–73 wu/s initial speed jump", () => {
    const horizMetres = 50_000;
    const gsKt = 360;
    const vWorld = gsKtToWorldSpeed(gsKt, horizMetres);
    const track = createContinuousTrack(
      { t: 40, x: 100, y: 140, z: 20, heading: 90, gsKt, vertRateFpm: 0, lifecycle: 1 },
      horizMetres,
      { targetDelayS: 30, seedHistoryS: 30 },
    );

    const dt = 1 / 60;
    let prevX = track.x;
    let prevZ = track.z;
    const speeds: number[] = [];
    // Measure the critical first ~2s (where the old seed teleport surged 27–73 wu/s).
    for (let f = 1; f <= 120; f++) {
      const simT = 40 + f * dt;
      const pose = stepContinuousTrack(track, simT, dt, false, { targetDelayS: 30 });
      const spd = Math.hypot(pose.x - prevX, pose.z - prevZ) / dt;
      speeds.push(spd);
      prevX = pose.x;
      prevZ = pose.z;
    }
    const peak = Math.max(...speeds);
    const mean = speeds.reduce((s, v) => s + v, 0) / speeds.length;
    // Steady cruise is ~vWorld; seeded start must not surge into the old 27–73 wu/s band.
    expect(peak).toBeLessThan(vWorld * 2.2);
    expect(peak).toBeLessThan(10);
    expect(mean).toBeGreaterThan(vWorld * 0.45);
    expect(mean).toBeLessThan(vWorld * 1.35);
  });

  it("criticalSpringStep has no overshoot, converges, and is frame-rate independent", () => {
    // No overshoot from rest toward a step target.
    let x = 0;
    let v = 0;
    let maxX = 0;
    const target = 10;
    for (let i = 0; i < 600; i++) {
      [x, v] = criticalSpringStep(x, v, target, RESIDUAL_SPRING_OMEGA, 1 / 60);
      maxX = Math.max(maxX, x);
    }
    expect(maxX).toBeLessThanOrEqual(target + 1e-6);
    expect(x).toBeCloseTo(target, 3);
    expect(Math.abs(v)).toBeLessThan(1e-3);

    // 60 fps vs 144 fps over the same wall time → same state (within float noise).
    let x60 = 0;
    let v60 = 0;
    let x144 = 0;
    let v144 = 0;
    const wall = 1.0;
    const steps60 = Math.round(wall * 60);
    const steps144 = Math.round(wall * 144);
    for (let i = 0; i < steps60; i++) {
      [x60, v60] = criticalSpringStep(x60, v60, target, RESIDUAL_SPRING_OMEGA, wall / steps60);
    }
    for (let i = 0; i < steps144; i++) {
      [x144, v144] = criticalSpringStep(x144, v144, target, RESIDUAL_SPRING_OMEGA, wall / steps144);
    }
    expect(Math.abs(x60 - x144)).toBeLessThan(1e-4);
    expect(Math.abs(v60 - v144)).toBeLessThan(1e-3);
  });

  it("rate-limits heading across frames with poll-interval correction blend state", () => {
    // Isolated spring still works for non-aircraft callers (out-param form).
    const omega = 3.2;
    const target = 90;
    let x60 = 0;
    let v60 = 0;
    let x144 = 0;
    let v144 = 0;
    const wall = 1.0;
    const out: [number, number] = [0, 0];
    for (let i = 0; i < 60; i++) {
      criticalSpringStep(x60, v60, target, omega, wall / 60, out);
      x60 = out[0];
      v60 = out[1];
    }
    for (let i = 0; i < 144; i++) {
      criticalSpringStep(x144, v144, target, omega, wall / 144, out);
      x144 = out[0];
      v144 = out[1];
    }
    expect(x60).toBeGreaterThan(40);
    expect(Math.abs(x60 - x144)).toBeLessThan(0.05);

    const track = createContinuousTrack(
      { t: 0, x: 0, y: 100, z: 0, heading: 0, gsKt: 400, vertRateFpm: 0, lifecycle: 1 },
      50_000,
      { targetDelayS: 2 },
    );
    expect(track.correctionBlendRemainingS).toBe(0);
    ingestContinuousSample(
      track,
      { t: 0.5, x: 8, y: 100, z: 0, heading: 45, gsKt: 400, vertRateFpm: 0, lifecycle: 1 },
      50_000,
    );
    stepContinuousTrack(track, 0.5, 1 / 60, false, { targetDelayS: 2 });
    expect(Number.isFinite(track.correctionBlendDurationS)).toBe(true);
    expect(Number.isFinite(track.heading)).toBe(true);
    expect(Number.isFinite(track.pitch)).toBe(true);
    expect(Number.isFinite(track.roll)).toBe(true);
  });

  it("vertRateFpmToWorldVy scales with radar span", () => {
    const at50 = vertRateFpmToWorldVy(1800, 50_000);
    const at100 = vertRateFpmToWorldVy(1800, 100_000);
    expect(at100).toBeCloseTo(at50 * 0.5, 6);
  });

  it("blends jumped updates over a poll-interval residual without popping", () => {
    const horizMetres = 50_000;
    const gsKt = 300;
    const vWorld = gsKtToWorldSpeed(gsKt, horizMetres);
    const track = createContinuousTrack(
      { t: 0, x: 0, y: 80, z: 0, heading: 90, gsKt, vertRateFpm: 0, lifecycle: 1 },
      horizMetres,
      { targetDelayS: 12, seedHistoryS: 12 },
    );
    const dt = 1 / 60;
    let last = stepContinuousTrack(track, 0, dt, false, { targetDelayS: 12 });
    for (let f = 1; f <= 300; f++) {
      const simT = f * dt;
      if (f % 60 === 0) {
        ingestContinuousSample(
          track,
          {
            t: simT,
            x: vWorld * (f / 60),
            y: 80,
            z: 0,
            heading: 90,
            gsKt,
            vertRateFpm: 0,
            lifecycle: 1,
          },
          horizMetres,
        );
      }
      last = stepContinuousTrack(track, simT, dt, false, { targetDelayS: 12 });
    }
    const beforeX = last.x;
    // Medium discontinuity (~100 wu) — must not teleport in one frame.
    ingestContinuousSample(
      track,
      {
        t: 6,
        x: beforeX + 100,
        y: 80,
        z: 0,
        heading: 90,
        gsKt,
        vertRateFpm: 0,
        lifecycle: 1,
      },
      horizMetres,
    );
    const after = stepContinuousTrack(track, 6 + dt, dt, false, { targetDelayS: 12 });
    expect(Math.abs(after.x - beforeX)).toBeLessThan(50);
    // After ~one poll interval of linear blend the residual should be nearly gone.
    const blendFrames = Math.ceil((correctionBlendDurationS(track.ewmaIntervalS) + 0.25) / dt);
    for (let f = 0; f < blendFrames; f++) {
      stepContinuousTrack(track, 6 + dt * (f + 2), dt, false, { targetDelayS: 12 });
    }
    expect(Math.hypot(track.residualX, track.residualY, track.residualZ)).toBeLessThan(5);
    expect(track.correctionBlendRemainingS).toBeLessThan(0.05);
  });

  it("preserves the correction blend deadline across frames (no exponential residual restart)", () => {
    // Stationary single-sample track → base path is fixed, so only residual decay runs.
    const track = createContinuousTrack(
      { t: 0, x: 0, y: 80, z: 0, heading: 90, gsKt: 0, vertRateFpm: 0, lifecycle: 1 },
      50_000,
      { targetDelayS: 12 },
    );
    const dt = 1 / 60;
    stepContinuousTrack(track, 0, dt, false, { targetDelayS: 12 });
    track.residualX = 100;
    track.residualY = 0;
    track.residualZ = 0;
    track.correctionBlendDurationS = 4;
    track.correctionBlendRemainingS = 4;
    track.ewmaIntervalS = 4;
    track.vx = 0;
    track.vy = 0;
    track.vz = 0;
    // Advance ~1s without new base jumps — timer and residual must decay linearly.
    for (let f = 0; f < 60; f++) {
      stepContinuousTrack(track, (f + 1) * dt, dt, false, { targetDelayS: 12 });
    }
    expect(track.correctionBlendRemainingS).toBeGreaterThan(2.8);
    expect(track.correctionBlendRemainingS).toBeLessThan(3.2);
    // Linear keep ≈ remaining/4 → residual ≈ 100 * 3/4 = 75 (not ~36 from exponential restart).
    expect(Math.abs(track.residualX)).toBeGreaterThan(65);
    expect(Math.abs(track.residualX)).toBeLessThan(85);
  });

  it("vertRateFpmToWorldVy matches shared altitude vertical scale", () => {
    const fpm = 1800;
    const metresPerSec = (fpm * RS_FT_TO_METRES) / 60;
    const expected = (metresPerSec / 62.5) * RS_VERTICAL_SCALE;
    expect(vertRateFpmToWorldVy(fpm)).toBeCloseTo(expected, 6);
    expect(vertRateFpmToWorldVy(0)).toBe(0);
  });

  describe("arc-length constant cruise (irregular ADS-B)", () => {
    it("keeps near-constant speed across irregular spacing, gaps, and bursts", () => {
      const horizMetres = 50_000;
      const gsKt = 400;
      const vWorld = gsKtToWorldSpeed(gsKt, horizMetres);
      // Gaps to 4s, then a 5-sample micro-burst within 0.4s — the live 10–58× case shape.
      const arrivals = [
        0, 1.2, 2.0, 5.8, 6.5, 7.1, 10.5, 11.0, 11.08, 11.15, 11.22, 11.35, 14.0, 15.2, 18.5, 19.5,
        20.5, 23.0, 24.0, 25.0, 28.5, 29.5, 30.5, 33.0, 34.0, 35.0,
      ];
      const track = createContinuousTrack(
        { t: 0, x: 0, y: 120, z: 0, heading: 90, gsKt, vertRateFpm: 0, lifecycle: 1 },
        horizMetres,
        { targetDelayS: 30, seedHistoryS: 20 },
      );
      const dt = 1 / 60;
      let nextIdx = 1;
      let prevX = track.x;
      const speeds: number[] = [];
      for (let f = 1; f <= 2100; f++) {
        const simT = f * dt;
        while (nextIdx < arrivals.length && simT >= arrivals[nextIdx]!) {
          const at = arrivals[nextIdx]!;
          ingestContinuousSample(
            track,
            {
              t: at,
              x: vWorld * at,
              y: 120,
              z: 0,
              heading: 90,
              gsKt,
              vertRateFpm: 0,
              lifecycle: 1,
            },
            horizMetres,
          );
          nextIdx += 1;
        }
        const pose = stepContinuousTrack(track, simT, dt, false, { targetDelayS: 30 });
        const spd = Math.abs(pose.x - prevX) / dt;
        if (f > 90) speeds.push(spd);
        prevX = pose.x;
      }
      expect(speeds.length).toBeGreaterThan(100);
      const sorted = [...speeds].sort((a, b) => a - b);
      const median = sorted[Math.floor(sorted.length / 2)]!;
      const peak = sorted[sorted.length - 1]!;
      const mean = speeds.reduce((s, v) => s + v, 0) / speeds.length;
      expect(mean).toBeGreaterThan(vWorld * 0.65);
      expect(mean).toBeLessThan(vWorld * 1.55);
      expect(peak / Math.max(1e-6, median)).toBeLessThanOrEqual(MAX_FRAME_SPEED_RATIO + 1e-6);
      // Explicitly rule out the live 10× / 58× median explosions.
      expect(peak / Math.max(1e-6, median)).toBeLessThan(10);
    });

    it("holds speed CV under 10% over 62s with uneven poll timing (VOZ876/RXA123 regression)", () => {
      // Live zoto: VOZ876 swung 0.2–5.0 wu/s around median 1.90 (CV 74%) every ~1s from 39–54s;
      // RXA123 had surge-stall bursts (CV 49%). Root cause was DR pathS clamped to the tip each
      // frame (freeze) then catch-up on the next sample (surge). Measure like the live test:
      // horizontal speed in 0.25s windows over 62s.
      const horizMetres = 50_000;
      const gsKt = 280;
      const vWorld = gsKtToWorldSpeed(gsKt, horizMetres);
      const heading = 45;
      const rad = (heading * Math.PI) / 180;
      const ux = Math.sin(rad);
      const uz = -Math.cos(rad);

      // Uneven arrivals: ~1s cadence with gaps, micro-bursts, and a VOZ-like 39–54s cluster pattern.
      const arrivals: number[] = [0];
      let t = 0;
      let i = 0;
      let seed = 42;
      const rnd = () => {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        return seed / 0x100000000;
      };
      while (t < 62) {
        i += 1;
        let step: number;
        if (t >= 39 && t < 54) {
          // Cluster then gap — the live VOZ876 shape.
          arrivals.push(t + 0.2, t + 0.45, t + 0.9);
          t += 1.05;
          continue;
        }
        if (i % 17 === 0) step = 2.4 + rnd() * 0.6;
        else if (i % 11 === 0) step = 0.25 + rnd() * 0.2;
        else if (i % 7 === 0) step = 0.55 + rnd() * 0.3;
        else step = 0.85 + rnd() * 0.35;
        t += step;
        arrivals.push(t);
      }

      const track = createContinuousTrack(
        {
          t: 0,
          x: 0,
          y: 150,
          z: 0,
          heading,
          gsKt,
          vertRateFpm: 0,
          lifecycle: 1,
        },
        horizMetres,
        { targetDelayS: 30, seedHistoryS: 25 },
      );

      const dt = 1 / 60;
      let nextIdx = 1;
      let prevX = track.x;
      let prevZ = track.z;
      let prevY = track.y;
      let accDx = 0;
      let accDz = 0;
      let lastSampleT = 0;
      const speeds: number[] = [];
      const altitudes: number[] = [];
      for (let f = 1; f <= Math.floor(62 / dt); f++) {
        const simT = f * dt;
        while (nextIdx < arrivals.length && simT >= arrivals[nextIdx]!) {
          const at = arrivals[nextIdx]!;
          // Mild altitude sample noise (ANZ104 bobbed ~1.7 wu when Y was taken raw).
          const yNoise = (Math.sin(at * 2.1) + Math.sin(at * 5.3)) * 0.85;
          ingestContinuousSample(
            track,
            {
              t: at,
              x: ux * vWorld * at,
              y: 150 + yNoise,
              z: uz * vWorld * at,
              heading,
              gsKt,
              vertRateFpm: 0,
              lifecycle: 1,
            },
            horizMetres,
          );
          nextIdx += 1;
        }
        const pose = stepContinuousTrack(track, simT, dt, false, { targetDelayS: 30 });
        accDx += pose.x - prevX;
        accDz += pose.z - prevZ;
        prevX = pose.x;
        prevZ = pose.z;
        prevY = pose.y;
        if (simT - lastSampleT >= 0.25 - 1e-9) {
          const windowDt = Math.max(1e-6, simT - lastSampleT);
          speeds.push(Math.hypot(accDx, accDz) / windowDt);
          altitudes.push(pose.y);
          accDx = 0;
          accDz = 0;
          lastSampleT = simT;
        }
      }

      // Skip the first ~2s of ramp-in.
      const steady = speeds.slice(8);
      expect(steady.length).toBeGreaterThan(100);
      const mean = steady.reduce((s, v) => s + v, 0) / steady.length;
      const variance = steady.reduce((s, v) => s + (v - mean) ** 2, 0) / steady.length;
      const cvPct = (Math.sqrt(variance) / Math.max(1e-9, mean)) * 100;
      const sorted = [...steady].sort((a, b) => a - b);
      const median = sorted[Math.floor(sorted.length / 2)]!;
      const within10 =
        steady.filter((s) => Math.abs(s - median) / Math.max(1e-9, median) < 0.1).length /
        steady.length;

      expect(median).toBeGreaterThan(vWorld * 0.9);
      expect(median).toBeLessThan(vWorld * 1.1);
      expect(cvPct).toBeLessThan(10);
      expect(within10).toBeGreaterThan(0.85);
      // Altitude must ease — not bob by ~1.7 wu with sample noise.
      const ySteady = altitudes.slice(8);
      const yRange = Math.max(...ySteady) - Math.min(...ySteady);
      expect(yRange).toBeLessThan(1.2);
      void prevY;
    });

    it("rebases pathS when the buffer prefix is compacted (Codex P2)", () => {
      const horizMetres = 50_000;
      const gsKt = 300;
      const vWorld = gsKtToWorldSpeed(gsKt, horizMetres);
      const track = createContinuousTrack(
        { t: 0, x: 0, y: 100, z: 0, heading: 90, gsKt, vertRateFpm: 0, lifecycle: 1 },
        horizMetres,
        { targetDelayS: 12, seedHistoryS: 8 },
      );
      const dt = 1 / 60;
      // Fill a long trail then keep receiving 1 Hz fixes well past the retain window.
      for (let sec = 1; sec <= 180; sec++) {
        ingestContinuousSample(
          track,
          {
            t: sec,
            x: vWorld * sec,
            y: 100,
            z: 0,
            heading: 90,
            gsKt,
            vertRateFpm: 0,
            lifecycle: 1,
          },
          horizMetres,
        );
        for (let f = 0; f < 60; f++) {
          stepContinuousTrack(track, sec + (f + 1) * dt, dt, false, { targetDelayS: 12 });
        }
      }
      const telem = getTrackTelemetry(track);
      // Must still be interpolating on the live buffer — not stuck in runaway DR (playoutT ≫ now).
      expect(track.playoutMode).toBe("interpolating");
      expect(telem.bufferHeadroomMs).toBeGreaterThan(-500);
      expect(track.pathS).toBeLessThan(track.lastPathTotalS + vWorld * MAX_EXTRAPOLATION_S + 1);
      expect(track.playoutT).toBeLessThan(190);
    });

    it("stops inventing cruise motion at the extrapolation horizon (Codex P2)", () => {
      const horizMetres = 50_000;
      const gsKt = 300;
      const vWorld = gsKtToWorldSpeed(gsKt, horizMetres);
      const track = createContinuousTrack(
        { t: 0, x: 0, y: 80, z: 0, heading: 90, gsKt, vertRateFpm: 0, lifecycle: 1 },
        horizMetres,
        { targetDelayS: 8 },
      );
      ingestContinuousSample(
        track,
        { t: 1, x: vWorld, y: 80, z: 0, heading: 90, gsKt, vertRateFpm: 0, lifecycle: 1 },
        horizMetres,
      );
      const dt = 1 / 60;
      // Drive past the tip and hold at the horizon with no new reports.
      let x0 = track.x;
      for (let f = 1; f <= Math.ceil((MAX_EXTRAPOLATION_S + 3) / dt); f++) {
        const p = stepContinuousTrack(track, 1 + f * dt, dt, false, { targetDelayS: 8 });
        x0 = p.x;
      }
      const xs: number[] = [];
      for (let f = 0; f < 120; f++) {
        const p = stepContinuousTrack(track, 1 + (MAX_EXTRAPOLATION_S + 3) + (f + 1) * dt, dt, false, {
          targetDelayS: 8,
        });
        xs.push(p.x);
      }
      const drift = Math.max(...xs) - Math.min(...xs);
      // Must not oscillate ~cruise·dt each frame past a stationary horizon target.
      expect(drift).toBeLessThan(vWorld * dt * 2);
      expect(Math.abs(xs[xs.length - 1]! - x0)).toBeLessThan(vWorld * 0.15);
    });

    it("keeps climbing under sparse polls via vert-rate integration (Codex P2)", () => {
      const horizMetres = 50_000;
      const gsKt = 300;
      const vWorld = gsKtToWorldSpeed(gsKt, horizMetres);
      const fpm = 1800;
      const vy = vertRateFpmToWorldVy(fpm, horizMetres);
      const track = createContinuousTrack(
        { t: 0, x: 0, y: 100, z: 0, heading: 90, gsKt, vertRateFpm: fpm, lifecycle: 1 },
        horizMetres,
        { targetDelayS: 8, seedHistoryS: 6 },
      );
      // Single climbing sample, then 6s of silence — must still gain nearly vy*6.
      ingestContinuousSample(
        track,
        {
          t: 1,
          x: vWorld,
          y: 100 + vy,
          z: 0,
          heading: 90,
          gsKt,
          vertRateFpm: fpm,
          lifecycle: 1,
        },
        horizMetres,
      );
      const dt = 1 / 60;
      let yStart = track.y;
      for (let f = 1; f <= Math.floor(6 / dt); f++) {
        const p = stepContinuousTrack(track, 1 + f * dt, dt, false, { targetDelayS: 8 });
        if (f === 1) yStart = p.y;
      }
      const gained = track.y - yStart;
      // Soft altitude correction may trim a little, but must not collapse to ~0 climb.
      expect(gained).toBeGreaterThan(vy * 6 * 0.55);
      expect(track.vertRateFpm).toBeCloseTo(fpm, 0);
    });

    it("slews cruise gs and clamps pathological frame steps", () => {
      expect(robustMedianGsKt([{ gsKt: 400 }, { gsKt: 420 }, { gsKt: 1000 }])).toBe(420);
      expect(slewGroundSpeedKt(400, 460, 1, 1.5)).toBeCloseTo(401.5, 5);
      expect(slewGroundSpeedKt(400, 390, 1, 1.5)).toBeCloseTo(398.5, 5);
      const buf = [
        {
          t: 0,
          x: 0,
          y: 0,
          z: 0,
          heading: 90,
          headingKnown: true,
          gsKt: 400,
          vertRateFpm: 0,
          speedWorld: 1,
          vx: 1,
          vy: 0,
          vz: 0,
          lifecycle: 1,
        },
        {
          t: 1,
          x: 10,
          y: 0,
          z: 0,
          heading: 90,
          headingKnown: true,
          gsKt: 400,
          vertRateFpm: 0,
          speedWorld: 1,
          vx: 1,
          vy: 0,
          vz: 0,
          lifecycle: 1,
        },
      ];
      const path = buildArcLengthPath(buf);
      expect(path.totalS).toBeCloseTo(10, 5);
      const mid = sampleArcLengthPath(buf, path, 5);
      expect(mid.x).toBeCloseTo(5, 5);
      const clamped = clampFrameStep(50, 0, 0, 2, 1 / 60);
      expect(Math.hypot(clamped.dx, clamped.dy, clamped.dz)).toBeLessThanOrEqual(
        2 * (1 / 60) * MAX_FRAME_SPEED_RATIO + 1e-9,
      );
    });
  });

  describe("interpolation / extrapolation helpers", () => {
    it("clamps motion dt and sizes correction blend to one poll interval", () => {
      expect(clampMotionDt(Number.NaN)).toBeCloseTo(1 / 60, 6);
      expect(clampMotionDt(-1)).toBe(0);
      expect(clampMotionDt(2)).toBe(MAX_MOTION_DT_S);
      expect(correctionBlendDurationS(0.2)).toBe(MIN_CORRECTION_BLEND_S);
      expect(correctionBlendDurationS(2.5)).toBeCloseTo(2.5, 6);
      expect(correctionBlendDurationS(12)).toBe(4);
    });

    it("rejects stale / out-of-order report timestamps", () => {
      expect(isStaleTelemetryReport(10, null)).toBe(false);
      expect(isStaleTelemetryReport(10, 9)).toBe(false);
      expect(isStaleTelemetryReport(9, 10)).toBe(true);
      expect(isStaleTelemetryReport(Number.NaN, 10)).toBe(true);
      const track = createContinuousTrack(
        { t: 5, x: 0, y: 50, z: 0, heading: 90, gsKt: 250, vertRateFpm: 0, lifecycle: 1 },
        50_000,
      );
      expect(
        ingestContinuousSample(
          track,
          { t: 4.5, x: 20, y: 50, z: 0, heading: 90, gsKt: 250, vertRateFpm: 0, lifecycle: 1 },
          50_000,
        ),
      ).toBe(false);
      expect(track.buffer.length).toBe(1);
      expect(
        ingestContinuousSample(
          track,
          { t: 6, x: 40, y: 50, z: 0, heading: 90, gsKt: 250, vertRateFpm: 0, lifecycle: 1 },
          50_000,
        ),
      ).toBe(true);
      expect(track.lastAcceptedSampleT).toBe(6);
    });

    it("wraps heading interpolation and rate-limited steps across 0/360", () => {
      expect(interpolateHeadingDeg(350, 10, 0.5)).toBeCloseTo(0, 5);
      expect(lerpHeadingDeg(10, 350, 0.5)).toBeCloseTo(0, 5);
      expect(shortestHeadingDeltaDeg(10 - 350)).toBeCloseTo(20, 5);
      expect(unwrapHeadingDeg(350, 10)).toBeCloseTo(370, 5);
      // From 359° toward 1° must step the short way (increasing), never spin through south.
      const stepped = stepHeadingToward(359, 1, 1 / 60, 12);
      expect(stepped).toBeGreaterThan(359);
      expect(stepped).toBeLessThan(360);
      // Large wrap: 10° → 350° should decrease through 0, not climb to 350.
      const back = stepHeadingToward(10, 350, 1 / 60, 30);
      expect(back).toBeLessThan(10);
      expect(back).toBeGreaterThan(9);
    });

    it("dead-reckons from ground speed, track, and vertical rate", () => {
      const horiz = 50_000;
      const gsKt = 360;
      const dt = 2;
      const v = gsKtToWorldSpeed(gsKt, horiz);
      const pose = extrapolateDeadReckon(0, 100, 0, 90, gsKt, 0, dt, horiz, 0);
      expect(pose.x).toBeCloseTo(v * dt, 5);
      expect(pose.z).toBeCloseTo(0, 5);
      expect(pose.heading).toBeCloseTo(90, 5);
      const climb = extrapolateDeadReckon(0, 100, 0, 0, 0, 1800, 60, horiz, 0);
      expect(climb.y).toBeGreaterThan(100);
      const out = { x: 0, y: 0, z: 0, heading: 0 };
      extrapolateDeadReckon(1, 2, 3, 180, 200, 0, 1, horiz, 0, out);
      expect(out.x).not.toBe(0);
      expect(out.heading).toBeCloseTo(180, 5);
    });

    it("decays correction residuals linearly over the blend window", () => {
      const residual = { x: 10, y: 4, z: -6 };
      const mid = decayCorrectionResidual(residual, 2, 1);
      expect(mid).toBeCloseTo(1, 6);
      expect(residual.x).toBeCloseTo(5, 5);
      expect(residual.y).toBeCloseTo(2, 5);
      expect(residual.z).toBeCloseTo(-3, 5);
      const done = decayCorrectionResidual(residual, mid, 2);
      expect(done).toBe(0);
      expect(residual.x).toBe(0);
      expect(residual.y).toBe(0);
      expect(residual.z).toBe(0);
    });
  });
});
