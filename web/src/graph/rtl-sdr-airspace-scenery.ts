import * as THREE from "three";
import {
  AirspaceCameraDirector,
  aircraftBasisFromHeading,
  computeOverviewPose,
  decodeCameraMode,
  distanceAwareAircraftScale,
  RS_META_CAMERA_MODE,
  type TrackedAircraft,
} from "../../../plugins/sdk/rtl-sdr-airspace-camera";
import {
  contrailAlpha,
  contrailHalfWidthWu,
  contrailVisible,
} from "../../../plugins/sdk/rtl-sdr-airspace-exhaust";
import {
  altFtToWorldHeight,
  earthCurvatureNormal,
  gearClearanceWu,
  horizRangeOpacity,
  localToLatLon,
  RS_HORIZ_METRES,
  RS_WORLD_SPAN,
} from "../../../plugins/sdk/rtl-sdr-airspace-geo";
import {
  getLiverySpec,
  liveryIdFromSlot,
  trackHash01,
  trackKeyFromHash01,
  vertRateFromNorm,
} from "../../../plugins/sdk/rtl-sdr-airspace-livery";
import {
  clampMotionDt,
  createContinuousTrack,
  dampEase,
  ingestContinuousSample,
  stepContinuousTrack,
  summarizeMotionTelemetry,
  type ContinuousTrackState,
  type MotionTelemetrySummary,
} from "../../../plugins/sdk/rtl-sdr-airspace-motion";
import {
  AIRSPACE_DEFAULT_LOCATION,
  isAirspaceLocationId,
  resolveAirspaceLocation,
  type ResolvedAirspaceLocation,
} from "../../../plugins/sdk/rtl-sdr-airspace-location";
import { parseWeatherMeta } from "../../../plugins/sdk/rtl-sdr-airspace-weather-meta";
import { instruments, RS_META_INSTRUMENT } from "../../../plugins/sdk/rtl-sdr-spectrum";
import type { VizRtlSdrAircraft, VizRtlSdrFeed } from "../../../plugins/sdk/viz-contract";
import { apiFetch } from "../core/http";
import type { SceneryCameraContext, SceneryCameraPoseResult } from "./host-mesh-lane";
import {
  createAircraftPool,
  syncAircraftVisual,
  updateAircraftLighting,
} from "./rtl-sdr-airspace-aircraft";
import { createEarthGroundScenery, createRangeOverlays } from "./rtl-sdr-airspace-earth-ground";
import {
  clearAirspaceLocationIntentIfNear,
  peekAirspaceLocationIntent,
} from "./rtl-sdr-airspace-location-intent";
import { createAirspaceOverlay, formatRouteLine, type AircraftLabelInput } from "./rtl-sdr-airspace-overlay";
import { createWeatherSkyScenery } from "./rtl-sdr-airspace-weather-sky";
import { createSpectrumStage } from "./rtl-sdr-spectrum";

/** Idle / default Sydney seed used by the pack and collector before a real origin lands. */
export const AIRSPACE_IDLE_RECEIVER = {
  lat: AIRSPACE_DEFAULT_LOCATION.lat,
  lon: AIRSPACE_DEFAULT_LOCATION.lon,
} as const;

const AIRSPACE_PLUGIN_STORE = "rtl-sdr-airspace";
const LOCATION_STORE_KEYS = [
  "location",
  "locationLat",
  "locationLon",
  "locationName",
  "locationAirport",
  "locationCity",
  "locationCountry",
] as const;

function sceneryNetworkEnabled(): boolean {
  if (typeof process !== "undefined" && process.env.VITEST === "true") return false;
  const env =
    typeof import.meta !== "undefined"
      ? (import.meta as ImportMeta & { env?: { VITEST?: boolean; MODE?: string } }).env
      : undefined;
  if (env?.VITEST || env?.MODE === "test") return false;
  return typeof fetch === "function";
}

function coordsNear(
  aLat: number,
  aLon: number,
  bLat: number,
  bLon: number,
  eps = 0.05,
): boolean {
  return Math.hypot(aLat - bLat, aLon - bLon) < eps;
}

/** Read a persisted Settings location synchronously (no network) for boot HUD/terrain. */
export function readPersistedAirspaceLocation(): ResolvedAirspaceLocation | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const rawLoc = localStorage.getItem(`zoto-viz.plugin.${AIRSPACE_PLUGIN_STORE}.location`);
    if (rawLoc === null) return null;
    const cfg: Record<string, string> = {};
    for (const key of LOCATION_STORE_KEYS) {
      const v = localStorage.getItem(`zoto-viz.plugin.${AIRSPACE_PLUGIN_STORE}.${key}`);
      if (v !== null) cfg[key] = v;
    }
    if (!isAirspaceLocationId(cfg.location)) cfg.location = "local";
    return resolveAirspaceLocation(cfg);
  } catch {
    return null;
  }
}

/**
 * Prefer a boot `/location` pin while packed meta still shows the idle Sydney seed.
 * Once meta moves to a real different city (Settings / feed switch), abandon the pin
 * so terrain and HUD coords follow on the first change — not after a second reload.
 */
export function resolveSceneryReceiver(
  metaLat: number,
  metaLon: number,
  pinned: { lat: number; lon: number } | null,
): { lat: number; lon: number; pinned: { lat: number; lon: number } | null } {
  if (!pinned) return { lat: metaLat, lon: metaLon, pinned: null };
  if (coordsNear(metaLat, metaLon, pinned.lat, pinned.lon)) {
    return { lat: metaLat, lon: metaLon, pinned: null };
  }
  const metaIsIdleSydney = coordsNear(metaLat, metaLon, AIRSPACE_IDLE_RECEIVER.lat, AIRSPACE_IDLE_RECEIVER.lon);
  const pinIsIdleSydney = coordsNear(pinned.lat, pinned.lon, AIRSPACE_IDLE_RECEIVER.lat, AIRSPACE_IDLE_RECEIVER.lon);
  // Boot race: hold the GET/Settings pin while meta still paints the Sydney idle seed.
  if (metaIsIdleSydney && !pinIsIdleSydney) {
    return { lat: pinned.lat, lon: pinned.lon, pinned };
  }
  // Meta has a concrete non-pin origin (new Settings city / live feed) — follow it.
  return { lat: metaLat, lon: metaLon, pinned: null };
}

/** Matches plugins/src/rtl-sdr-airspace/frontend/airspace.ts slot layout. */
const SLOT_META = 0;
const AIR_SLOT0 = 1;
const AIR_SLOTS = 4;
const AIR_PER_SLOT = 4;
const AIR_FLOATS = 16;
const SPEC_SLOT = 5;
const MAX_AIR = AIR_SLOTS * AIR_PER_SLOT;
const WORLD_SPAN = RS_WORLD_SPAN;
const MAX_SPEC_BINS = 64;
const TRAIL_LEN = 32;
/** Minimum trail commit distance (~90 m at default span); kept modest vs true-scale airframes. */
const TRAIL_MIN_STEP_DIST = 1.45;
const TRAIL_MAX_STEP_S = 0.2;
const MAX_STALKS = 48;

export type SlotReader = (slot: number, index: number) => number;

export type RtlSdrAirspaceScenery = {
  root: THREE.Group;
  update(read: SlotReader, dt: number): void;
  dispose(): void;
};

type TrailRing = {
  points: THREE.Vector3[];
  lastCommitT: number;
};

type RenderedSlot = {
  index: number;
  hash: number;
  mesh: THREE.Group;
  x: number;
  y: number;
  z: number;
  heading: number;
  pitch: number;
  roll: number;
  rssi: number;
  liverySlot: number;
  airframe: number;
  aircraftType: string;
  gsKt: number;
  altFt: number;
  vertRateFpm: number;
  onGround: boolean;
  opacity: number;
  cr: number;
  cg: number;
  cb: number;
  trail: THREE.Vector3[];
};

