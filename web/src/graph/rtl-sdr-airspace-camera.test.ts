import * as THREE from "three";
import { describe, expect, it } from "vitest";
import {
  AirspaceCameraDirector,
  computeFollowPose,
  computeOverviewPose,
  decodeCameraMode,
  DEFAULT_DIRECTOR_CONFIG,
  distanceAwareAircraftScale,
  encodeCameraMode,
  FOLLOW_CHASE_DIST_MAX_MUL,
  FOLLOW_CHASE_DIST_MIN_MUL,
  FOLLOW_CHASE_FILL_HARD_MAX,
  FOLLOW_CHASE_FILL_MAX,
  FOLLOW_CHASE_FILL_MIN,
  FOLLOW_CHASE_TARGET_FILL,
  FOLLOW_LOW_ALT_ELEV_MIN_DEG,
  FOLLOW_ORBIT_EASE_IN_S,
  FOLLOW_ORBIT_ELEV_BASE_DEG,
  FOLLOW_ORBIT_ELEV_DRIFT_DEG,
  FOLLOW_ORBIT_PERIOD_S,
  FOLLOW_SCREEN_Y_MAX,
  FOLLOW_SCREEN_Y_MIN,
  FOLLOW_SHOTS,
  FOLLOW_SILHOUETTE_HEIGHT_FRAC,
  FOLLOW_SWITCH_LENGTH_SETTLE_BY,
  FOLLOW_TERRAIN_CLEARANCE_WU,
  clampFollowEyeToStandOff,
  computeFollowSwitchEyeGoal,
  followCharacteristicSizeWu,
  followChaseDistanceWu,
  followFillBandMaxDistanceWu,
  followNearPlaneWu,
  followOrbitAnglesDeg,
  followOrbitRateDegPerS,
  followSilhouetteExtentWu,
  followSilhouetteHeightFill,
  followTerrainFloorY,
  smootherstep,
  solveFollowFraming,
  stepFollowOrbitAzimuthDeg,
  type CameraDirectorInput,
  type TrackedAircraft,
} from "../../../plugins/sdk/rtl-sdr-airspace-camera";
import { MODEL_JET_LENGTH, MODEL_JET_WINGSPAN } from "../../../plugins/sdk/rtl-sdr-airspace-scale";
import {
  altFtToWorldHeight,
  clampHorizRange,
  llToLocal,
  RS_HORIZ_METRES,
  RS_WORLD_SPAN,
} from "../../../plugins/sdk/rtl-sdr-airspace-geo";
import { trueScaleForAircraft } from "../../../plugins/sdk/rtl-sdr-airspace-scale";

function makeDemoAircraft(t = 0): TrackedAircraft[] {
  const origin = { lat: -33.874, lon: 151.206 };
  const specs = [
    { hash: 101, p0: 0.0, drift: 0.06, alt: 8300, rssi: 0.85 },
    { hash: 202, p0: 1.7, drift: -0.05, alt: 12000, rssi: 0.78 },
    { hash: 303, p0: 3.3, drift: 0.04, alt: 22000, rssi: 0.71 },
    { hash: 404, p0: 4.8, drift: -0.04, alt: 4500, rssi: 0.64 },
  ];
  const visualScale = trueScaleForAircraft("A320");
  return specs.map((s) => {
    const ang = s.p0 + t * 0.05;
    const lat = origin.lat + Math.sin(ang) * 0.35 + s.drift * Math.sin(t * 0.11);
    const lon = origin.lon + Math.cos(ang * 1.07) * 0.42 + s.drift * Math.cos(t * 0.09);
    const dlat = 0.05 * 0.35 * Math.cos(ang) + s.drift * 0.11 * Math.cos(t * 0.11);
    const dlon = -0.05 * 1.07 * 0.42 * Math.sin(ang * 1.07) - s.drift * 0.09 * Math.sin(t * 0.09);
    const heading =
      ((Math.atan2(dlon * Math.cos((origin.lat * Math.PI) / 180), dlat) * 180) / Math.PI + 360) % 360;
    const [rawX, , rawZ] = llToLocal(lat, lon, origin);
    const [xM, zM] = clampHorizRange(rawX, rawZ);
    return {
      hash: s.hash,
      x: (xM / RS_HORIZ_METRES) * RS_WORLD_SPAN,
      y: altFtToWorldHeight(s.alt),
      z: (zM / RS_HORIZ_METRES) * RS_WORLD_SPAN,
      heading,
      pitch: 1.5,
      roll: 6,
      rssi: s.rssi,
      lifecycle: 1,
      visualScale,
    };
  });
}

function stepSeconds(
  dir: AirspaceCameraDirector,
  seconds: number,
  makeInput: (simTime: number, dt: number) => CameraDirectorInput,
  simStart = 0,
  dt = 0.1,
) {
  const steps = Math.round(seconds / dt);
  let last = dir.step(makeInput(simStart, 0));
  const poses = [last];
  for (let i = 1; i <= steps; i++) {
    last = dir.step(makeInput(simStart + i * dt, dt));
    poses.push(last);
  }
  return { last, poses };
}

