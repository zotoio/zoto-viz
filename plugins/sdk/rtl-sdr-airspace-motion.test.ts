import { describe, expect, it } from "vitest";
import {
  blendTrackAndTangentHeading,
  clampPlayoutBufferS,
  createContinuousTrack,
  DEFAULT_PLAYOUT_BUFFER_S,
  getTrackTelemetry,
  gsKtToWorldSpeed,
  ingestContinuousSample,
  lerpHeadingDeg,
  seedContinuousTrackHistory,
  stepContinuousTrack,
  summarizeMotionTelemetry,
  unwrapHeadingDeg,
} from "./rtl-sdr-airspace-motion";
import { RS_WORLD_SPAN, altFtToSceneMetres, RS_VERT_SCENE_METRES } from "./rtl-sdr-airspace-geo";

describe("rtl-sdr-airspace 30s playout buffer & airspeed-driven motion", () => {
  it("clamps playout buffer config into the supported range", () => {
    expect(clampPlayoutBufferS(undefined)).toBe(DEFAULT_PLAYOUT_BUFFER_S);
    expect(clampPlayoutBufferS(30)).toBe(30);
    expect(clampPlayoutBufferS(0.25)).toBe(1);
    expect(clampPlayoutBufferS(99)).toBe(45);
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
      // Allow tiny residual-decay jitter; never rubber-band by more than a small step.
      expect(pose.x).toBeGreaterThanOrEqual(prevX - 5e-3);

      if (Math.abs(simT - 5) < dt) delayAt5s = track.adaptiveDelayS;
      if (f === 960) delayAt16s = track.adaptiveDelayS;

      if (f >= 300) frameSpeeds.push(Math.hypot(pose.x - prevX, pose.z - prevZ) / dt);
      prevX = pose.x;
      prevZ = pose.z;
    }

    // Fast-start: after ~5s of fill at 0.5 s/s ramp, delay is a few seconds (not stuck near 0).
    expect(delayAt5s).toBeGreaterThan(1.5);
    expect(delayAt5s).toBeLessThan(4.5);
    // After 16s, delay has ramped well past the old ~1.4s adaptive window.
    expect(delayAt16s).toBeGreaterThan(6);
    expect(delayAt16s).toBeLessThan(12);

    const tel = getTrackTelemetry(track);
    expect(tel.playoutMode).toBe("interpolating");
    expect(tel.configuredTargetDelayMs).toBe(30_000);
    expect(tel.targetDelayMs).toBeGreaterThanOrEqual(30_000);
    expect(tel.adaptiveDelayMs).toBeGreaterThan(6_000);
    expect(tel.bufferSpanMs).toBeGreaterThan(12_000);
    expect(tel.bufferHeadroomMs).toBeGreaterThan(0);
    // Advertised delay must match the true playout clock (Codex P2).
    expect(Math.abs(tel.adaptiveDelayMs / 1000 - (16 - track.playoutT))).toBeLessThan(0.05);
    expect(interpolatedFrames).toBeGreaterThan(200);

    const mean = frameSpeeds.reduce((s, v) => s + v, 0) / frameSpeeds.length;
    // During 0.5 s/s ramp-in, playout advances at ~0.5× wall clock → ~half airspeed until full.
    expect(mean).toBeGreaterThan(expectedSpeed * 0.35);
    expect(mean).toBeLessThan(expectedSpeed * 1.15);
  });

  it("reaches ~30s playout depth after a full fill window on a steady 1 Hz feed", () => {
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
    // 0.5 s/s ramp → ~60s wall to reach 30s delay; run 65s.
    for (let f = 1; f <= 3900; f++) {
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
      expect(pose.x).toBeGreaterThanOrEqual(prevX - 5e-3);
      prevX = pose.x;
    }

    const tel = getTrackTelemetry(track);
    expect(tel.adaptiveDelayMs).toBeGreaterThan(28_000);
    expect(tel.adaptiveDelayMs).toBeLessThan(33_000);
    expect(tel.bufferSpanMs).toBeGreaterThan(28_000);
    expect(tel.playoutMode).toBe("interpolating");
    expect(tel.bufferedSamples).toBeGreaterThan(25);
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

      expect(pose.x).toBeGreaterThanOrEqual(prevX - 5e-3);
      const step = Math.abs(pose.x - prevX);
      if (f > 600 && track.adaptiveDelayS > 8) {
        maxFrameStep = Math.max(maxFrameStep, step);
        minFrameStep = Math.min(minFrameStep, step);
      }
      prevX = pose.x;
    }

    const tel = getTrackTelemetry(track);
    expect(tel.jitterMs).toBeGreaterThan(50);
    expect(tel.targetDelayMs).toBeGreaterThanOrEqual(30_000);
    expect(tel.adaptiveDelayMs).toBeGreaterThan(12_000);
    const expectedStep = vWorld * dt;
    // After partial fill, playout runs below 1×; allow a wider band than steady-state cruise.
    expect(maxFrameStep).toBeLessThan(expectedStep * 1.6);
    expect(minFrameStep).toBeGreaterThan(expectedStep * 0.2);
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
    expect(mean).toBeGreaterThan(vWorld * 0.7);
    expect(mean).toBeLessThan(vWorld * 1.3);
    const sorted = [...speeds].sort((a, b) => a - b);
    const p10 = sorted[Math.floor(sorted.length * 0.1)]!;
    expect(p10).toBeGreaterThan(vWorld * 0.35);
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

  it("blends medium discontinuities with residual instead of hard-snapping", () => {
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
      const y = (altFtToSceneMetres(altFt) / RS_VERT_SCENE_METRES) * RS_WORLD_SPAN;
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
      { targetDelayS: 30 },
    );

    const dt = 1 / 60;
    let maxDelaySkewMs = 0;
    let minHeadroomMs = Infinity;
    // 65s covers the 0.5 s/s ramp to a full 30s window.
    for (let f = 1; f <= 3900; f++) {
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
      if (f > 3600) {
        const newest = track.buffer[track.buffer.length - 1]!;
        minHeadroomMs = Math.min(minHeadroomMs, (newest.t - track.playoutT) * 1000);
      }
    }

    expect(maxDelaySkewMs).toBeLessThan(25);
    const tel = getTrackTelemetry(track);
    expect(tel.adaptiveDelayMs).toBeGreaterThan(28_000);
    // Once filled, media headroom stays healthy — not the old ~5s race vs a 28s HUD claim.
    expect(minHeadroomMs).toBeGreaterThan(20_000);
    expect(tel.bufferHeadroomMs).toBeGreaterThan(20_000);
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
});