export function buildRtlSdrAirspaceScenery(): RtlSdrAirspaceScenery {
  const root = new THREE.Group();
  root.name = "rtl-sdr-airspace-scenery";
  root.userData.ownLights = true;

  const weatherSky = createWeatherSkyScenery();
  root.userData.sceneFog = weatherSky.fog;
  root.add(weatherSky.root);

  const earthGround = createEarthGroundScenery();
  root.add(earthGround.group);

  const overlays = createRangeOverlays(root);
  const airspaceOverlay = createAirspaceOverlay();

  // 3D Ground Town Stalks (pin base dot + vertical stalk + glowing tip dot, synced 1:1 to decluttered ground labels)
  const stalkVerts = new Float32Array(MAX_STALKS * 2 * 3);
  const stalkGeo = new THREE.BufferGeometry();
  stalkGeo.setAttribute("position", new THREE.BufferAttribute(stalkVerts, 3));
  const stalkMat = new THREE.LineBasicMaterial({
    color: 0x8ad8ff,
    transparent: true,
    opacity: 0.78,
    depthWrite: false,
  });
  const stalkLines = new THREE.LineSegments(stalkGeo, stalkMat);
  stalkLines.name = "ground-place-stalks";
  stalkLines.renderOrder = 4;
  stalkLines.frustumCulled = false;
  root.add(stalkLines);

  const pinGeo = new THREE.SphereGeometry(2.3, 10, 8);
  const pinMat = new THREE.MeshBasicMaterial({
    color: 0x9ce6ff,
    transparent: true,
    opacity: 0.9,
    depthWrite: false,
  });
  const pinBases = new THREE.InstancedMesh(pinGeo, pinMat, MAX_STALKS);
  pinBases.name = "ground-place-pins";
  pinBases.count = 0;
  pinBases.renderOrder = 4;
  pinBases.frustumCulled = false;
  root.add(pinBases);

  const pinHaloGeo = new THREE.RingGeometry(2.6, 5.2, 18);
  pinHaloGeo.rotateX(-Math.PI / 2);
  const pinHaloMat = new THREE.MeshBasicMaterial({
    color: 0x62ccf8,
    transparent: true,
    opacity: 0.55,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const pinHalos = new THREE.InstancedMesh(pinHaloGeo, pinHaloMat, MAX_STALKS);
  pinHalos.name = "ground-place-halos";
  pinHalos.count = 0;
  pinHalos.renderOrder = 4;
  pinHalos.frustumCulled = false;
  root.add(pinHalos);

  const pool = createAircraftPool(MAX_AIR);
  for (const g of [...pool.jets, ...pool.regionals]) root.add(g);

  // 32-segment camera-facing tapered contrail ribbon mesh (per-vertex RGBA + Gaussian edge feather)
  const ribbonQuadsPerAir = TRAIL_LEN - 1;
  const ribbonVertsPerAir = TRAIL_LEN * 2;
  const ribbonPositions = new Float32Array(MAX_AIR * ribbonVertsPerAir * 3);
  const ribbonColors = new Float32Array(MAX_AIR * ribbonVertsPerAir * 4);
  const ribbonUvs = new Float32Array(MAX_AIR * ribbonVertsPerAir * 2);
  const ribbonIndices = new Uint16Array(MAX_AIR * ribbonQuadsPerAir * 6);
  for (let a = 0; a < MAX_AIR; a++) {
    const vBase = a * ribbonVertsPerAir;
    const iBase = a * ribbonQuadsPerAir * 6;
    for (let t = 0; t < TRAIL_LEN; t++) {
      const f = t / (TRAIL_LEN - 1);
      const uL = (vBase + t * 2) * 2;
      ribbonUvs[uL] = f;
      ribbonUvs[uL + 1] = 0;
      ribbonUvs[uL + 2] = f;
      ribbonUvs[uL + 3] = 1;
    }
    for (let q = 0; q < ribbonQuadsPerAir; q++) {
      const v0 = vBase + q * 2;
      const v1 = v0 + 1;
      const v2 = v0 + 2;
      const v3 = v0 + 3;
      const idx = iBase + q * 6;
      ribbonIndices[idx] = v0;
      ribbonIndices[idx + 1] = v2;
      ribbonIndices[idx + 2] = v1;
      ribbonIndices[idx + 3] = v1;
      ribbonIndices[idx + 4] = v2;
      ribbonIndices[idx + 5] = v3;
    }
  }
  const featherW = 4;
  const featherH = 32;
  const featherData = new Uint8Array(featherW * featherH * 4);
  for (let y = 0; y < featherH; y++) {
    const v = (y + 0.5) / featherH;
    const d = (v - 0.5) * 2;
    const a = Math.round(255 * Math.exp(-d * d * 4.2) * (1 - d * d));
    for (let x = 0; x < featherW; x++) {
      const off = (y * featherW + x) * 4;
      featherData[off] = 255;
      featherData[off + 1] = 255;
      featherData[off + 2] = 255;
      featherData[off + 3] = Math.max(0, Math.min(255, a));
    }
  }
  const trailTex = new THREE.DataTexture(featherData, featherW, featherH, THREE.RGBAFormat);
  trailTex.magFilter = THREE.LinearFilter;
  trailTex.minFilter = THREE.LinearFilter;
  trailTex.wrapS = THREE.ClampToEdgeWrapping;
  trailTex.wrapT = THREE.ClampToEdgeWrapping;
  trailTex.needsUpdate = true;

  const trailGeo = new THREE.BufferGeometry();
  trailGeo.setAttribute("position", new THREE.BufferAttribute(ribbonPositions, 3));
  trailGeo.setAttribute("color", new THREE.BufferAttribute(ribbonColors, 4));
  trailGeo.setAttribute("uv", new THREE.BufferAttribute(ribbonUvs, 2));
  trailGeo.setIndex(new THREE.BufferAttribute(ribbonIndices, 1));
  const trailMat = new THREE.MeshBasicMaterial({
    map: trailTex,
    vertexColors: true,
    transparent: true,
    opacity: 0.9,
    side: THREE.DoubleSide,
    depthWrite: false,
    depthTest: true,
    blending: THREE.NormalBlending,
  });
  const trails = new THREE.Mesh(trailGeo, trailMat);
  trails.name = "adsb-trails";
  trails.renderOrder = 4;
  trails.frustumCulled = false;
  root.add(trails);

  const dropVerts = new Float32Array(MAX_AIR * 2 * 3);
  const dropGeo = new THREE.BufferGeometry();
  dropGeo.setAttribute("position", new THREE.BufferAttribute(dropVerts, 3));
  const dropMat = new THREE.LineBasicMaterial({
    color: 0xaad8ff,
    transparent: true,
    opacity: 0.34,
    depthWrite: false,
  });
  const dropLines = new THREE.LineSegments(dropGeo, dropMat);
  dropLines.name = "adsb-drop-lines";
  dropLines.renderOrder = 4;
  dropLines.frustumCulled = false;
  root.add(dropLines);

  const groundRingGeo = new THREE.RingGeometry(13, 18, 28);
  groundRingGeo.rotateX(-Math.PI / 2);
  const groundRingMat = new THREE.MeshBasicMaterial({
    color: 0x7ac4e8,
    transparent: true,
    opacity: 0.44,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const groundRings = new THREE.InstancedMesh(groundRingGeo, groundRingMat, MAX_AIR);
  groundRings.name = "adsb-ground-rings";
  groundRings.count = 0;
  groundRings.renderOrder = 3;
  groundRings.frustumCulled = false;
  root.add(groundRings);

  const ridgeVerts = new Float32Array(MAX_SPEC_BINS * 6 * 3);
  const ridgeGeo = new THREE.BufferGeometry();
  ridgeGeo.setAttribute("position", new THREE.BufferAttribute(ridgeVerts, 3));
  const ridgeMat = new THREE.MeshStandardMaterial({
    color: 0x3b86c4,
    emissive: 0x164a78,
    emissiveIntensity: 0.55,
    metalness: 0.3,
    roughness: 0.42,
    side: THREE.DoubleSide,
    transparent: true,
    opacity: 0.9,
  });
  const ridgeMesh = new THREE.Mesh(ridgeGeo, ridgeMat);
  ridgeMesh.name = "spectrum-ridge";
  ridgeMesh.renderOrder = 3;
  ridgeMesh.frustumCulled = false;
  ridgeMesh.visible = false;
  root.add(ridgeMesh);

  const globe = new THREE.Group();
  globe.name = "airspace-globe";
  globe.add(...root.children);
  const spectrum = createSpectrumStage();
  root.add(globe, spectrum.mesh);

  const director = new AirspaceCameraDirector();
  const tracks = new Map<number, ContinuousTrackState>();
  const trailRings = new Map<number, TrailRing>();
  // Stable pool slots keyed by aircraft identity (hash) — never by RSSI rank.
  const hashToPool = new Map<number, number>();
  const freePoolIdx: number[] = [];
  for (let i = MAX_AIR - 1; i >= 0; i--) freePoolIdx.push(i);
  const displayOpacity = new Float32Array(MAX_AIR);
  const displayScale = new Float32Array(MAX_AIR);
  // Per-pool-slot visual orientation (slerp) so RSSI reordering cannot inherit another aircraft's quat.
  const orientQuats = Array.from({ length: MAX_AIR }, () => new THREE.Quaternion());
  const orientReady = new Uint8Array(MAX_AIR);

  // Reused every frame — avoid GC hitches from per-frame Array/Set/object churn.
  type AirRow = {
    hash: number;
    x: number;
    altHeightWorld: number;
    z: number;
    heading: number;
    gsKt: number;
    altFt: number;
    vertFpm: number;
    lifecycle: number;
    rssi: number;
    livery: number;
    airframe: number;
    aircraftType: string;
    onGround: boolean;
    cr: number;
    cg: number;
    cb: number;
  };
  const rowPool: AirRow[] = Array.from({ length: MAX_AIR }, () => ({
    hash: 0,
    x: 0,
    altHeightWorld: 0,
    z: 0,
    heading: 0,
    gsKt: 0,
    altFt: 0,
    vertFpm: 0,
    lifecycle: 0,
    rssi: 0,
    livery: 0,
    airframe: 0,
    aircraftType: "",
    onGround: false,
    cr: 0,
    cg: 0,
    cb: 0,
  }));
  const rowsScratch: AirRow[] = [];
  const seenHashesScratch = new Set<number>();
  const usedPoolsScratch = new Set<number>();
  const nextTrackedScratch: TrackedAircraft[] = [];
  const nextRenderedScratch: RenderedSlot[] = [];
  const staleTrackKeys: number[] = [];
  const acInputsScratch: AircraftLabelInput[] = [];

  function acquirePoolIdx(hash: number): number | null {
    const existing = hashToPool.get(hash);
    if (existing !== undefined) return existing;
    const idx = freePoolIdx.pop();
    if (idx === undefined) return null;
    hashToPool.set(hash, idx);
    orientReady[idx] = 0;
    displayOpacity[idx] = 0;
    displayScale[idx] = 0;
    return idx;
  }

  function releasePoolIdx(hash: number): void {
    const idx = hashToPool.get(hash);
    if (idx === undefined) return;
    hashToPool.delete(hash);
    freePoolIdx.push(idx);
    orientReady[idx] = 0;
    displayOpacity[idx] = 0;
    displayScale[idx] = 0;
    pool.jets[idx]!.visible = false;
    pool.regionals[idx]!.visible = false;
  }

  function clearPoolIdentity(): void {
    for (const hash of [...hashToPool.keys()]) releasePoolIdx(hash);
  }

  let liveFeed: VizRtlSdrFeed | undefined;
  const liveByHash = new Map<number, VizRtlSdrAircraft>();
  let activeAircraft: TrackedAircraft[] = [];
  let renderedSlots: RenderedSlot[] = [];
  let lastCamPos: [number, number, number] = [0, 720, 1460];
  let lastSkyBright = 0.7;
  let lastFollowWeight = 0;
  // Internal geometry may use the idle seed until GET/Settings lands; HUD stays pending
  // so Sydney is never shown to the operator during that gap.
  let lastReceiverLat = AIRSPACE_IDLE_RECEIVER.lat;
  let lastReceiverLon = AIRSPACE_IDLE_RECEIVER.lon;
  type BootPlace = {
    name: string;
    title: string;
    airport: string;
    iata: string;
    city: string;
    country: string;
    source: "local" | "virtual";
  };
  let bootPlace: BootPlace | null = null;
  // Gate terrain / places until GET /location resolves so the first requests are not Sydney defaults.
  let locationGateOpen = !sceneryNetworkEnabled();
  let locationHudReady = !sceneryNetworkEnabled();
  let pinnedOrigin: { lat: number; lon: number } | null = null;

  const seeded = readPersistedAirspaceLocation();
  if (seeded) {
    pinnedOrigin = { lat: seeded.lat, lon: seeded.lon };
    lastReceiverLat = seeded.lat;
    lastReceiverLon = seeded.lon;
    bootPlace = {
      name: seeded.name,
      title: seeded.title,
      airport: seeded.airport,
      iata: seeded.iata,
      city: seeded.city,
      country: seeded.country,
      source: seeded.source,
    };
    // Settings already name a city — show it immediately; still wait on GET for terrain gate.
    locationHudReady = true;
  }

  if (sceneryNetworkEnabled()) {
    void apiFetch("/api/plugins/rtl-sdr-airspace/location")
      .then((res) => (res.ok ? res.json() : null))
      .then(
        (
          doc: {
            lat?: number;
            lon?: number;
            name?: string;
            title?: string;
            airport?: string;
            iata?: string;
            city?: string;
            country?: string;
            source?: string;
          } | null,
        ) => {
          if (
            doc &&
            typeof doc.lat === "number" &&
            Number.isFinite(doc.lat) &&
            typeof doc.lon === "number" &&
            Number.isFinite(doc.lon)
          ) {
            pinnedOrigin = { lat: doc.lat, lon: doc.lon };
            lastReceiverLat = doc.lat;
            lastReceiverLon = doc.lon;
            const name = typeof doc.name === "string" && doc.name.trim() ? doc.name.trim() : bootPlace?.name || "";
            const airport =
              typeof doc.airport === "string" && doc.airport.trim()
                ? doc.airport.trim()
                : bootPlace?.airport || "";
            const iata =
              typeof doc.iata === "string" && doc.iata.trim()
                ? doc.iata.trim().toUpperCase()
                : bootPlace?.iata || "";
            const city =
              typeof doc.city === "string" && doc.city.trim() ? doc.city.trim() : bootPlace?.city || "";
            const country =
              typeof doc.country === "string" && doc.country.trim()
                ? doc.country.trim()
                : bootPlace?.country || "";
            const title =
              typeof doc.title === "string" && doc.title.trim()
                ? doc.title.trim()
                : bootPlace?.title || "";
            const source = String(doc.source || "").toLowerCase() === "virtual" ? "virtual" : "local";
            bootPlace = { name, title, airport, iata, city, country, source };
          }
        },
      )
      .catch(() => {
        /* fall through to packed meta / seeded Settings location */
      })
      .finally(() => {
        locationGateOpen = true;
        locationHudReady = true;
      });
  }
  let lastRangeKm = 50;
  let lastShowGround = true;
  let lastShowAircraft = true;
  let lastFocusHash = 0;
  let lastMode = 0;
  let lastLiveFlag = false;
  let lastSimFlag = true;
  let lastSourceMode = 0;
  let lastPlayoutBufferS = 30;
  let lastDirectorPhase = "overview";
  let lastFollowedHash: number | null = null;
  let lastRecvKey = "";
  let simClock = 0;
  let lastWallMs = 0;
  let lastMotionTelemetry: MotionTelemetrySummary = summarizeMotionTelemetry([]);
  let lastOverlayRangeKey = -1;
  let lastOverlaySurfaceRev = -1;

  const m = new THREE.Matrix4();
  const pos = new THREE.Vector3();
  const quat = new THREE.Quaternion();
  const scale = new THREE.Vector3();
  const euler = new THREE.Euler(0, 0, 0, "YZX");
  const upVec = new THREE.Vector3(0, 1, 0);
  const surfNorm = new THREE.Vector3();
  const surfQuat = new THREE.Quaternion();
  const tangent = new THREE.Vector3();
  const viewDir = new THREE.Vector3();
  const sideVec = new THREE.Vector3();
  const camVec = new THREE.Vector3();

  function setLiveFeed(feed: VizRtlSdrFeed | undefined): void {
    liveFeed = feed;
    liveByHash.clear();
    if (feed?.receiver && Number.isFinite(feed.receiver.lat) && Number.isFinite(feed.receiver.lon)) {
      const lat = feed.receiver.lat;
      const lon = feed.receiver.lon;
      // Same rule as resolveSceneryReceiver: hold a non-Sydney boot pin while the
      // feed still paints the idle Sydney seed. Only follow the feed when it has
      // caught up or moved to a real different city.
      const resolved = resolveSceneryReceiver(lat, lon, pinnedOrigin);
      pinnedOrigin = resolved.pinned;
      lastReceiverLat = resolved.lat;
      lastReceiverLon = resolved.lon;
      locationHudReady = true;
      locationGateOpen = true;
      const feedIsIdleSydney = coordsNear(lat, lon, AIRSPACE_IDLE_RECEIVER.lat, AIRSPACE_IDLE_RECEIVER.lon);
      const followingPin = Boolean(resolved.pinned);
      if ((feed.locationName || feed.locationTitle) && !(followingPin && feedIsIdleSydney)) {
        bootPlace = {
          name: feed.locationName || bootPlace?.name || "",
          title: feed.locationTitle || bootPlace?.title || "",
          airport: feed.locationAirport || bootPlace?.airport || "",
          iata: feed.locationIata || bootPlace?.iata || "",
          city: feed.locationCity || bootPlace?.city || "",
          country: feed.locationCountry || bootPlace?.country || "",
          source: feed.source === "virtual" ? "virtual" : feed.source === "local" ? "local" : bootPlace?.source || "virtual",
        };
      }
    }
    if (!feed?.aircraft) return;
    for (const ac of feed.aircraft) {
      liveByHash.set(trackKeyFromHash01(trackHash01(ac.icao)), ac);
    }
  }

  function applyCameraDependentVisuals(camPos: readonly [number, number, number], dt: number): void {
    lastCamPos = [camPos[0], camPos[1], camPos[2]];
    camVec.set(camPos[0], camPos[1], camPos[2]);
    const dayScale = 0.58 + 0.42 * lastSkyBright;
    const scaleHorizMetres = Math.max(25_000, Math.min(180_000, lastRangeKm * 1000));

    let activeRibbonCount = 0;
    for (const rs of renderedSlots) {
      const dist = Math.hypot(rs.x - camPos[0], rs.y - camPos[1], rs.z - camPos[2]);
      const targetScale = distanceAwareAircraftScale(dist, rs.rssi, rs.airframe, {
        aircraftType: rs.aircraftType || undefined,
        horizMetres: scaleHorizMetres,
      });
      const prevS = displayScale[rs.index] ?? 0;
      // dt===0 is the cameraPose refine pass: keep prior scale (never snap to a new target).
      const s =
        prevS > 0.001
          ? dt > 0
            ? dampEase(prevS, targetScale, dt, 0.42)
            : prevS
          : targetScale;
      displayScale[rs.index] = s;

      // Opacity only affects material alpha — never shrink true-scale geometry with lifecycle fade.
      rs.mesh.scale.setScalar(s);

      // `rs.index` is the stable pool slot, not the RSSI-rank position in `activeAircraft`.
      for (const tAc of activeAircraft) {
        if (tAc.hash === rs.hash) {
          tAc.visualScale = s;
          break;
        }
      }

      const pts = rs.trail;
      // Condensation trails only at high cruise (≳ 8000 m); engine jet-wash is on the airframe.
      if (!contrailVisible(rs.altFt, rs.airframe) || rs.opacity < 0.04) continue;

      const aBase = activeRibbonCount * ribbonVertsPerAir;
      // Thin white trail; slight follow-cam tuck so close shots stay scale-correct.
      const followTuck = 1 - 0.12 * lastFollowWeight;
      // Near-white condensation (ignore airframe chrome tint — avoids coloured “geometry” ribbons).
      const cr = 0.96;
      const cg = 0.97;
      const cb = 0.99;

      for (let i = 0; i < TRAIL_LEN; i++) {
        const pt = pts[i]!;
        const f = i / (TRAIL_LEN - 1);
        // age01: 0 = fresh at engines (newest spine sample), 1 = oldest far behind.
        const age01 = 1 - f;
        const prevPt = i > 0 ? pts[i - 1]! : pt;
        const nextPt = i < TRAIL_LEN - 1 ? pts[i + 1]! : pt;
        tangent.subVectors(nextPt, prevPt);
        if (tangent.lengthSq() < 1e-6) {
          const basis = aircraftBasisFromHeading(rs.heading, rs.pitch);
          tangent.set(basis.fwd3[0], basis.fwd3[1], basis.fwd3[2]);
        } else {
          tangent.normalize();
        }
        viewDir.subVectors(camVec, pt).normalize();
        sideVec.crossVectors(tangent, viewDir);
        if (sideVec.lengthSq() < 1e-5) {
          sideVec.crossVectors(tangent, upVec);
        }
        sideVec.normalize();

        const halfW = contrailHalfWidthWu(age01, scaleHorizMetres) * followTuck;
        const alpha = contrailAlpha(age01, rs.opacity, dayScale);

        const vL = aBase + i * 2;
        const vR = vL + 1;
        ribbonPositions[vL * 3] = pt.x - sideVec.x * halfW;
        ribbonPositions[vL * 3 + 1] = pt.y - sideVec.y * halfW;
        ribbonPositions[vL * 3 + 2] = pt.z - sideVec.z * halfW;
        ribbonPositions[vR * 3] = pt.x + sideVec.x * halfW;
        ribbonPositions[vR * 3 + 1] = pt.y + sideVec.y * halfW;
        ribbonPositions[vR * 3 + 2] = pt.z + sideVec.z * halfW;

        ribbonColors[vL * 4] = cr;
        ribbonColors[vL * 4 + 1] = cg;
        ribbonColors[vL * 4 + 2] = cb;
        ribbonColors[vL * 4 + 3] = alpha;
        ribbonColors[vR * 4] = cr;
        ribbonColors[vR * 4 + 1] = cg;
        ribbonColors[vR * 4 + 2] = cb;
        ribbonColors[vR * 4 + 3] = alpha;
      }
      activeRibbonCount++;
    }

    trailGeo.setDrawRange(0, activeRibbonCount * ribbonQuadsPerAir * 6);
    trailGeo.attributes.position!.needsUpdate = true;
    trailGeo.attributes.color!.needsUpdate = true;
  }

  function update(read: SlotReader, dt: number): void {
    // Injectable wall clock: absorb hidden-tab resume gaps without rubber-banding tracks,
    // while scene.ts keeps the shared scenery `dt` clamp for other plugins (aquarium etc.).
    const wallMs =
      typeof performance !== "undefined" && typeof performance.now === "function"
        ? performance.now()
        : Date.now();
    let safeDt = clampMotionDt(dt);
    if (lastWallMs > 0) {
      const gapS = (wallMs - lastWallMs) / 1000;
      if (gapS > 2) {
        tracks.clear();
        trailRings.clear();
        clearPoolIdentity();
        safeDt = Math.min(0.05, safeDt);
      } else if (gapS > 0) {
        safeDt = clampMotionDt(gapS);
      }
    }
    lastWallMs = wallMs;
    simClock += safeDt;

    const mode = read(SLOT_META, 0) >= 0.5 ? 1 : 0;
    const liveFlag = read(SLOT_META, 1) >= 0.5;
    const simFlag = read(SLOT_META, 2) >= 0.5;
    const reducedMotion = read(SLOT_META, 3) >= 0.5;
    const specBins = Math.min(MAX_SPEC_BINS - 1, Math.round(read(SLOT_META, 5)));
    const view = instruments.find(v => v.id === read(SLOT_META, RS_META_INSTRUMENT));
    if (spectrum.mesh.visible !== !!view) {
      globe.visible = !view;
      spectrum.mesh.visible = !!view;
      airspaceOverlay.setHidden(!!view);
      spectrum.reset();
      tracks.clear();
      trailRings.clear();
      activeAircraft = [];
      renderedSlots = [];
      director.reset();
    }
    if (view) {
      spectrum.update(view, read, simClock);
      return;
    }
    const wx = parseWeatherMeta(read);

    lastMode = mode;
    lastLiveFlag = liveFlag;
    lastSimFlag = simFlag;
    lastRangeKm = wx.rangeKm;
    lastShowGround = wx.showGroundLabels;
    lastShowAircraft = wx.showAircraftLabels;
    lastFocusHash = wx.focusHash;
    lastSourceMode = wx.sourceMode;
    lastPlayoutBufferS = wx.playoutBufferS;

    // Settings / HUD PUT intent moves terrain + HUD immediately on the same switch.
    const intent = peekAirspaceLocationIntent();
    if (intent) {
      pinnedOrigin = { lat: intent.lat, lon: intent.lon };
      locationHudReady = true;
      locationGateOpen = true;
      bootPlace = {
        name: intent.name || bootPlace?.name || "",
        title: intent.title || bootPlace?.title || "",
        airport: intent.airport || bootPlace?.airport || "",
        iata: intent.iata || bootPlace?.iata || "",
        city: intent.city || bootPlace?.city || "",
        country: intent.country || bootPlace?.country || "",
        source: intent.source || bootPlace?.source || "virtual",
      };
      // Drop the intent once packed meta / feed has caught up to the new city.
      clearAirspaceLocationIntentIfNear(wx.receiverLat, wx.receiverLon);
    }

    const resolved = resolveSceneryReceiver(wx.receiverLat, wx.receiverLon, pinnedOrigin);
    // While an intent is still outstanding, it wins over lagging packed meta.
    const activeIntent = peekAirspaceLocationIntent();
    const sceneryLat = activeIntent ? activeIntent.lat : resolved.lat;
    const sceneryLon = activeIntent ? activeIntent.lon : resolved.lon;
    pinnedOrigin = activeIntent
      ? { lat: activeIntent.lat, lon: activeIntent.lon }
      : resolved.pinned;
    lastReceiverLat = sceneryLat;
    lastReceiverLon = sceneryLon;

    // Reset continuous tracks & contrails cleanly when receiver location moves to a new city
    // or when rangeKm rescales world XZ (otherwise Hermite rubber-bands the rescale).
    const recvKey = `${sceneryLat.toFixed(2)},${sceneryLon.toFixed(2)}`;
    const rangeKey = Math.round(wx.rangeKm);
    if ((lastRecvKey && lastRecvKey !== recvKey) || (lastOverlayRangeKey >= 0 && rangeKey !== lastOverlayRangeKey)) {
      tracks.clear();
      trailRings.clear();
      clearPoolIdentity();
    }
    lastRecvKey = recvKey;

    weatherSky.update(wx, safeDt, reducedMotion, simClock);
    lastSkyBright = weatherSky.skyBrightness();
    // Lock ground / night-lights / aircraft lights to the sky's live ephemeris (or override).
    const solarEl = weatherSky.effectiveSolarElevation();
    if (locationGateOpen) {
      earthGround.updateReceiver(sceneryLat, sceneryLon, solarEl, weatherSky.horizonColor(), wx.rangeKm, {
        cloudCover: wx.cloudCover,
        precip: wx.precipMm > 0.02,
      });
      airspaceOverlay.syncPlaces(sceneryLat, sceneryLon, wx.rangeKm);
    }
    const surfaceRev = earthGround.surfaceRevision;
    if (rangeKey !== lastOverlayRangeKey || surfaceRev !== lastOverlaySurfaceRev) {
      // Rebuild rings/spokes only when rangeKm or elevation surface actually changes.
      overlays.updateRange(wx.rangeKm, earthGround.sampleSurfaceYAt, surfaceRev);
      lastOverlayRangeKey = rangeKey;
      lastOverlaySurfaceRev = surfaceRev;
    }

    const isSpec = mode === 1;
    ridgeMesh.visible = isSpec;
    trails.visible = !isSpec;
    dropLines.visible = !isSpec;
    groundRings.visible = !isSpec;
    stalkLines.visible = !isSpec && wx.showGroundLabels;
    pinBases.visible = !isSpec && wx.showGroundLabels;
    pinHalos.visible = !isSpec && wx.showGroundLabels;

    if (isSpec) {
      for (let i = 0; i < MAX_AIR; i++) {
        pool.jets[i]!.visible = false;
        pool.regionals[i]!.visible = false;
      }
      activeAircraft = [];
      renderedSlots = [];
      const n = Math.max(4, specBins);
      const span = 1280;
      const depth = -180;
      for (let i = 0; i < n; i++) {
        const v = read(SPEC_SLOT, i + 1);
        const x0 = -span / 2 + (i / n) * span;
        const x1 = -span / 2 + ((i + 1) / n) * span;
        const yTop = 8 + v * 340;
        const vi = i * 18;
        ridgeVerts[vi] = x0;
        ridgeVerts[vi + 1] = 0;
        ridgeVerts[vi + 2] = depth;
        ridgeVerts[vi + 3] = x1;
        ridgeVerts[vi + 4] = 0;
        ridgeVerts[vi + 5] = depth;
        ridgeVerts[vi + 6] = x0;
        ridgeVerts[vi + 7] = yTop;
        ridgeVerts[vi + 8] = depth;
        ridgeVerts[vi + 9] = x0;
        ridgeVerts[vi + 10] = yTop;
        ridgeVerts[vi + 11] = depth;
        ridgeVerts[vi + 12] = x1;
        ridgeVerts[vi + 13] = 0;
        ridgeVerts[vi + 14] = depth;
        ridgeVerts[vi + 15] = x1;
        ridgeVerts[vi + 16] = yTop;
        ridgeVerts[vi + 17] = depth;
      }
      ridgeGeo.setDrawRange(0, n * 6);
      ridgeGeo.attributes.position!.needsUpdate = true;
      return;
    }

    const horizMetres = Math.max(25_000, Math.min(180_000, wx.rangeKm * 1000));
    const seenHashes = seenHashesScratch;
    seenHashes.clear();
    const rows = rowsScratch;
    rows.length = 0;
    const gearWu = gearClearanceWu(horizMetres);
    let rowCount = 0;

    for (let s = 0; s < AIR_SLOTS; s++) {
      for (let j = 0; j < AIR_PER_SLOT; j++) {
        const slot = AIR_SLOT0 + s;
        const base = j * AIR_FLOATS;
        const x = read(slot, base) * WORLD_SPAN;
        const rawAltSlot = read(slot, base + 1);
        const z = read(slot, base + 2) * WORLD_SPAN;
        const rssi = read(slot, base + 3);
        if (Math.abs(x) + Math.abs(z) < 2 && rssi < 0.02) continue;

        const hash = read(slot, base + 8);
        const trackKey = trackKeyFromHash01(hash);
        seenHashes.add(trackKey);

        const liveAc = liveByHash.get(trackKey);
        // Slot float 4 packs track/360, or −1 sentinel when track is not confident.
        const headingPacked = read(slot, base + 4);
        const slotHeadingKnown = Number.isFinite(headingPacked) && headingPacked >= 0;
        const slotHeadingDeg = slotHeadingKnown ? headingPacked * 360 : 0;
        // Prefer live track; null/undefined/sentinel must stay missing (never coerce to 0° North).
        const liveTrack = liveAc?.track;
        const liveTrackKnown = liveTrack != null && Number.isFinite(liveTrack);
        const headingDeg = liveTrackKnown ? Number(liveTrack) : slotHeadingDeg;
        const headingForIngest: number | null = liveAc
          ? liveTrackKnown
            ? Number(liveTrack)
            : null
          : slotHeadingKnown
            ? slotHeadingDeg
            : null;
        const vertFpm = liveAc ? liveAc.vertRateFpm : vertRateFromNorm(read(slot, base + 7));
        const lifecycle = read(slot, base + 9);
        const gsSlot = read(slot, base + 14);
        const altFtSlot = read(slot, base + 15);
        // Prefer live feed / packed gs; default 0 so Hermite uses chord inference instead of a fake 280 kt cruise.
        const gsKt = liveAc ? liveAc.gsKt : gsSlot > 0 ? gsSlot * 600 : 0;
        const altFt = liveAc ? liveAc.altFt : altFtSlot > 0 ? altFtSlot * 50_000 : rawAltSlot * 25_000;
        const airframe = read(slot, base + 6);
        const aircraftType =
          (liveAc?.aircraftType && String(liveAc.aircraftType)) ||
          getLiverySpec(liveryIdFromSlot(read(slot, base + 5))).defaultType ||
          "";
        const onGround =
          Boolean(liveAc?.onGround) || altFt <= 0 || (altFt < 50 && gsKt < 40);
        // True geometric altitude above local DEM, shared vertical scale with terrain.
        // Ground / taxi traffic sits at gear clearance (not an arbitrary airborne floor).
        let altHeightWorld =
          altFtSlot > 0 || liveAc
            ? altFtToWorldHeight(altFt, horizMetres)
            : Math.max(0, rawAltSlot * WORLD_SPAN);
        if (onGround) altHeightWorld = gearWu;
        const seenPos =
          liveAc?.seenPos != null && Number.isFinite(liveAc.seenPos) ? Number(liveAc.seenPos) : null;

        if (rowCount >= MAX_AIR) continue;
        const row = rowPool[rowCount]!;
        row.hash = trackKey;
        row.x = x;
        row.altHeightWorld = altHeightWorld;
        row.z = z;
        row.heading = headingDeg;
        row.gsKt = gsKt;
        row.altFt = altFt;
        row.vertFpm = vertFpm;
        row.lifecycle = lifecycle;
        row.rssi = rssi;
        row.livery = read(slot, base + 5);
        row.airframe = airframe;
        row.aircraftType = aircraftType;
        row.onGround = onGround;
        row.cr = read(slot, base + 10);
        row.cg = read(slot, base + 11);
        row.cb = read(slot, base + 12);
        rows.push(row);
        rowCount++;

        let tr = tracks.get(trackKey);
        if (!tr) {
          // Demo / simulated feeds seed ~30s of kinematic history so the sky is silky from frame 1.
          // Live ADS-B ramps the playout delay from available samples without waiting for a full fill.
          const seedHistoryS =
            simFlag || lastSourceMode === 0 ? Math.min(lastPlayoutBufferS, 30) : 0;
          tr = createContinuousTrack(
            {
              t: simClock,
              x,
              y: altHeightWorld,
              z,
              heading: headingForIngest,
              gsKt,
              vertRateFpm: vertFpm,
              lifecycle,
              onGround,
              seenPos,
            },
            horizMetres,
            { targetDelayS: lastPlayoutBufferS, seedHistoryS },
          );
          tracks.set(trackKey, tr);
        } else {
          ingestContinuousSample(
            tr,
            {
              t: simClock,
              x,
              y: altHeightWorld,
              z,
              heading: headingForIngest,
              gsKt,
              vertRateFpm: vertFpm,
              lifecycle,
              onGround,
              seenPos,
            },
            horizMetres,
          );
        }
      }
    }

    staleTrackKeys.length = 0;
    for (const key of tracks.keys()) {
      if (!seenHashes.has(key)) staleTrackKeys.push(key);
    }
    for (let i = 0; i < staleTrackKeys.length; i++) {
      const key = staleTrackKeys[i]!;
      tracks.delete(key);
      releasePoolIdx(key);
    }
    staleTrackKeys.length = 0;
    for (const key of trailRings.keys()) {
      if (!seenHashes.has(key)) staleTrackKeys.push(key);
    }
    for (let i = 0; i < staleTrackKeys.length; i++) trailRings.delete(staleTrackKeys[i]!);
    staleTrackKeys.length = 0;
    for (const key of hashToPool.keys()) {
      if (!seenHashes.has(key)) staleTrackKeys.push(key);
    }
    for (let i = 0; i < staleTrackKeys.length; i++) releasePoolIdx(staleTrackKeys[i]!);

    rows.sort((a, b) => b.rssi - a.rssi);
    const nextTracked = nextTrackedScratch;
    nextTracked.length = 0;
    const nextRendered = nextRenderedScratch;
    nextRendered.length = 0;
    let ringCount = 0;
    let dropI = 0;
    const usedPools = usedPoolsScratch;
    usedPools.clear();

    for (const row of rows) {
      if (ringCount >= MAX_AIR) break;
      const trState = tracks.get(row.hash);
      if (!trState) continue;
      const poolIdx = acquirePoolIdx(row.hash);
      if (poolIdx === null) continue;
      usedPools.add(poolIdx);

      // Advance normalised ~30s playout / Hermite tween every animation frame.
      const pose = stepContinuousTrack(trState, simClock, safeDt, reducedMotion, {
        targetDelayS: lastPlayoutBufferS,
      });

      // Seat aircraft at DEM surface + true altitude (gear clearance when on ground / taxi).
      const surfaceY = earthGround.sampleSurfaceYAt(pose.x, pose.z);
      const heightAbove =
        row.onGround || trState.onGround ? gearWu : Math.max(gearWu, pose.y);
      const worldY = surfaceY + heightAbove;

      const rangeFade = horizRangeOpacity(pose.x, pose.z, WORLD_SPAN);
      const targetOp = row.lifecycle * rangeFade;
      const prevOp = displayOpacity[poolIdx] ?? 0;
      // Fast attack / slower release — appear & leave without a hard pop, and without a
      // multi-second invisible ease-from-zero that blanked labels on the first frames.
      const fadeTau = targetOp >= prevOp ? 0.28 : 0.55;
      let nextOp = dampEase(prevOp, targetOp, safeDt, fadeTau);
      if (prevOp < 1e-4 && targetOp > 0.08) {
        nextOp = Math.max(nextOp, Math.min(targetOp, 0.12));
      }
      displayOpacity[poolIdx] = nextOp;

      const mesh = syncAircraftVisual(pool, poolIdx, row.livery, row.airframe);
      mesh.userData.airHash = row.hash;
      mesh.userData.poolIdx = poolIdx;
      mesh.visible = nextOp > 0.04;

      // Exact aviation orientation: local +X nose, +Y up, +Z starboard; world North = -Z, East = +X.
      euler.set(
        (pose.roll * Math.PI) / 180,
        ((90 - pose.heading) * Math.PI) / 180,
        (pose.pitch * Math.PI) / 180,
        "YZX",
      );
      quat.setFromEuler(euler);
      const prevQ = orientQuats[poolIdx]!;
      if (!orientReady[poolIdx]) {
        prevQ.copy(quat);
        orientReady[poolIdx] = 1;
      } else if (safeDt > 0) {
        // Cap visual yaw rate (~90°/s) and ease toward the target so spurious 180° heading
        // spikes never appear as an instant nose reverse on the airframe.
        const ang = prevQ.angleTo(quat);
        if (ang > 1e-5) {
          const maxStep = ((90 * Math.PI) / 180) * safeDt;
          const rateT = maxStep / ang;
          const easeT = 1 - Math.exp(-safeDt / 0.16);
          prevQ.slerp(quat, Math.min(1, easeT, rateT));
        } else {
          prevQ.copy(quat);
        }
      } else {
        prevQ.copy(quat);
      }
      pos.set(pose.x, worldY, pose.z);
      mesh.matrixAutoUpdate = true;
      mesh.position.copy(pos);
      mesh.quaternion.copy(prevQ);

      updateAircraftLighting(
        mesh,
        nextOp,
        solarEl,
        simClock,
        (row.hash % 997) / 997,
        reducedMotion,
      );

      // Distance/time-spaced 32-segment contrail spine anchored strictly behind tail exhaust
      const basis = aircraftBasisFromHeading(pose.heading, pose.pitch);
      const estScale =
        displayScale[poolIdx] && displayScale[poolIdx]! > 1e-4
          ? displayScale[poolIdx]!
          : distanceAwareAircraftScale(
              Math.hypot(pose.x - lastCamPos[0], worldY - lastCamPos[1], pose.z - lastCamPos[2]),
              row.rssi,
              row.airframe,
              { aircraftType: row.aircraftType, horizMetres },
            );
      // Camera-independent world-space trail anchor so zooming between Overview and Follow
      // never shifts or kinks the recorded 3D contrail spine.
      const tailBack = Math.max(0.15, estScale * 1.75);
      const exX = pose.x - basis.fwd3[0] * tailBack;
      const exY = worldY - basis.fwd3[1] * tailBack;
      const exZ = pose.z - basis.fwd3[2] * tailBack;

      let tr = trailRings.get(row.hash);
      if (!tr) {
        const pts: THREE.Vector3[] = [];
        for (let i = 0; i < TRAIL_LEN; i++) {
          const back = (TRAIL_LEN - 1 - i) * 3.5;
          pts.push(
            new THREE.Vector3(
              exX - basis.fwd3[0] * back,
              exY - basis.fwd3[1] * back,
              exZ - basis.fwd3[2] * back,
            ),
          );
        }
        tr = { points: pts, lastCommitT: simClock };
        trailRings.set(row.hash, tr);
      } else {
        tr.points[TRAIL_LEN - 1]!.set(exX, exY, exZ);
        const anchor = tr.points[TRAIL_LEN - 2]!;
        const moved = Math.hypot(exX - anchor.x, exY - anchor.y, exZ - anchor.z);
        if (moved >= TRAIL_MIN_STEP_DIST || simClock - tr.lastCommitT >= TRAIL_MAX_STEP_S) {
          const recycled = tr.points.shift()!;
          recycled.set(exX, exY, exZ);
          tr.points.push(recycled);
          tr.lastCommitT = simClock;
        }
      }

      // Vertical altitude drop-line strictly from aircraft down to curved Earth surface beneath it
      const groundAnchorY = surfaceY + gearWu * 0.25;
      dropVerts[dropI++] = pose.x;
      dropVerts[dropI++] = Math.max(groundAnchorY + gearWu, worldY - Math.max(gearWu, estScale * 0.8));
      dropVerts[dropI++] = pose.z;
      dropVerts[dropI++] = pose.x;
      dropVerts[dropI++] = groundAnchorY;
      dropVerts[dropI++] = pose.z;

      // Ground footprint ring seated flush on the curved Earth surface and tilted to local Earth normal
      const pulse = 0.88 + 0.12 * Math.sin(simClock * 2.2 + row.hash * 0.001);
      const [nx, ny, nz] = earthCurvatureNormal(pose.x, pose.z);
      surfNorm.set(nx, ny, nz);
      surfQuat.setFromUnitVectors(upVec, surfNorm);
      pos.set(pose.x, groundAnchorY + gearWu * 0.15, pose.z);
      const ringS = Math.max(0.35, estScale * 2.2) * (0.9 + 0.2 * row.rssi * pulse);
      scale.set(ringS, 1, ringS);
      m.compose(pos, surfQuat, scale);
      groundRings.setMatrixAt(ringCount, m);

      nextTracked.push({
        hash: row.hash,
        x: pose.x,
        y: worldY,
        z: pose.z,
        heading: pose.heading,
        pitch: pose.pitch,
        roll: pose.roll,
        rssi: row.rssi,
        lifecycle: nextOp,
        visualScale: estScale,
      });
      nextRendered.push({
        index: poolIdx,
        hash: row.hash,
        mesh,
        x: pose.x,
        y: worldY,
        z: pose.z,
        heading: pose.heading,
        pitch: pose.pitch,
        roll: pose.roll,
        rssi: row.rssi,
        liverySlot: row.livery,
        airframe: row.airframe,
        aircraftType: row.aircraftType,
        // Labels share the same tweened playout state as the airframe / follow-cam.
        gsKt: pose.gsKt ?? trState.gsKt ?? row.gsKt,
        altFt: row.altFt,
        vertRateFpm: pose.vertRateFpm ?? trState.vertRateFpm ?? row.vertFpm,
        onGround: row.onGround,
        opacity: nextOp,
        cr: row.cr,
        cg: row.cg,
        cb: row.cb,
        trail: tr.points,
      });

      ringCount++;
    }

    for (let i = 0; i < MAX_AIR; i++) {
      if (usedPools.has(i)) continue;
      pool.jets[i]!.visible = false;
      pool.regionals[i]!.visible = false;
    }

    activeAircraft = nextTracked;
    renderedSlots = nextRendered;

    groundRings.count = ringCount;
    groundRings.instanceMatrix.needsUpdate = true;
    dropGeo.setDrawRange(0, ringCount * 2);
    dropGeo.attributes.position!.needsUpdate = true;

    lastMotionTelemetry = summarizeMotionTelemetry(tracks.values());
    root.userData.motionTelemetry = lastMotionTelemetry;

    applyCameraDependentVisuals(lastCamPos, safeDt);
  }

  function cameraPose(ctx: SceneryCameraContext): SceneryCameraPoseResult {
    const mode = ctx.read(SLOT_META, 0) >= 0.5 ? 1 : 0;
    const reducedMotion = ctx.read(SLOT_META, 3) >= 0.5;
    const yaw = ctx.read(SLOT_META, 6);
    const cameraMode = decodeCameraMode(ctx.read(SLOT_META, RS_META_CAMERA_MODE));
    const focusHash = lastFocusHash > 0 ? trackKeyFromHash01(lastFocusHash) : null;

    // Cap camera dt like aircraft motion so hitch frames never whip the follow cam.
    const camDt = clampMotionDt(ctx.dt);
    const out = director.step({
      dt: camDt,
      aspect: ctx.aspect,
      mode,
      cameraMode,
      reducedMotion,
      yaw,
      aircraft: activeAircraft,
      userActive: ctx.userActive,
      userInputSeq: ctx.manualSeq,
      userResetSeq: ctx.resetSeq,
      liveCameraPosition: ctx.currentPosition,
      liveCameraTarget: ctx.currentTarget,
      liveCameraFov: ctx.currentFov,
      focusHash,
      groundSurfaceY: earthGround.sampleSurfaceYAt,
    });

    lastFollowWeight = out.followWeight;
    lastDirectorPhase = out.phase;
    lastFollowedHash = out.followedHash;
    const camPos = out.userYielded ? ctx.currentPosition : out.position;
    applyCameraDependentVisuals(camPos, 0);

    const isClose = out.phase === "follow" || out.phase === "to-follow";
    dropMat.opacity = dampEase(dropMat.opacity, isClose ? 0.16 : 0.34, Math.max(0.016, ctx.dt), 0.6);

    root.userData.cameraState = {
      phase: out.phase,
      followedHash: out.followedHash,
      shotKind: out.shotKind,
      followWeight: out.followWeight,
      userYielded: out.userYielded,
      cooldownRemaining: director.currentCooldownRemaining,
    };
    return {
      yielded: out.userYielded,
      position: out.position,
      target: out.target,
      near: out.near,
      far: out.far ?? 32_000,
      fov: out.fov,
    };
  }

  function updateOverlay(camera: THREE.Camera, container: HTMLElement): void {
    if (spectrum.mesh.visible) return;
    const horizMetres = Math.max(25_000, Math.min(180_000, lastRangeKm * 1000));
    const origin = { lat: lastReceiverLat, lon: lastReceiverLon };
    const acInputs = acInputsScratch;
    acInputs.length = 0;
    let followedCallsign: string | undefined;
    let followedRoute: string | undefined;

    for (const rs of renderedSlots) {
      const liveAc = liveByHash.get(rs.hash);
      const spec = getLiverySpec(liveryIdFromSlot(rs.liverySlot));
      const xM = (rs.x / WORLD_SPAN) * horizMetres;
      const zM = (rs.z / WORLD_SPAN) * horizMetres;
      // Prefer true ADS-B lat/lon; inverse-project only when the live feed has no fix
      // (range-compressed world coords would otherwise skew labels near the radar rim).
      const ll =
        liveAc && Number.isFinite(liveAc.lat) && Number.isFinite(liveAc.lon)
          ? { lat: liveAc.lat, lon: liveAc.lon }
          : localToLatLon(xM, zM, origin);
      const callsign = liveAc?.callsign || `${spec.airlineName.split(" ")[0]!.toUpperCase().slice(0, 3)}${(rs.hash % 899) + 100}`;
      const routeLine = formatRouteLine(liveAc?.originCity, liveAc?.destinationCity);
      const isFollowed = lastFollowedHash !== null && rs.hash === lastFollowedHash;
      if (isFollowed) {
        followedCallsign = callsign;
        followedRoute = routeLine || undefined;
      }
      const registration =
        liveAc?.reg && String(liveAc.reg).trim() ? String(liveAc.reg).trim() : undefined;
      acInputs.push({
        hash: rs.hash,
        callsign,
        airlineName: spec.airlineName,
        aircraftType: liveAc?.aircraftType || spec.defaultType,
        registration,
        hudAccent: spec.hudAccent,
        x: rs.x,
        y: rs.y,
        z: rs.z,
        altFt: rs.altFt,
        gsKt: rs.gsKt,
        heading: rs.heading,
        vertRateFpm: rs.vertRateFpm,
        lat: ll.lat,
        lon: ll.lon,
        squawk: liveAc?.squawk,
        originCity: liveAc?.originCity,
        destinationCity: liveAc?.destinationCity,
        isFollowed,
        opacity: rs.opacity,
      });
    }

    const followingIntent = Boolean(peekAirspaceLocationIntent());
    const locationPending = !locationHudReady && !liveFeed?.locationName && !bootPlace;
    const src: "local" | "virtual" | "sim" = locationPending
      ? "sim"
      : followingIntent
        ? bootPlace?.source ?? liveFeed?.source ?? "virtual"
        : liveFeed?.source ??
          bootPlace?.source ??
          (lastSourceMode === 2 ? "virtual" : lastSourceMode === 1 ? "local" : "sim");
    // Never fall back to the Sydney idle label while location is unresolved.
    // While a Settings/HUD intent is outstanding, prefer bootPlace over a lagging feed.
    const locName = followingIntent
      ? bootPlace?.name || liveFeed?.locationName || ""
      : liveFeed?.locationName ||
        bootPlace?.name ||
        (locationPending ? "" : "Airspace");
    const locTitle = followingIntent
      ? bootPlace?.title || liveFeed?.locationTitle
      : liveFeed?.locationTitle || bootPlace?.title;
    const hudLat = locationPending ? Number.NaN : lastReceiverLat;
    const hudLon = locationPending ? Number.NaN : lastReceiverLon;

    const visiblePlaceIndices = airspaceOverlay.render({
      container,
      camera,
      aircraft: acInputs,
      showAircraftLabels: lastShowAircraft,
      showGroundLabels: lastShowGround,
      isFollowShot: lastDirectorPhase === "follow" || lastDirectorPhase === "to-follow",
      surfaceYAt: earthGround.sampleSurfaceYAt,
      hud: {
        source: src,
        live: liveFeed ? liveFeed.live : lastLiveFlag,
        simulated: liveFeed ? liveFeed.simulated : lastSimFlag,
        locationPending,
        locationName: locName,
        locationTitle: locTitle,
        locationAirport: followingIntent
          ? bootPlace?.airport || liveFeed?.locationAirport
          : liveFeed?.locationAirport || bootPlace?.airport,
        locationIata: followingIntent
          ? bootPlace?.iata || liveFeed?.locationIata
          : liveFeed?.locationIata || bootPlace?.iata,
        locationCity: followingIntent
          ? bootPlace?.city || liveFeed?.locationCity
          : liveFeed?.locationCity || bootPlace?.city,
        locationCountry: followingIntent
          ? bootPlace?.country || liveFeed?.locationCountry
          : liveFeed?.locationCountry || bootPlace?.country,
        lat: hudLat,
        lon: hudLon,
        aircraftCount: renderedSlots.length,
        cameraPhase: lastDirectorPhase,
        followedCallsign,
        followedRoute,
        mode: lastMode === 1 ? "spectrum" : "adsb",
        rangeKm: lastRangeKm,
        bufferDelayMs: lastMotionTelemetry.avgDelayMs,
        bufferJitterMs: lastMotionTelemetry.avgJitterMs,
        bufferTargetMs: lastMotionTelemetry.avgTargetDelayMs,
        bufferSpanMs: lastMotionTelemetry.avgBufferSpanMs,
        interpolatingCount: lastMotionTelemetry.interpolatingCount,
      },
    });

    // Update 3D vertical stalks + glowing terrain base pins strictly for visible decluttered places!
    const allPlaces = airspaceOverlay.getPlaces();
    let si = 0;
    let pinCount = 0;
    if (lastMode === 0 && lastShowGround && visiblePlaceIndices.length > 0) {
      for (const idx of visiblePlaceIndices) {
        if (pinCount >= MAX_STALKS) break;
        const p = allPlaces[idx];
        if (!p) continue;
        const gy = earthGround.sampleSurfaceYAt(p.worldX, p.worldZ);
        const topY = gy + p.stalkHeight;
        stalkVerts[si++] = p.worldX;
        stalkVerts[si++] = gy + 0.6;
        stalkVerts[si++] = p.worldZ;
        stalkVerts[si++] = p.worldX;
        stalkVerts[si++] = topY;
        stalkVerts[si++] = p.worldZ;

        const [nx, ny, nz] = earthCurvatureNormal(p.worldX, p.worldZ);
        surfNorm.set(nx, ny, nz);
        surfQuat.setFromUnitVectors(upVec, surfNorm);

        pos.set(p.worldX, gy + 1.1, p.worldZ);
        scale.setScalar(p.kind === "airport" || p.kind === "city" ? 1.15 : 0.85);
        m.compose(pos, surfQuat, scale);
        pinBases.setMatrixAt(pinCount, m);

        pos.set(p.worldX, gy + 0.8, p.worldZ);
        scale.setScalar(p.kind === "airport" ? 1.35 : 1.0);
        m.compose(pos, surfQuat, scale);
        pinHalos.setMatrixAt(pinCount, m);
        pinCount++;
      }
    }
    stalkGeo.setDrawRange(0, pinCount * 2);
    stalkGeo.attributes.position!.needsUpdate = true;
    pinBases.count = pinCount;
    pinBases.instanceMatrix.needsUpdate = true;
    pinHalos.count = pinCount;
    pinHalos.instanceMatrix.needsUpdate = true;
  }

  function resetCamera(): void {
    director.reset();
  }

  function dispose(): void {
    spectrum.dispose();
    airspaceOverlay.dispose();
    pool.dispose();
    weatherSky.dispose();
    earthGround.dispose();
    overlays.dispose();
    stalkGeo.dispose();
    stalkMat.dispose();
    pinGeo.dispose();
    pinMat.dispose();
    pinHaloGeo.dispose();
    pinHaloMat.dispose();
    ridgeGeo.dispose();
    ridgeMat.dispose();
    trailGeo.dispose();
    trailMat.dispose();
    trailTex.dispose();
    dropGeo.dispose();
    dropMat.dispose();
    groundRingGeo.dispose();
    groundRingMat.dispose();
  }

  root.userData.onSlots = update;
  root.userData.cameraPose = cameraPose;
  root.userData.updateOverlay = updateOverlay;
  root.userData.setLiveFeed = setLiveFeed;
  root.userData.resetCamera = resetCamera;
  root.userData.dispose = dispose;

  return { root, update, dispose };
}

/** Fallback static overview pose (used by tests and before scenery mounts). */
export function rtlSdrStagePose(read: SlotReader, viewAspect?: number): {
  position: [number, number, number];
  target: [number, number, number];
  near: number;
  far?: number;
  fov?: number;
} {
  const aspect =
    viewAspect !== undefined && Number.isFinite(viewAspect) && viewAspect > 0.1 ? viewAspect : 16 / 9;
  const mode = read(SLOT_META, 0) >= 0.5 ? 1 : 0;
  const yaw = read(SLOT_META, 6);
  const pose = computeOverviewPose(yaw, aspect, [], mode);
  return {
    position: pose.position,
    target: pose.target,
    near: pose.near,
    far: 32_000,
    fov: pose.fov,
  };
}