describe("rtl-sdr-airspace camera director", () => {
  it("encodes and decodes camera modes cleanly", () => {
    expect(decodeCameraMode(encodeCameraMode("auto"))).toBe("auto");
    expect(decodeCameraMode(encodeCameraMode("overview"))).toBe("overview");
    expect(decodeCameraMode(encodeCameraMode("follow"))).toBe("follow");
    expect(decodeCameraMode(NaN)).toBe("auto");
  });

  it("alternates smoothly between overview and aircraft follow in auto mode without snaps", () => {
    const dir = new AirspaceCameraDirector({
      overviewHoldS: 15,
      followHoldS: 11,
      transitionS: 2.5,
    });
    const base = (t: number, dt: number): CameraDirectorInput => ({
      dt,
      mode: 0,
      cameraMode: "auto",
      reducedMotion: false,
      yaw: t * 0.04,
      aspect: 16 / 9,
      aircraft: makeDemoAircraft(t),
      userActive: false,
      userInputSeq: 0,
      userResetSeq: 0,
    });

    // Holds in overview for 15s
    const p0 = stepSeconds(dir, 14.5, base, 0, 0.1);
    expect(p0.last.phase).toBe("overview");
    expect(p0.last.followWeight).toBe(0);

    // Enters smooth transition to follow
    const p1 = stepSeconds(dir, 1.5, base, 14.5, 0.1);
    expect(p1.last.phase).toBe("to-follow");
    expect(p1.last.followedHash).not.toBeNull();
    expect(p1.last.followWeight).toBeGreaterThan(0);
    expect(p1.last.followWeight).toBeLessThan(1);

    // Completes transition into follow hold
    const p2 = stepSeconds(dir, 2.0, base, 16.0, 0.1);
    expect(p2.last.phase).toBe("follow");
    expect(p2.last.followWeight).toBe(1);

    // After follow hold expires, transitions smoothly back to overview
    const p3 = stepSeconds(dir, 11.2, base, 18.0, 0.1);
    expect(p3.last.phase).toBe("to-overview");

    // Completes return to overview
    const p4 = stepSeconds(dir, 3.0, base, 29.2, 0.1);
    expect(p4.last.phase).toBe("overview");
    expect(p4.last.followWeight).toBe(0);

    // Verify smooth step-to-step eye motion across every frame (no jarring teleport snaps)
    const all = [...p0.poses, ...p1.poses, ...p2.poses, ...p3.poses, ...p4.poses];
    for (let i = 1; i < all.length; i++) {
      const prev = all[i - 1]!.position;
      const cur = all[i]!.position;
      const jump = Math.hypot(cur[0] - prev[0], cur[1] - prev[1], cur[2] - prev[2]);
      expect(jump).toBeLessThan(190);
    }
  });

  it("cycles fairly through all active aircraft and varies follow shot angles", () => {
    const dir = new AirspaceCameraDirector({
      overviewHoldS: 2,
      followHoldS: 2,
      transitionS: 0.5,
    });
    const seenAircraft: number[] = [];
    const seenShots: string[] = [];
    let prevPhase = dir.currentPhase;

    for (let step = 0; step < 300; step++) {
      const t = step * 0.1;
      const out = dir.step({
        dt: 0.1,
        mode: 0,
        cameraMode: "auto",
        reducedMotion: false,
        yaw: t * 0.04,
        aspect: 16 / 9,
        aircraft: makeDemoAircraft(t),
        userActive: false,
        userInputSeq: 0,
        userResetSeq: 0,
      });
      if (out.phase === "to-follow" && prevPhase !== "to-follow") {
        if (out.followedHash !== null) seenAircraft.push(out.followedHash);
        seenShots.push(out.shotKind);
      }
      prevPhase = out.phase;
      if (seenAircraft.length >= 5) break;
    }

    expect(seenAircraft.length).toBeGreaterThanOrEqual(5);
    // First 4 shots visit all 4 distinct aircraft
    expect(new Set(seenAircraft.slice(0, 4)).size).toBe(4);
    // 5th shot does not immediately repeat the 4th aircraft
    expect(seenAircraft[4]).not.toBe(seenAircraft[3]);
    // All 4 follow shot angles are cycled through
    expect(new Set(seenShots.slice(0, 4)).size).toBe(FOLLOW_SHOTS.length);
    // 5th shot continues rotating angle rather than sticking on the 4th angle
    expect(seenShots[4]).not.toBe(seenShots[3]);
  });

  it("varies follow shot angles even when only one aircraft is active", () => {
    const dir = new AirspaceCameraDirector({
      overviewHoldS: 1,
      followHoldS: 1,
      transitionS: 0.3,
    });
    const single = [makeDemoAircraft(0)[0]!];
    const shots: string[] = [];
    let prev = dir.currentPhase;

    for (let step = 0; step < 160; step++) {
      const out = dir.step({
        dt: 0.1,
        mode: 0,
        cameraMode: "auto",
        reducedMotion: false,
        yaw: step * 0.004,
        aspect: 16 / 9,
        aircraft: single,
        userActive: false,
        userInputSeq: 0,
        userResetSeq: 0,
      });
      if (out.phase === "to-follow" && prev !== "to-follow") {
        shots.push(out.shotKind);
      }
      prev = out.phase;
      if (shots.length >= 4) break;
    }

    expect(new Set(shots).size).toBe(FOLLOW_SHOTS.length);
  });

  it("yields immediately on manual user interaction, waits through cooldown, and eases back smoothly", () => {
    const dir = new AirspaceCameraDirector({
      overviewHoldS: 2,
      followHoldS: 4,
      transitionS: 0.5,
      userCooldownS: 18,
      userResumeS: 2.0,
    });
    const aircraft = makeDemoAircraft(5);
    const makeIn = (
      dt: number,
      extra?: Partial<CameraDirectorInput>,
    ): CameraDirectorInput => ({
      dt,
      mode: 0,
      cameraMode: "auto",
      reducedMotion: false,
      yaw: 0.2,
      aspect: 16 / 9,
      aircraft,
      userActive: false,
      userInputSeq: 0,
      userResetSeq: 0,
      ...extra,
    });

    // Advance into active follow shot
    for (let i = 0; i < 32; i++) dir.step(makeIn(0.1));
    expect(dir.currentPhase).toBe("follow");

    // User grabs orbit controls and parks at a custom viewpoint
    const userPos: [number, number, number] = [620, 410, 740];
    const userTgt: [number, number, number] = [40, 120, -30];
    const yielded = dir.step(
      makeIn(0.1, {
        userActive: true,
        userInputSeq: 1,
        liveCameraPosition: userPos,
        liveCameraTarget: userTgt,
        liveCameraFov: 46,
      }),
    );
    expect(yielded.userYielded).toBe(true);
    expect(yielded.phase).toBe("user-yield");

    // Release pointer: must remain yielded for the entire 18s cooldown
    for (let i = 0; i < 175; i++) {
      const still = dir.step(
        makeIn(0.1, {
          userActive: false,
          userInputSeq: 1,
          liveCameraPosition: userPos,
          liveCameraTarget: userTgt,
          liveCameraFov: 46,
        }),
      );
      expect(still.userYielded).toBe(true);
      expect(still.phase).toBe("user-yield");
    }

    // After 18s expires, begins smooth ease-back from user's exact parked position (no jump!)
    let firstResume = yielded;
    for (let i = 0; i < 6; i++) {
      firstResume = dir.step(
        makeIn(0.1, {
          userActive: false,
          userInputSeq: 1,
          liveCameraPosition: userPos,
          liveCameraTarget: userTgt,
          liveCameraFov: 46,
        }),
      );
      if (!firstResume.userYielded) break;
    }
    expect(firstResume.userYielded).toBe(false);
    expect(firstResume.phase).toBe("user-resume");
    const initialDist = Math.hypot(
      firstResume.position[0] - userPos[0],
      firstResume.position[1] - userPos[1],
      firstResume.position[2] - userPos[2],
    );
    expect(initialDist).toBeLessThan(8);

    // Finish resume back into overview
    let finalPose = firstResume;
    for (let i = 0; i < 30; i++) {
      finalPose = dir.step(makeIn(0.1, { userInputSeq: 1 }));
    }
    expect(finalPose.phase).toBe("overview");
    expect(finalPose.userYielded).toBe(false);
  });

  it("double-click reset ends user cooldown immediately and eases back", () => {
    const dir = new AirspaceCameraDirector({ userCooldownS: 18, userResumeS: 1.5 });
    const aircraft = makeDemoAircraft(0);
    // Initial frame syncs seq baseline when entering view
    dir.step({
      dt: 0.1,
      mode: 0,
      cameraMode: "auto",
      reducedMotion: false,
      yaw: 0,
      aspect: 16 / 9,
      aircraft,
      userActive: false,
      userInputSeq: 0,
      userResetSeq: 0,
    });
    // Manual user drag/zoom enters user-yield
    dir.step({
      dt: 0.1,
      mode: 0,
      cameraMode: "auto",
      reducedMotion: false,
      yaw: 0,
      aspect: 16 / 9,
      aircraft,
      userActive: false,
      userInputSeq: 1,
      userResetSeq: 0,
      liveCameraPosition: [500, 350, 500],
      liveCameraTarget: [0, 80, 0],
    });
    expect(dir.currentPhase).toBe("user-yield");

    // Real double-click also triggers OrbitControls start/end in the same frame (advancing BOTH seqs)
    const resumed = dir.step({
      dt: 0.1,
      mode: 0,
      cameraMode: "auto",
      reducedMotion: false,
      yaw: 0,
      aspect: 16 / 9,
      aircraft,
      userActive: false,
      userInputSeq: 3,
      userResetSeq: 1,
      liveCameraPosition: [500, 350, 500],
      liveCameraTarget: [0, 80, 0],
    });
    expect(resumed.userYielded).toBe(false);
    expect(resumed.phase).toBe("user-resume");
  });

  it("gracefully eases back to overview if the followed aircraft disappears or mode switches to spectrum", () => {
    const dir = new AirspaceCameraDirector({ overviewHoldS: 1, followHoldS: 10, transitionS: 0.4 });
    const aircraft = makeDemoAircraft(0);

    for (let i = 0; i < 20; i++) {
      dir.step({
        dt: 0.1,
        mode: 0,
        cameraMode: "auto",
        reducedMotion: false,
        yaw: 0,
        aspect: 16 / 9,
        aircraft,
        userActive: false,
        userInputSeq: 0,
        userResetSeq: 0,
      });
    }
    expect(dir.currentPhase).toBe("follow");
    const targetHash = dir.currentFollowedHash!;

    // Remove the followed aircraft
    const remaining = aircraft.filter((a) => a.hash !== targetHash);
    const out = dir.step({
      dt: 0.1,
      mode: 0,
      cameraMode: "auto",
      reducedMotion: false,
      yaw: 0,
      aspect: 16 / 9,
      aircraft: remaining,
      userActive: false,
      userInputSeq: 0,
      userResetSeq: 0,
    });
    expect(out.phase).toBe("to-overview");

    // In spectrum mode (mode = 1), never enters follow even in follow cameraMode
    const specDir = new AirspaceCameraDirector({ overviewHoldS: 1, transitionS: 0.4 });
    for (let i = 0; i < 30; i++) {
      const sOut = specDir.step({
        dt: 0.1,
        mode: 1,
        cameraMode: "follow",
        reducedMotion: false,
        yaw: i * 0.01,
        aspect: 16 / 9,
        aircraft,
        userActive: false,
        userInputSeq: 0,
        userResetSeq: 0,
      });
      expect(sOut.phase).toBe("overview");
    }
  });

  it("honours cameraMode overview/follow and reducedMotion timing scaling", () => {
    const ovDir = new AirspaceCameraDirector({ overviewHoldS: 1, transitionS: 0.3 });
    const aircraft = makeDemoAircraft(0);
    for (let i = 0; i < 40; i++) {
      const out = ovDir.step({
        dt: 0.1,
        mode: 0,
        cameraMode: "overview",
        reducedMotion: false,
        yaw: 0,
        aspect: 16 / 9,
        aircraft,
        userActive: false,
        userInputSeq: 0,
        userResetSeq: 0,
      });
      expect(out.phase).toBe("overview");
    }

    const rmDir = new AirspaceCameraDirector({
      overviewHoldS: 10,
      reducedMotionTimeScale: 1.5,
    });
    // At 12s (> 10s normal hold, < 15s reducedMotion hold) it must still remain in overview
    for (let i = 0; i < 120; i++) {
      rmDir.step({
        dt: 0.1,
        mode: 0,
        cameraMode: "auto",
        reducedMotion: true,
        yaw: 0,
        aspect: 16 / 9,
        aircraft,
        userActive: false,
        userInputSeq: 0,
        userResetSeq: 0,
      });
    }
    expect(rmDir.currentPhase).toBe("overview");
  });

  it("keeps follow camera safely above terrain floor even on low-flank low-altitude aircraft", () => {
    const lowAc: TrackedAircraft = {
      hash: 99,
      x: 120,
      y: 35,
      z: -80,
      heading: 45,
      pitch: -4,
      roll: -12,
      rssi: 0.8,
      lifecycle: 1,
      visualScale: trueScaleForAircraft("A320"),
    };
    const floor = followTerrainFloorY(0, DEFAULT_DIRECTOR_CONFIG.minCamAltY);
    const pose = computeFollowPose(lowAc, "low-flank", 2, false, 16 / 9, floor);
    expect(pose.position[1]).toBeGreaterThanOrEqual(floor);
    const extent = followSilhouetteExtentWu(lowAc.visualScale);
    const dist = Math.hypot(
      pose.position[0] - lowAc.x,
      pose.position[1] - lowAc.y,
      pose.position[2] - lowAc.z,
    );
    expect(dist).toBeLessThan(extent * FOLLOW_CHASE_DIST_MAX_MUL * 1.35);
    expect(dist).toBeGreaterThanOrEqual(extent * FOLLOW_CHASE_DIST_MIN_MUL - 1e-6);
  });

  it("followChaseDistanceWu targets the 0.28–0.40 silhouette height band (hard ≤0.6)", () => {
    const scale = trueScaleForAircraft("A320");
    const extent = followSilhouetteExtentWu(scale);
    expect(extent).toBeCloseTo(scale * Math.max(MODEL_JET_LENGTH, MODEL_JET_WINGSPAN), 6);

    expect(FOLLOW_CHASE_DIST_MIN_MUL).toBeGreaterThanOrEqual(1.1);
    expect(FOLLOW_CHASE_DIST_MIN_MUL).toBeLessThanOrEqual(1.3);
    expect(FOLLOW_CHASE_DIST_MAX_MUL).toBeGreaterThan(FOLLOW_CHASE_DIST_MIN_MUL);
    expect(FOLLOW_CHASE_FILL_MIN).toBeCloseTo(0.28, 5);
    expect(FOLLOW_CHASE_FILL_MAX).toBeCloseTo(0.4, 5);
    expect(FOLLOW_CHASE_TARGET_FILL).toBeGreaterThanOrEqual(FOLLOW_CHASE_FILL_MIN);
    expect(FOLLOW_CHASE_TARGET_FILL).toBeLessThanOrEqual(FOLLOW_CHASE_FILL_MAX);
    expect(FOLLOW_CHASE_FILL_HARD_MAX).toBeLessThanOrEqual(0.6);
    expect(FOLLOW_SILHOUETTE_HEIGHT_FRAC).toBeGreaterThan(0.3);
    expect(FOLLOW_TERRAIN_CLEARANCE_WU).toBeLessThan(2);

    const d = followChaseDistanceWu(extent, 42, 16 / 9);
    expect(d).toBeGreaterThanOrEqual(extent * FOLLOW_CHASE_DIST_MIN_MUL - 1e-9);
    expect(d).toBeLessThanOrEqual(extent * FOLLOW_CHASE_DIST_MAX_MUL + 1e-9);

    const sil = followSilhouetteHeightFill(extent, d, 42);
    expect(sil).toBeGreaterThanOrEqual(FOLLOW_CHASE_FILL_MIN - 1e-6);
    expect(sil).toBeLessThanOrEqual(FOLLOW_CHASE_FILL_MAX + 1e-6);
    expect(sil).toBeLessThanOrEqual(FOLLOW_CHASE_FILL_HARD_MAX);

    const heavyExtent = followSilhouetteExtentWu(trueScaleForAircraft("A388"));
    const dHeavy = followChaseDistanceWu(heavyExtent, 42, 16 / 9);
    expect(dHeavy).toBeGreaterThan(d);

    const tiny = followChaseDistanceWu(0.01);
    expect(tiny).toBeGreaterThanOrEqual(0.01 * FOLLOW_CHASE_DIST_MIN_MUL - 1e-9);
    const huge = followChaseDistanceWu(100, 20, 1);
    expect(huge).toBeLessThanOrEqual(100 * FOLLOW_CHASE_DIST_MAX_MUL + 1e-9);

    // Height-fill stand-off is aspect-independent (vFOV only).
    expect(followChaseDistanceWu(extent, 42, 32 / 9)).toBeCloseTo(followChaseDistanceWu(extent, 42, 16 / 9), 6);
    expect(followChaseDistanceWu(extent, 42, 9 / 16)).toBeCloseTo(followChaseDistanceWu(extent, 42, 16 / 9), 6);
  });

  it("followChaseDistanceWu keeps silhouette height fill in 0.28–0.40 across 16:9, 21:9 and 32:9", () => {
    const extent = followSilhouetteExtentWu(trueScaleForAircraft("A320"));
    const aspects = [16 / 9, 21 / 9, 32 / 9];
    const fov = 42;

    for (const aspect of aspects) {
      const d = followChaseDistanceWu(extent, fov, aspect);
      const sil = followSilhouetteHeightFill(extent, d, fov);
      expect(sil).toBeGreaterThanOrEqual(FOLLOW_CHASE_FILL_MIN - 1e-6);
      expect(sil).toBeLessThanOrEqual(FOLLOW_CHASE_FILL_MAX + 1e-6);
      expect(d / extent).toBeGreaterThanOrEqual(FOLLOW_CHASE_DIST_MIN_MUL - 1e-9);
      expect(d / extent).toBeLessThanOrEqual(FOLLOW_CHASE_DIST_MAX_MUL + 1e-9);
    }
  });

  it("orbits at a slow constant heading-relative rate (one turn every 60–90 s) with elev drift", () => {
    expect(FOLLOW_ORBIT_PERIOD_S).toBeGreaterThanOrEqual(60);
    expect(FOLLOW_ORBIT_PERIOD_S).toBeLessThanOrEqual(90);
    expect(FOLLOW_ORBIT_ELEV_DRIFT_DEG).toBeGreaterThan(0);
    expect(FOLLOW_ORBIT_ELEV_DRIFT_DEG).toBeLessThanOrEqual(8);
    expect(FOLLOW_ORBIT_EASE_IN_S).toBeGreaterThanOrEqual(2.5);
    expect(FOLLOW_ORBIT_EASE_IN_S).toBeLessThanOrEqual(5);

    const cruiseRate = followOrbitRateDegPerS(1, false);
    expect(cruiseRate).toBeGreaterThanOrEqual(360 / 90 - 1e-6);
    expect(cruiseRate).toBeLessThanOrEqual(360 / 60 + 1e-6);

    const a0 = followOrbitAnglesDeg(0, false);
    const az30 = stepFollowOrbitAzimuthDeg(0, 30, 1, false);
    const a30 = followOrbitAnglesDeg(az30, false);
    const azPeriod = stepFollowOrbitAzimuthDeg(0, FOLLOW_ORBIT_PERIOD_S, 1, false);
    expect(a0.azimuthDeg).toBeCloseTo(0, 5);
    expect(a30.azimuthDeg).toBeCloseTo((30 / FOLLOW_ORBIT_PERIOD_S) * 360, 5);
    expect(azPeriod % 360).toBeCloseTo(0, 5);

    expect(a0.elevationDeg).toBeCloseTo(FOLLOW_ORBIT_ELEV_BASE_DEG, 5);
    expect(Math.abs(a30.elevationDeg - FOLLOW_ORBIT_ELEV_BASE_DEG)).toBeLessThanOrEqual(
      FOLLOW_ORBIT_ELEV_DRIFT_DEG + 1e-6,
    );

    // Ease-in: zero rate at switch; integrated step never exceeds cruise * dt.
    expect(followOrbitRateDegPerS(0, false)).toBe(0);
    const dt = 1 / 60;
    let az = 0;
    for (let i = 0; i < Math.ceil(FOLLOW_ORBIT_EASE_IN_S / dt); i++) {
      const ease = smootherstep((i * dt) / FOLLOW_ORBIT_EASE_IN_S);
      const before = az;
      az = stepFollowOrbitAzimuthDeg(az, dt, ease, false);
      expect(az - before).toBeLessThanOrEqual(cruiseRate * dt + 1e-9);
    }
    expect(az).toBeGreaterThan(0);
    expect(az).toBeLessThan(cruiseRate * FOLLOW_ORBIT_EASE_IN_S);
  });

  it("raises elevation near terrain so the eye never drops below the floor", () => {
    const ac: TrackedAircraft = {
      hash: 55,
      x: 0,
      y: 1.2,
      z: 0,
      heading: 0,
      pitch: 0,
      roll: 0,
      rssi: 0.8,
      lifecycle: 1,
      visualScale: trueScaleForAircraft("A320"),
    };
    const floor = followTerrainFloorY(0);
    expect(floor).toBeCloseTo(FOLLOW_TERRAIN_CLEARANCE_WU, 5);

    const framing = solveFollowFraming(ac, "low-flank", 0, 16 / 9, floor, false);
    expect(framing.elevationDeg).toBeGreaterThanOrEqual(FOLLOW_LOW_ALT_ELEV_MIN_DEG - 1e-6);
    expect(framing.heightFill).toBeGreaterThanOrEqual(FOLLOW_CHASE_FILL_MIN - 1e-6);
    expect(framing.heightFill).toBeLessThanOrEqual(FOLLOW_CHASE_FILL_HARD_MAX + 1e-6);

    const pose = computeFollowPose(ac, "low-flank", 0, false, 16 / 9, floor);
    expect(pose.position[1]).toBeGreaterThanOrEqual(floor - 1e-6);
  });

  it("keeps jet wingspan inside the horizontal frame on portrait aspect", () => {
    const ac: TrackedAircraft = {
      hash: 9,
      x: 0,
      y: 90,
      z: 0,
      heading: 90,
      pitch: 0,
      roll: 0,
      rssi: 0.8,
      lifecycle: 1,
      visualScale: trueScaleForAircraft("A320"),
    };
    const size = followCharacteristicSizeWu(ac.visualScale);
    const wingHalf = (size * MODEL_JET_WINGSPAN) / MODEL_JET_LENGTH / 2;
    const aspect = 9 / 16;
    for (const shot of FOLLOW_SHOTS) {
      const pose = computeFollowPose(ac, shot.kind, 0, true, aspect, FOLLOW_TERRAIN_CLEARANCE_WU);
      const cam = new THREE.PerspectiveCamera(pose.fov, aspect, pose.near, 500);
      cam.position.set(...pose.position);
      cam.lookAt(...pose.target);
      cam.updateProjectionMatrix();
      cam.updateMatrixWorld(true);
      // Wing tips along world ±Z for an eastbound jet (heading 90).
      for (const tip of [
        new THREE.Vector3(ac.x, ac.y, ac.z + wingHalf),
        new THREE.Vector3(ac.x, ac.y, ac.z - wingHalf),
      ]) {
        const ndc = tip.clone().project(cam);
        expect(Math.abs(ndc.x), shot.kind).toBeLessThanOrEqual(0.98);
        expect(ndc.z).toBeGreaterThan(0);
        expect(ndc.z).toBeLessThan(1);
      }
    }
  });

  it("computeFollowPose places the chase cam behind & above looking ahead of the nose", () => {
    const ac: TrackedAircraft = {
      hash: 1,
      x: 0,
      y: 80,
      z: 0,
      heading: 90, // East → +X
      pitch: 0,
      roll: 0,
      rssi: 0.8,
      lifecycle: 1,
      visualScale: trueScaleForAircraft("A320"),
    };
    const pose = computeFollowPose(ac, "rear-quarter", 0, false, 16 / 9, 0.4);
    // Behind an eastbound aircraft → camera has smaller x than the aircraft.
    expect(pose.position[0]).toBeLessThan(ac.x);
    // Above
    expect(pose.position[1]).toBeGreaterThan(ac.y);
    // Aim is ahead of the nose (east of aircraft)
    expect(pose.target[0]).toBeGreaterThan(ac.x);
  });

  it("keeps every follow shot close, centred in the 40–60% band, and unclipped", () => {
    const ac: TrackedAircraft = {
      hash: 7,
      x: 0,
      y: 90,
      z: 0,
      heading: 90,
      pitch: 0,
      roll: 0,
      rssi: 0.85,
      lifecycle: 1,
      visualScale: trueScaleForAircraft("A320"),
    };
    const extent = followSilhouetteExtentWu(ac.visualScale);
    const aspects = [16 / 9, 21 / 9, 32 / 9];
    const screenYMinNdc = FOLLOW_SCREEN_Y_MIN * 2 - 1; // 0.4 → -0.2
    const screenYMaxNdc = FOLLOW_SCREEN_Y_MAX * 2 - 1; // 0.6 → 0.2

    for (const aspect of aspects) {
      for (const shot of FOLLOW_SHOTS) {
        const pose = computeFollowPose(ac, shot.kind, 0, true, aspect, FOLLOW_TERRAIN_CLEARANCE_WU);
        const dist = Math.hypot(
          pose.position[0] - ac.x,
          pose.position[1] - ac.y,
          pose.position[2] - ac.z,
        );
        expect(dist).toBeLessThanOrEqual(extent * FOLLOW_CHASE_DIST_MAX_MUL * 1.2 + 1e-6);
        expect(dist).toBeGreaterThanOrEqual(extent * FOLLOW_CHASE_DIST_MIN_MUL - 1e-6);
        expect(pose.near).toBeLessThan(dist * 0.5);

        const sil = followSilhouetteHeightFill(extent, dist, pose.fov);
        expect(sil).toBeGreaterThanOrEqual(FOLLOW_CHASE_FILL_MIN - 1e-6);
        expect(sil).toBeLessThanOrEqual(FOLLOW_CHASE_FILL_MAX + 1e-6);

        const cam = new THREE.PerspectiveCamera(pose.fov, aspect, pose.near, 500);
        cam.position.set(...pose.position);
        cam.lookAt(...pose.target);
        cam.updateProjectionMatrix();
        cam.updateMatrixWorld(true);

        const ndc = new THREE.Vector3(ac.x, ac.y, ac.z).project(cam);
        expect(ndc.y).toBeGreaterThanOrEqual(screenYMinNdc - 0.05);
        expect(ndc.y).toBeLessThanOrEqual(screenYMaxNdc + 0.05);
        expect(Math.abs(ndc.x)).toBeLessThan(0.55);
        expect(ndc.z).toBeGreaterThan(0);
        expect(ndc.z).toBeLessThan(1);

        const vertHalf = extent * FOLLOW_SILHOUETTE_HEIGHT_FRAC * 0.5;
        const vHalf = Math.tan(((pose.fov * Math.PI) / 180) * 0.5);
        const halfNdcY = vertHalf / (dist * vHalf);
        expect(ndc.y - halfNdcY).toBeGreaterThan(-0.95);
        expect(ndc.y + halfNdcY).toBeLessThan(0.95);
      }
    }

    const nose = FOLLOW_SHOTS.find((s) => s.kind === "nose-three-quarter")!;
    expect(nose.back).toBeGreaterThan(0.7);
    expect(Math.abs(nose.side)).toBeLessThan(nose.back);
  });

  it("frames low, mid and high aircraft with 0.28–0.40 height fill, centred, unclipped", () => {
    const extent = followSilhouetteExtentWu(trueScaleForAircraft("A320"));
    const groundY = 0;
    const floor = followTerrainFloorY(groundY);
    expect(floor).toBeCloseTo(FOLLOW_TERRAIN_CLEARANCE_WU, 5);

    const bands: { label: string; y: number }[] = [
      { label: "low", y: altFtToWorldHeight(1200) }, // near-airport
      { label: "mid", y: altFtToWorldHeight(12000) },
      { label: "high", y: altFtToWorldHeight(36000) },
    ];
    const aspect = 32 / 9;
    const screenYMinNdc = FOLLOW_SCREEN_Y_MIN * 2 - 1;
    const screenYMaxNdc = FOLLOW_SCREEN_Y_MAX * 2 - 1;

    for (const band of bands) {
      const ac: TrackedAircraft = {
        hash: band.label.length,
        x: 40,
        y: band.y,
        z: -30,
        heading: 90,
        pitch: band.label === "low" ? -3 : 1,
        roll: 0,
        rssi: 0.8,
        lifecycle: 1,
        visualScale: trueScaleForAircraft("A320"),
      };
      for (const shot of FOLLOW_SHOTS) {
        const pose = computeFollowPose(ac, shot.kind, 0, true, aspect, floor);
        const dist = Math.hypot(
          pose.position[0] - ac.x,
          pose.position[1] - ac.y,
          pose.position[2] - ac.z,
        );
        expect(dist / extent, `${band.label} ${shot.kind} distMul`).toBeLessThanOrEqual(
          FOLLOW_CHASE_DIST_MAX_MUL * 1.2,
        );
        expect(dist / extent, `${band.label} ${shot.kind} minMul`).toBeGreaterThanOrEqual(
          FOLLOW_CHASE_DIST_MIN_MUL - 1e-6,
        );
        expect(pose.position[1]).toBeGreaterThanOrEqual(floor - 1e-6);

        const sil = followSilhouetteHeightFill(extent, dist, pose.fov);
        expect(sil, `${band.label} ${shot.kind} silFill`).toBeGreaterThanOrEqual(FOLLOW_CHASE_FILL_MIN - 1e-6);
        expect(sil, `${band.label} ${shot.kind} silFill`).toBeLessThanOrEqual(FOLLOW_CHASE_FILL_MAX + 1e-6);

        const cam = new THREE.PerspectiveCamera(pose.fov, aspect, pose.near, 500);
        cam.position.set(...pose.position);
        cam.lookAt(...pose.target);
        cam.updateProjectionMatrix();
        cam.updateMatrixWorld(true);
        const ndc = new THREE.Vector3(ac.x, ac.y, ac.z).project(cam);
        expect(ndc.y, `${band.label} ${shot.kind} screenY`).toBeGreaterThanOrEqual(screenYMinNdc - 0.06);
        expect(ndc.y, `${band.label} ${shot.kind} screenY`).toBeLessThanOrEqual(screenYMaxNdc + 0.06);
        const vertHalf = extent * FOLLOW_SILHOUETTE_HEIGHT_FRAC * 0.5;
        const vHalf = Math.tan(((pose.fov * Math.PI) / 180) * 0.5);
        const halfNdcY = vertHalf / (dist * vHalf);
        expect(ndc.y - halfNdcY).toBeGreaterThan(-0.95);
        expect(ndc.y + halfNdcY).toBeLessThan(0.95);
      }
    }
  });

  it("clamps follow stand-off through transitions and never under-shoots MIN_MUL", () => {
    const extent = followSilhouetteExtentWu(trueScaleForAircraft("A320"));
    const floor = followTerrainFloorY(0);
    // Eye inside the aircraft — must push out to MIN_MUL.
    const tooClose = clampFollowEyeToStandOff([10, 50, 0], { x: 10, y: 50, z: 0, visualScale: trueScaleForAircraft("A320") }, floor);
    const dClose = Math.hypot(tooClose[0] - 10, tooClose[1] - 50, tooClose[2] - 0);
    expect(dClose).toBeGreaterThanOrEqual(extent * FOLLOW_CHASE_DIST_MIN_MUL - 1e-6);

    const mid: TrackedAircraft = {
      hash: 11,
      x: 0,
      y: altFtToWorldHeight(14000),
      z: 0,
      heading: 0,
      pitch: 0,
      roll: 0,
      rssi: 0.8,
      lifecycle: 1,
      visualScale: trueScaleForAircraft("A320"),
    };
    const far: TrackedAircraft = {
      ...mid,
      hash: 22,
      x: 200,
      y: altFtToWorldHeight(9000),
      z: -120,
    };

    const dir = new AirspaceCameraDirector({
      overviewHoldS: 0.15,
      followHoldS: 1.2,
      transitionS: 0.5,
    });
    const aspect = 32 / 9;
    const ground = () => 0;
    let last = dir.step({
      dt: 0,
      mode: 0,
      cameraMode: "follow",
      reducedMotion: true,
      yaw: 0,
      aspect,
      aircraft: [mid],
      userActive: false,
      userInputSeq: 0,
      userResetSeq: 0,
      focusHash: mid.hash,
      groundSurfaceY: ground,
    });

    const assertStandOff = (ac: TrackedAircraft, pose: typeof last, label: string) => {
      const dist = Math.hypot(pose.position[0] - ac.x, pose.position[1] - ac.y, pose.position[2] - ac.z);
      expect(dist / extent, label).toBeGreaterThanOrEqual(FOLLOW_CHASE_DIST_MIN_MUL - 1e-5);
      expect(pose.position[1]).toBeGreaterThanOrEqual(FOLLOW_TERRAIN_CLEARANCE_WU - 1e-5);
    };

    for (let i = 0; i < 50; i++) {
      last = dir.step({
        dt: 0.05,
        mode: 0,
        cameraMode: "follow",
        reducedMotion: true,
        yaw: 0,
        aspect,
        aircraft: [mid],
        userActive: false,
        userInputSeq: 0,
        userResetSeq: 0,
        focusHash: mid.hash,
        groundSurfaceY: ground,
      });
      if (last.followedHash === mid.hash) assertStandOff(mid, last, `to-mid@${i}`);
    }

    // Switch target mid-follow — stand-off must hold through the new transition.
    for (let i = 0; i < 40; i++) {
      last = dir.step({
        dt: 0.05,
        mode: 0,
        cameraMode: "follow",
        reducedMotion: true,
        yaw: 0,
        aspect,
        aircraft: [mid, far],
        userActive: false,
        userInputSeq: 0,
        userResetSeq: 0,
        focusHash: far.hash,
        groundSurfaceY: ground,
      });
      const ac = last.followedHash === far.hash ? far : mid;
      if (last.followedHash !== null) assertStandOff(ac, last, `switch@${i}`);
    }
  });

  it("director propagates size-aware near so ultrawide follow does not clip the aircraft", () => {
    const aircraft = makeDemoAircraft(0);
    const target = aircraft[0]!;
    const extent = followSilhouetteExtentWu(target.visualScale);
    const expectedNear = followNearPlaneWu(extent);
    expect(expectedNear).toBeLessThan(0.5);

    const dir = new AirspaceCameraDirector({
      overviewHoldS: 0.2,
      followHoldS: 30,
      transitionS: 0.4,
    });
    const aspect = 32 / 9;
    let last = dir.step({
      dt: 0,
      mode: 0,
      cameraMode: "follow",
      reducedMotion: false,
      yaw: 0,
      aspect,
      aircraft,
      userActive: false,
      userInputSeq: 0,
      userResetSeq: 0,
      focusHash: target.hash,
    });
    const stepFollow = (dt: number) =>
      dir.step({
        dt,
        mode: 0,
        cameraMode: "follow",
        reducedMotion: false,
        yaw: 0,
        aspect,
        aircraft,
        userActive: false,
        userInputSeq: 0,
        userResetSeq: 0,
        focusHash: target.hash,
      });

    for (let i = 0; i < 40; i++) {
      last = stepFollow(0.1);
      if (last.phase === "follow" && last.followWeight >= 0.999) break;
    }
    expect(last.phase).toBe("follow");
    expect(last.followWeight).toBe(1);
    expect(last.followedHash).toBe(target.hash);

    // Let follow springs settle onto the silhouette chase pose (overview → close).
    for (let i = 0; i < 200; i++) last = stepFollow(0.1);

    const depth = Math.hypot(
      last.position[0] - target.x,
      last.position[1] - target.y,
      last.position[2] - target.z,
    );
    const ideal = followChaseDistanceWu(extent, last.fov, aspect);
    expect(depth).toBeLessThan(extent * FOLLOW_CHASE_DIST_MAX_MUL);
    expect(depth).toBeCloseTo(ideal, 0);
    // Production path used to emit near≈1.2, which sits beyond this depth on 32:9.
    expect(last.near).toBeLessThan(depth * 0.5);
    expect(last.near).toBeLessThanOrEqual(expectedNear + 1e-6);
    expect(last.near).toBeGreaterThanOrEqual(0.04);
    // Must not keep the old followWeight lerp floor of 1.2 wu.
    expect(last.near).toBeLessThan(0.5);
  });

  it("frames all 4 Sydney demo aircraft cleanly inside the overview frustum across aspect ratios", () => {
    const aspects = [4 / 3, 16 / 9, 32 / 9];
    const times = [0, 12, 27, 45, 68];
    const yaws = [0, 0.9, 2.1, 3.8, 5.2];

    for (const aspect of aspects) {
      const cam = new THREE.PerspectiveCamera(46, aspect, 2, 12000);
      for (const t of times) {
        const aircraft = makeDemoAircraft(t);
        for (const yaw of yaws) {
          const pose = computeOverviewPose(yaw, aspect, aircraft, 0);
          cam.fov = pose.fov;
          cam.aspect = aspect;
          cam.near = pose.near;
          cam.position.set(...pose.position);
          cam.lookAt(...pose.target);
          cam.updateProjectionMatrix();
          cam.updateMatrixWorld(true);

          for (const ac of aircraft) {
            const ndc = new THREE.Vector3(ac.x, ac.y, ac.z).project(cam);
            expect(Math.abs(ndc.x)).toBeLessThanOrEqual(0.88);
            expect(ndc.y).toBeGreaterThanOrEqual(-0.92);
            expect(ndc.y).toBeLessThanOrEqual(0.82);
            expect(ndc.z).toBeLessThan(1);
          }
        }
      }
    }
  });

  it("scales aircraft smoothly with camera distance (true scale up close, min pixels far away)", () => {
    const nearJet = distanceAwareAircraftScale(2, 0.8, 0, { aircraftType: "A320" });
    const midJet = distanceAwareAircraftScale(200, 0.8, 0, { aircraftType: "A320" });
    const farJet = distanceAwareAircraftScale(1800, 0.8, 0, { aircraftType: "A320" });
    expect(nearJet).toBeLessThanOrEqual(midJet + 1e-9);
    expect(midJet).toBeLessThanOrEqual(farJet + 1e-9);
    // Near: true physical scale (≪ old arbitrary 11–22).
    expect(nearJet).toBeGreaterThan(0.05);
    expect(nearJet).toBeLessThan(0.25);
    // Far: boosted but clamped (never balloons).
    expect(farJet).toBeGreaterThan(nearJet);
    expect(farJet).toBeLessThan(nearJet * 12.5);
    expect(smootherstep(0)).toBe(0);
    expect(smootherstep(0.5)).toBe(0.5);
    expect(smootherstep(1)).toBe(1);
  });

  it("keeps follow-cam eye velocity continuous across to-follow → follow (no spring-zero hitch)", () => {
    const dir = new AirspaceCameraDirector({
      overviewHoldS: 1,
      followHoldS: 8,
      transitionS: 2.0,
    });
    const dt = 1 / 60;
    const frames: Array<{ phase: string; pos: [number, number, number] }> = [];
    for (let i = 0; i < 420; i++) {
      const t = i * dt;
      const out = dir.step({
        dt,
        mode: 0,
        cameraMode: "follow",
        reducedMotion: false,
        yaw: t * 0.03,
        aspect: 16 / 9,
        aircraft: makeDemoAircraft(t),
        userActive: false,
        userInputSeq: 0,
        userResetSeq: 0,
      });
      frames.push({ phase: out.phase, pos: out.position });
    }

    // Find the first to-follow → follow handoff and compare eye speeds either side.
    let handoff = -1;
    for (let i = 1; i < frames.length; i++) {
      if (frames[i - 1]!.phase === "to-follow" && frames[i]!.phase === "follow") {
        handoff = i;
        break;
      }
    }
    expect(handoff).toBeGreaterThan(2);
    const speedAt = (i: number): number => {
      const a = frames[i - 1]!.pos;
      const b = frames[i]!.pos;
      return Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]) / dt;
    };
    const before = speedAt(handoff - 1);
    const after = speedAt(handoff);
    const after2 = speedAt(Math.min(frames.length - 1, handoff + 1));
    // Soft springs preserve momentum: post-handoff speed stays within ~2.5× of pre-handoff
    // (hard-assign + zeroed velocities historically collapsed then spiked).
    expect(after).toBeGreaterThan(before * 0.25);
    expect(after).toBeLessThan(before * 2.5 + 40);
    expect(after2).toBeLessThan(before * 2.8 + 60);
  });

  it("keeps look axis on a translating aircraft while the orbit runs (no world-spring drift)", () => {
    const scale = trueScaleForAircraft("A320");
    const speedWuPerS = 4; // ~250 m/s eastbound
    const acAt = (t: number): TrackedAircraft => ({
      hash: 42,
      x: t * speedWuPerS,
      y: 80,
      z: 0,
      heading: 90,
      pitch: 0,
      roll: 0,
      rssi: 0.9,
      lifecycle: 1,
      visualScale: scale,
    });

    const dir = new AirspaceCameraDirector({
      overviewHoldS: 0.2,
      followHoldS: 90,
      transitionS: 0.5,
    });
    const dt = 1 / 30;
    let last = dir.step({
      dt: 0,
      mode: 0,
      cameraMode: "follow",
      reducedMotion: false,
      yaw: 0,
      aspect: 16 / 9,
      aircraft: [acAt(0)],
      userActive: false,
      userInputSeq: 0,
      userResetSeq: 0,
      focusHash: 42,
    });

    const offAxisDeg = (pose: typeof last, ac: TrackedAircraft): number => {
      const lx = pose.target[0] - pose.position[0];
      const ly = pose.target[1] - pose.position[1];
      const lz = pose.target[2] - pose.position[2];
      const lLen = Math.hypot(lx, ly, lz);
      const tx = ac.x - pose.position[0];
      const ty = ac.y - pose.position[1];
      const tz = ac.z - pose.position[2];
      const tLen = Math.hypot(tx, ty, tz);
      if (lLen < 1e-6 || tLen < 1e-6) return 180;
      const cos = Math.max(-1, Math.min(1, (lx * tx + ly * ty + lz * tz) / (lLen * tLen)));
      return (Math.acos(cos) * 180) / Math.PI;
    };

    let t = 0;
    let at20 = 180;
    let at40 = 180;
    for (let i = 0; i < 40 / dt; i++) {
      t += dt;
      const ac = acAt(t);
      last = dir.step({
        dt,
        mode: 0,
        cameraMode: "follow",
        reducedMotion: false,
        yaw: 0,
        aspect: 16 / 9,
        aircraft: [ac],
        userActive: false,
        userInputSeq: 0,
        userResetSeq: 0,
        focusHash: 42,
      });
      if (Math.abs(t - 20) < dt * 0.6) at20 = offAxisDeg(last, ac);
      if (Math.abs(t - 40) < dt * 0.6) at40 = offAxisDeg(last, ac);
    }

    // Without subject-motion carry, orbit + independent springs drifted 40°+ / 140°+.
    expect(at20).toBeLessThan(12);
    expect(at40).toBeLessThan(12);
  });

  it("shallow-arc target switch caps pull-back so the new plane stays in the fill band", () => {
    const scale = trueScaleForAircraft("A320");
    const extent = followSilhouetteExtentWu(scale);
    const fov = 42;
    const bandMax = followFillBandMaxDistanceWu(extent, fov);
    const ideal = followChaseDistanceWu(extent, fov, 16 / 9);
    expect(bandMax).toBeGreaterThan(ideal);
    expect(FOLLOW_SWITCH_LENGTH_SETTLE_BY).toBeLessThanOrEqual(0.5);

    // Far start offset → settled chase: length must shrink early (no mid-path balloon).
    const target = { x: 80, y: 40, z: -20 };
    const endEye: [number, number, number] = [80 + ideal, 40 + ideal * 0.2, -20];
    const startOff: [number, number, number] = [280, 120, -90];
    const startDist = Math.hypot(...startOff);
    expect(startDist).toBeGreaterThan(180);
    const mid = computeFollowSwitchEyeGoal(target, endEye, startOff, 0.5);
    const midDist = Math.hypot(mid[0] - target.x, mid[1] - target.y, mid[2] - target.z);
    expect(midDist).toBeLessThan(startDist);
    expect(midDist).toBeLessThanOrEqual(bandMax * 1.05);

    const near = { hash: 11, x: 0, y: altFtToWorldHeight(12000), z: 0, heading: 90, pitch: 0, roll: 0, rssi: 0.9, lifecycle: 1, visualScale: scale };
    const far = {
      hash: 22,
      x: 220,
      y: altFtToWorldHeight(18000),
      z: -160,
      heading: 200,
      pitch: 0,
      roll: 0,
      rssi: 0.85,
      lifecycle: 1,
      visualScale: scale,
    };

    const transitionS = 3.5;
    const dir = new AirspaceCameraDirector({
      overviewHoldS: 0.1,
      followHoldS: 1.0,
      transitionS,
    });
    const step = (ac: TrackedAircraft[], focus: number, dt: number) =>
      dir.step({
        dt,
        mode: 0,
        cameraMode: "follow",
        reducedMotion: false,
        yaw: 0,
        aspect: 16 / 9,
        aircraft: ac,
        userActive: false,
        userInputSeq: 0,
        userResetSeq: 0,
        focusHash: focus,
        groundSurfaceY: () => 0,
      });

    let last = step([near], near.hash, 0);
    for (let i = 0; i < 80; i++) last = step([near], near.hash, 0.05);
    expect(last.phase).toBe("follow");
    expect(last.followedHash).toBe(near.hash);

    const dists: number[] = [];
    const offAxis: number[] = [];
    let switched = false;
    const lookOffAxisDeg = (pose: typeof last, ac: TrackedAircraft): number => {
      const lx = pose.target[0] - pose.position[0];
      const ly = pose.target[1] - pose.position[1];
      const lz = pose.target[2] - pose.position[2];
      const lLen = Math.hypot(lx, ly, lz);
      const tx = ac.x - pose.position[0];
      const ty = ac.y - pose.position[1];
      const tz = ac.z - pose.position[2];
      const tLen = Math.hypot(tx, ty, tz);
      if (lLen < 1e-6 || tLen < 1e-6) return 180;
      const cos = Math.max(-1, Math.min(1, (lx * tx + ly * ty + lz * tz) / (lLen * tLen)));
      return (Math.acos(cos) * 180) / Math.PI;
    };
    const cam = new THREE.PerspectiveCamera(42, 16 / 9, 0.05, 32000);
    for (let i = 0; i < 120; i++) {
      last = step([near, far], far.hash, 0.05);
      if (last.followedHash === far.hash && last.phase === "to-follow") {
        switched = true;
        const d = Math.hypot(
          last.position[0] - far.x,
          last.position[1] - far.y,
          last.position[2] - far.z,
        );
        dists.push(d);
        offAxis.push(lookOffAxisDeg(last, far));
        cam.fov = last.fov;
        cam.near = Math.max(0.04, last.near);
        cam.position.set(...last.position);
        cam.lookAt(...last.target);
        cam.updateProjectionMatrix();
        cam.updateMatrixWorld(true);
        const ndc = new THREE.Vector3(far.x, far.y, far.z).project(cam);
        // New subject must stay in front of the camera and inside the frustum.
        expect(ndc.z, `ndc.z@${i}`).toBeLessThan(1);
        expect(Math.abs(ndc.x), `ndc.x@${i}`).toBeLessThan(1.15);
        expect(Math.abs(ndc.y), `ndc.y@${i}`).toBeLessThan(1.15);
      }
      if (switched && last.phase === "follow" && last.followedHash === far.hash) break;
    }
    expect(switched, "should enter to-follow on far target").toBe(true);
    expect(dists.length).toBeGreaterThan(10);

    const switchStartDist = dists[0]!;
    expect(switchStartDist).toBeGreaterThan(100);
    const maxDist = Math.max(...dists);
    // Pre-fix Cartesian springs ballooned past the start stand-off (180–380 wu).
    // Shallow arc must never zoom out beyond the switch-start distance.
    expect(maxDist).toBeLessThanOrEqual(switchStartDist * 1.05);

    const settleIdx = Math.floor(dists.length * FOLLOW_SWITCH_LENGTH_SETTLE_BY);
    const afterSettle = dists.slice(settleIdx);
    expect(afterSettle.length).toBeGreaterThan(3);
    const maxAfterSettle = Math.max(...afterSettle);
    expect(maxAfterSettle).toBeLessThanOrEqual(bandMax * 1.12);
    for (const d of afterSettle) {
      const fill = followSilhouetteHeightFill(extent, d, last.fov || fov);
      expect(fill).toBeGreaterThanOrEqual(FOLLOW_CHASE_FILL_MIN - 0.04);
      expect(fill).toBeLessThanOrEqual(FOLLOW_CHASE_FILL_HARD_MAX + 0.05);
      expect(d / extent).toBeGreaterThanOrEqual(FOLLOW_CHASE_DIST_MIN_MUL - 0.05);
    }
    // Aim must stay coupled to the new subject (Codex: was ~170° looking at the old plane).
    for (const ang of offAxis) {
      expect(ang).toBeLessThan(25);
    }
    expect(Math.max(...offAxis)).toBeLessThan(20);
  });
});
