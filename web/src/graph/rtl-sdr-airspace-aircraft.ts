import * as THREE from "three";
import {
  AirframeClass,
  getLiverySpec,
  LiveryId,
  liveryIdFromSlot,
  type LiverySpec,
} from "../../../plugins/sdk/rtl-sdr-airspace-livery";

export type AircraftPool = {
  jets: THREE.Group[];
  regionals: THREE.Group[];
  dispose(): void;
};

type AircraftPartRole =
  | "livery"
  | "cabin-windows"
  | "strobe"
  | "beacon"
  | "landing-light"
  | "prop-disc";

const AIRCRAFT_RENDER_ORDER = 5;
const AIRCRAFT_GLOW_RENDER_ORDER = 6;

function stdMat(
  color: string,
  opts?: Partial<THREE.MeshStandardMaterialParameters> & { role?: AircraftPartRole },
): THREE.MeshStandardMaterial {
  const baseCol = new THREE.Color(color);
  const m = new THREE.MeshStandardMaterial({
    color: baseCol,
    metalness: opts?.metalness ?? 0.24,
    roughness: opts?.roughness ?? 0.34,
    emissive: opts?.emissive ?? baseCol.clone(),
    emissiveIntensity: opts?.emissiveIntensity ?? 0.08,
    transparent: true,
    opacity: opts?.opacity ?? 1,
    depthWrite: opts?.depthWrite ?? true,
    depthTest: true,
    side: opts?.side ?? THREE.FrontSide,
  });
  m.userData.role = opts?.role ?? "livery";
  m.userData.baseOpacity = opts?.opacity ?? 1;
  m.userData.baseEmissive = opts?.emissiveIntensity ?? 0.08;
  return m;
}

function addPart(
  parent: THREE.Group,
  geo: THREE.BufferGeometry,
  material: THREE.Material,
  renderOrder = AIRCRAFT_RENDER_ORDER,
): THREE.Mesh {
  const mesh = new THREE.Mesh(geo, material);
  mesh.renderOrder = renderOrder;
  mesh.frustumCulled = false;
  parent.add(mesh);
  return mesh;
}

/**
 * Smooth aerodynamic fuselage built via LatheGeometry around Y, then rotated so nose faces +X
 * and tail faces -X. Gives an authentic radome nose and upswept aft taper with no seam.
 */
function buildFuselageGeometry(
  length: number,
  radius: number,
  radialSegs: number,
): THREE.BufferGeometry {
  const half = length * 0.5;
  // Points are (radius, xAlongAxis) with nose at +half and tail at -half
  const profile: Array<[number, number]> = [
    [0.0, -half],
    [radius * 0.22, -half + length * 0.06],
    [radius * 0.58, -half + length * 0.16],
    [radius * 0.88, -half + length * 0.26],
    [radius * 0.99, -half + length * 0.36],
    [radius, -half + length * 0.45],
    [radius, half - length * 0.25],
    [radius * 0.96, half - length * 0.17],
    [radius * 0.82, half - length * 0.1],
    [radius * 0.56, half - length * 0.045],
    [radius * 0.26, half - length * 0.014],
    [0.0, half],
  ];
  const pts = profile.map(([r, y]) => new THREE.Vector2(r, y));
  const geo = new THREE.LatheGeometry(pts, radialSegs);
  // Rotate Lathe Y-axis onto +X (nose = +X, tail = -X)
  geo.rotateZ(-Math.PI / 2);
  geo.computeVertexNormals();
  return geo;
}

/** Swept tapered wing half extending along +Z (side=1) or -Z (side=-1) with outward normals. */
function buildSweptWingHalf(
  rootFrontX: number,
  rootBackX: number,
  tipFrontX: number,
  tipBackX: number,
  span: number,
  thickness: number,
  side: 1 | -1 = 1,
): THREE.BufferGeometry {
  const shape = new THREE.Shape();
  if (side === 1) {
    shape.moveTo(rootFrontX, 0);
    shape.lineTo(tipFrontX, span);
    shape.lineTo(tipBackX, span);
    shape.lineTo(rootBackX, 0);
  } else {
    shape.moveTo(rootFrontX, 0);
    shape.lineTo(rootBackX, 0);
    shape.lineTo(tipBackX, -span);
    shape.lineTo(tipFrontX, -span);
  }
  shape.closePath();

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: thickness,
    bevelEnabled: true,
    bevelThickness: thickness * 0.35,
    bevelSize: 0.018,
    bevelSegments: 2,
  });
  // ExtrudeGeometry builds in XY with extrusion along +Z; rotate +PI/2 around X so
  // shape Y becomes +Z (starboard span) and extrusion Z becomes -Y (thickness).
  geo.rotateX(Math.PI / 2);
  geo.translate(0, thickness * 0.5, 0);
  geo.computeVertexNormals();
  return geo;
}

/** Swept vertical tail fin in the XY plane centered at Z=0. */
function buildSweptFin(
  rootFrontX: number,
  rootBackX: number,
  tipFrontX: number,
  tipBackX: number,
  height: number,
  thickness: number,
): THREE.BufferGeometry {
  const shape = new THREE.Shape();
  shape.moveTo(rootFrontX, 0);
  shape.lineTo(tipFrontX, height);
  shape.lineTo(tipBackX, height);
  shape.lineTo(rootBackX, 0);
  shape.closePath();

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: thickness,
    bevelEnabled: true,
    bevelThickness: thickness * 0.35,
    bevelSize: 0.015,
    bevelSegments: 2,
  });
  geo.translate(0, 0, -thickness * 0.5);
  geo.computeVertexNormals();
  return geo;
}

function addCabinWindows(
  g: THREE.Group,
  startX: number,
  endX: number,
  y: number,
  halfZ: number,
  windowBandColor: string,
  count: number,
): void {
  const stripLen = Math.abs(startX - endX) + 0.14;
  const midX = (startX + endX) * 0.5;
  const bandMat = stdMat(windowBandColor, {
    roughness: 0.12,
    metalness: 0.65,
    emissive: new THREE.Color(0x0c1420),
    emissiveIntensity: 0.1,
  });
  const winMat = stdMat("#ffe6b8", {
    roughness: 0.15,
    metalness: 0.1,
    emissive: new THREE.Color(0xffdfa8),
    emissiveIntensity: 0.18,
    role: "cabin-windows",
  });
  const dotGeo = new THREE.BoxGeometry(0.055, 0.048, 0.016);
  for (const side of [-1, 1]) {
    const band = addPart(g, new THREE.BoxGeometry(stripLen, 0.072, 0.014), bandMat);
    band.position.set(midX, y, side * halfZ);
    for (let i = 0; i < count; i++) {
      const f = count > 1 ? i / (count - 1) : 0.5;
      const wx = startX + (endX - startX) * f;
      const dot = addPart(g, dotGeo, winMat);
      dot.position.set(wx, y, side * (halfZ + 0.008));
    }
  }
}

function buildJetMesh(spec: LiverySpec): THREE.Group {
  const g = new THREE.Group();
  g.name = `jet-${spec.id}`;

  const fuselageMat = stdMat(spec.fuselage, { metalness: 0.24, roughness: 0.3, emissiveIntensity: 0.1 });
  const bellyMat = stdMat(spec.belly, { metalness: 0.34, roughness: 0.36, emissiveIntensity: 0.08 });
  const tailMat = stdMat(spec.tail, { metalness: 0.18, roughness: 0.32, emissiveIntensity: 0.14 });
  const accentMat = stdMat(spec.accent, { metalness: 0.2, roughness: 0.3, emissiveIntensity: 0.14 });
  const cheatMat = stdMat(spec.cheatline, { metalness: 0.2, roughness: 0.3, emissiveIntensity: 0.14 });
  const engineMat = stdMat(spec.engine, { metalness: 0.42, roughness: 0.28, emissiveIntensity: 0.08 });
  const chromeMat = stdMat("#dce4ee", { metalness: 0.85, roughness: 0.16, emissiveIntensity: 0.06 });
  const darkMetalMat = stdMat("#1a202a", { metalness: 0.72, roughness: 0.3, emissiveIntensity: 0.04 });
  const visorMat = stdMat("#0c1828", {
    metalness: 0.78,
    roughness: 0.08,
    emissive: new THREE.Color(0x16304c),
    emissiveIntensity: 0.22,
  });

  // 1. Contoured main fuselage (length 4.9, radius 0.33)
  addPart(g, buildFuselageGeometry(4.9, 0.33, 20), fuselageMat);

  // 2. Belly livery shell (exact -Y lower half, strictly within constant-radius cabin section)
  const bellyGeo = new THREE.CylinderGeometry(0.338, 0.338, 2.52, 16, 1, false, 0, Math.PI);
  bellyGeo.rotateZ(-Math.PI / 2);
  const belly = addPart(g, bellyGeo, bellyMat);
  belly.position.set(0.05, 0, 0);

  const fairing = addPart(g, new THREE.SphereGeometry(0.36, 12, 10), bellyMat);
  fairing.scale.set(2.4, 0.46, 0.96);
  fairing.position.set(0.05, -0.22, 0);

  // 3. Aft tail-cone livery wrap (cleanly proud of Lathe aft taper, zero coplanar z-fighting)
  const aftBand = addPart(g, new THREE.CylinderGeometry(0.336, 0.178, 1.02, 20), tailMat);
  aftBand.rotation.z = -Math.PI / 2;
  aftBand.position.set(-1.58, 0.0, 0);

  // 4. Curved cockpit windshield visor
  const visor = addPart(
    g,
    new THREE.CylinderGeometry(0.265, 0.285, 0.14, 14, 1, false, -Math.PI * 0.36, Math.PI * 0.72),
    visorMat,
  );
  visor.rotation.y = Math.PI / 2;
  visor.position.set(1.74, 0.135, 0);

  // 5. Bilateral cheatlines + passenger cabin windows
  for (const side of [-1, 1]) {
    const cheat = addPart(g, new THREE.BoxGeometry(2.85, 0.058, 0.018), cheatMat);
    cheat.position.set(0.18, -0.055, side * 0.324);
  }
  addCabinWindows(g, -0.92, 1.32, 0.068, 0.324, spec.windowBand, 13);

  // 6. Swept tapered main wings with subtle +4.5° dihedral and blended accent winglets
  const wingletGeo = buildSweptFin(-0.52, -0.9, -0.78, -1.04, 0.38, 0.042);

  for (const side of [-1, 1] as const) {
    const wingGroup = new THREE.Group();
    wingGroup.position.set(0.08, -0.1, 0);
    wingGroup.rotation.x = side * -0.078; // +4.5 deg dihedral upward on both sides
    addPart(wingGroup, buildSweptWingHalf(0.62, -0.52, -0.52, -0.9, 2.22, 0.058, side), fuselageMat);

    // Wingtip canted blended winglet in livery accent
    const wl = addPart(wingGroup, wingletGeo, accentMat);
    wl.position.set(0, 0.01, side * 2.2);
    wl.rotation.x = side * 0.24;

    // Subtle underwing flap-track fairings
    for (const fz of [0.68, 1.28]) {
      const canoe = addPart(wingGroup, new THREE.BoxGeometry(0.32, 0.055, 0.055), bellyMat);
      canoe.position.set(-0.28 - fz * 0.28, -0.055, side * fz);
    }
    g.add(wingGroup);
  }

  // 7. Swept horizontal tailplanes (stabilizers)
  for (const side of [-1, 1] as const) {
    const stabGroup = new THREE.Group();
    stabGroup.position.set(0, 0.09, 0);
    stabGroup.rotation.x = side * -0.06;
    addPart(stabGroup, buildSweptWingHalf(-1.58, -2.14, -2.06, -2.38, 0.96, 0.042, side), fuselageMat);
    g.add(stabGroup);
  }

  // 8. Swept vertical tail fin in spec.tail + bilateral contrast stripe
  const fin = addPart(g, buildSweptFin(-1.12, -2.22, -1.86, -2.42, 1.16, 0.068), tailMat);
  fin.position.set(0, 0.22, 0);

  const finAccent = addPart(g, buildSweptFin(-1.38, -1.84, -1.96, -2.22, 0.72, 0.082), accentMat);
  finAccent.position.set(0, 0.32, 0);

  // 9. Twin underwing turbofans properly aligned along +X (nose forward)
  for (const side of [-1, 1]) {
    const ez = side * 0.86;
    const ex = 0.22;
    const ey = -0.27;

    // Aerodynamic engine pylon joining nacelle to wing
    const pylon = addPart(g, new THREE.BoxGeometry(0.56, 0.2, 0.075), bellyMat);
    pylon.position.set(ex - 0.08, ey + 0.14, ez);

    // Outer turbofan cowling (aligned along +X via rotation.z = -PI/2)
    const nacelle = addPart(g, new THREE.CylinderGeometry(0.185, 0.205, 0.76, 14), engineMat);
    nacelle.rotation.z = -Math.PI / 2;
    nacelle.position.set(ex, ey, ez);

    // Metallic inlet lip ring facing forward (+X)
    const lip = addPart(g, new THREE.TorusGeometry(0.186, 0.026, 8, 18), chromeMat);
    lip.rotation.y = Math.PI / 2;
    lip.position.set(ex + 0.37, ey, ez);

    // Recessed fan face disc
    const fan = addPart(g, new THREE.CircleGeometry(0.168, 14), darkMetalMat);
    fan.rotation.y = Math.PI / 2;
    fan.position.set(ex + 0.31, ey, ez);

    // Aft exhaust core nozzle tapering cleanly aft (-X)
    const exhaust = addPart(g, new THREE.CylinderGeometry(0.155, 0.105, 0.34, 12), darkMetalMat);
    exhaust.rotation.z = -Math.PI / 2;
    exhaust.position.set(ex - 0.48, ey, ez);
  }

  // 10. Aviation navigation lights (Port = RED -Z, Starboard = GREEN +Z, Tail = WHITE)
  const navRed = addPart(
    g,
    new THREE.SphereGeometry(0.062, 8, 8),
    stdMat("#ff2828", {
      emissive: new THREE.Color(0xff2020),
      emissiveIntensity: 2.0,
      roughness: 0.15,
      depthWrite: false,
    }),
    AIRCRAFT_GLOW_RENDER_ORDER,
  );
  navRed.position.set(-0.62, 0.08, -2.23);

  const navGreen = addPart(
    g,
    new THREE.SphereGeometry(0.062, 8, 8),
    stdMat("#22ff58", {
      emissive: new THREE.Color(0x1cff4c),
      emissiveIntensity: 2.0,
      roughness: 0.15,
      depthWrite: false,
    }),
    AIRCRAFT_GLOW_RENDER_ORDER,
  );
  navGreen.position.set(-0.62, 0.08, 2.23);

  const tailNav = addPart(
    g,
    new THREE.SphereGeometry(0.052, 8, 8),
    stdMat("#f4f8ff", {
      emissive: new THREE.Color(0xeef6ff),
      emissiveIntensity: 1.5,
      roughness: 0.15,
      depthWrite: false,
    }),
    AIRCRAFT_GLOW_RENDER_ORDER,
  );
  tailNav.position.set(-2.45, 0.12, 0);

  // Wingtip + tail white anti-collision strobes
  const strobeMat = stdMat("#ffffff", {
    emissive: new THREE.Color(0xffffff),
    emissiveIntensity: 1.4,
    roughness: 0.1,
    depthWrite: false,
    role: "strobe",
  });
  for (const [sx, sy, sz] of [
    [-0.78, 0.1, -2.24],
    [-0.78, 0.1, 2.24],
    [-2.42, 1.38, 0],
  ] as const) {
    const s = addPart(g, new THREE.SphereGeometry(0.058, 8, 8), strobeMat, AIRCRAFT_GLOW_RENDER_ORDER);
    s.position.set(sx, sy, sz);
  }

  // Dorsal + ventral red anti-collision beacons
  const beaconMat = stdMat("#ff2626", {
    emissive: new THREE.Color(0xff1e1e),
    emissiveIntensity: 1.6,
    roughness: 0.12,
    depthWrite: false,
    role: "beacon",
  });
  const topBeacon = addPart(g, new THREE.SphereGeometry(0.054, 8, 8), beaconMat, AIRCRAFT_GLOW_RENDER_ORDER);
  topBeacon.position.set(0.28, 0.34, 0);
  const botBeacon = addPart(g, new THREE.SphereGeometry(0.054, 8, 8), beaconMat, AIRCRAFT_GLOW_RENDER_ORDER);
  botBeacon.position.set(-0.22, -0.34, 0);

  // Forward wing-root warm landing lights
  const landMat = stdMat("#fff4dc", {
    emissive: new THREE.Color(0xffefc8),
    emissiveIntensity: 1.1,
    roughness: 0.1,
    depthWrite: false,
    role: "landing-light",
  });
  for (const side of [-1, 1]) {
    const lamp = addPart(g, new THREE.SphereGeometry(0.052, 8, 8), landMat, AIRCRAFT_GLOW_RENDER_ORDER);
    lamp.position.set(0.68, -0.1, side * 0.42);
  }

  return g;
}

function buildRegionalMesh(spec: LiverySpec): THREE.Group {
  const g = new THREE.Group();
  g.name = `regional-${spec.id}`;

  const fuselageMat = stdMat(spec.fuselage, { metalness: 0.22, roughness: 0.32, emissiveIntensity: 0.1 });
  const bellyMat = stdMat(spec.belly, { metalness: 0.3, roughness: 0.36, emissiveIntensity: 0.08 });
  const tailMat = stdMat(spec.tail, { metalness: 0.18, roughness: 0.32, emissiveIntensity: 0.14 });
  const accentMat = stdMat(spec.accent, { metalness: 0.24, roughness: 0.28, emissiveIntensity: 0.14 });
  const cheatMat = stdMat(spec.cheatline, { metalness: 0.2, roughness: 0.3, emissiveIntensity: 0.14 });
  const engineMat = stdMat(spec.engine, { metalness: 0.42, roughness: 0.3, emissiveIntensity: 0.08 });
  const chromeMat = stdMat("#dde4ee", { metalness: 0.82, roughness: 0.18, emissiveIntensity: 0.06 });
  const visorMat = stdMat("#0c1828", {
    metalness: 0.78,
    roughness: 0.08,
    emissive: new THREE.Color(0x16304c),
    emissiveIntensity: 0.22,
  });

  // 1. Sleek regional turboprop fuselage (length 3.9, radius 0.265)
  addPart(g, buildFuselageGeometry(3.9, 0.265, 18), fuselageMat);

  // Belly tone (exact -Y lower half, strictly within constant-radius cabin section)
  const bellyGeo = new THREE.CylinderGeometry(0.273, 0.273, 1.92, 14, 1, false, 0, Math.PI);
  bellyGeo.rotateZ(-Math.PI / 2);
  const belly = addPart(g, bellyGeo, bellyMat);
  belly.position.set(0.05, 0, 0);

  // Cockpit visor
  const visor = addPart(
    g,
    new THREE.CylinderGeometry(0.215, 0.23, 0.12, 12, 1, false, -Math.PI * 0.36, Math.PI * 0.72),
    visorMat,
  );
  visor.rotation.y = Math.PI / 2;
  visor.position.set(1.36, 0.11, 0);

  // Bilateral cheatlines + cabin windows
  for (const side of [-1, 1]) {
    const stripe = addPart(g, new THREE.BoxGeometry(2.25, 0.048, 0.016), cheatMat);
    stripe.position.set(0.08, -0.045, side * 0.26);
  }
  addCabinWindows(g, -0.82, 0.98, 0.052, 0.26, spec.windowBand, 9);

  // 2. High-mounted straight/gently tapered regional wing (distinctive Dash-8 / Saab profile)
  for (const side of [-1, 1] as const) {
    const wMesh = addPart(g, buildSweptWingHalf(0.46, -0.34, 0.18, -0.3, 1.96, 0.048, side), fuselageMat);
    wMesh.position.set(0.08, 0.2, 0);
  }

  // 3. Swept vertical fin + high T-tail stabilizer
  const fin = addPart(g, buildSweptFin(-0.98, -1.78, -1.48, -1.94, 0.94, 0.058), tailMat);
  fin.position.set(0, 0.18, 0);

  const finStripe = addPart(g, buildSweptFin(-1.16, -1.48, -1.56, -1.78, 0.58, 0.072), accentMat);
  finStripe.position.set(0, 0.28, 0);

  for (const side of [-1, 1] as const) {
    const sMesh = addPart(g, buildSweptWingHalf(-1.46, -1.86, -1.68, -1.96, 0.82, 0.038, side), tailMat);
    sMesh.position.set(0, 1.08, 0);
  }

  // 4. Underwing twin turboprop nacelles (+X aligned) with spinners & spinning prop discs
  const propMat = stdMat("#cfdbe8", {
    metalness: 0.3,
    roughness: 0.25,
    opacity: 0.34,
    depthWrite: false,
    side: THREE.DoubleSide,
    emissive: new THREE.Color(0x9ab0c8),
    emissiveIntensity: 0.14,
    role: "prop-disc",
  });
  for (const side of [-1, 1]) {
    const ez = side * 0.68;
    const nacelle = addPart(g, new THREE.CylinderGeometry(0.11, 0.125, 0.72, 12), engineMat);
    nacelle.rotation.z = -Math.PI / 2;
    nacelle.position.set(0.12, 0.1, ez);

    const spinner = addPart(g, new THREE.ConeGeometry(0.088, 0.2, 10), chromeMat);
    spinner.rotation.z = -Math.PI / 2;
    spinner.position.set(0.56, 0.1, ez);

    const propDisc = addPart(g, new THREE.CircleGeometry(0.36, 18), propMat, AIRCRAFT_GLOW_RENDER_ORDER);
    propDisc.rotation.y = Math.PI / 2;
    propDisc.position.set(0.5, 0.1, ez);
  }

  // 5. Navigation & anti-collision lights (Port RED -Z, Starboard GREEN +Z)
  const navRed = addPart(
    g,
    new THREE.SphereGeometry(0.052, 8, 8),
    stdMat("#ff2828", { emissive: new THREE.Color(0xff2020), emissiveIntensity: 2.0, depthWrite: false }),
    AIRCRAFT_GLOW_RENDER_ORDER,
  );
  navRed.position.set(0.06, 0.21, -1.96);

  const navGreen = addPart(
    g,
    new THREE.SphereGeometry(0.052, 8, 8),
    stdMat("#22ff58", { emissive: new THREE.Color(0x1cff4c), emissiveIntensity: 2.0, depthWrite: false }),
    AIRCRAFT_GLOW_RENDER_ORDER,
  );
  navGreen.position.set(0.06, 0.21, 1.96);

  const strobeMat = stdMat("#ffffff", {
    emissive: new THREE.Color(0xffffff),
    emissiveIntensity: 1.4,
    depthWrite: false,
    role: "strobe",
  });
  const tailStrobe = addPart(g, new THREE.SphereGeometry(0.05, 8, 8), strobeMat, AIRCRAFT_GLOW_RENDER_ORDER);
  tailStrobe.position.set(-1.94, 1.12, 0);

  const beaconMat = stdMat("#ff2626", {
    emissive: new THREE.Color(0xff1e1e),
    emissiveIntensity: 1.5,
    depthWrite: false,
    role: "beacon",
  });
  const topBeacon = addPart(g, new THREE.SphereGeometry(0.048, 8, 8), beaconMat, AIRCRAFT_GLOW_RENDER_ORDER);
  topBeacon.position.set(-1.55, 1.14, 0);

  return g;
}

const prototypeCache = new Map<string, THREE.Group>();

function prototypeFor(liverySlot: number, airframe: number): THREE.Group {
  const lid = liveryIdFromSlot(liverySlot);
  const key = `${lid}-${airframe >= 0.5 ? 1 : 0}`;
  let p = prototypeCache.get(key);
  if (!p) {
    const spec = getLiverySpec(lid);
    p =
      airframe >= 0.5 || spec.airframe === AirframeClass.Regional
        ? buildRegionalMesh(spec)
        : buildJetMesh(spec);
    prototypeCache.set(key, p);
  }
  return p;
}

export function createAircraftPool(count: number): AircraftPool {
  const jets: THREE.Group[] = [];
  const regionals: THREE.Group[] = [];
  const defaultJetKey = `${LiveryId.Qantas}-0`;
  const defaultRegKey = `${LiveryId.Rex}-1`;
  const defaultJet = prototypeFor(LiveryId.Qantas / 10, 0);
  const defaultReg = prototypeFor(LiveryId.Rex / 10, 1);

  for (let i = 0; i < count; i++) {
    const j = defaultJet.clone(true);
    cloneMaterialRecursive(j);
    j.userData.liveryKey = defaultJetKey;
    j.userData.ownsMaterials = true;
    j.visible = false;
    jets.push(j);

    const r = defaultReg.clone(true);
    cloneMaterialRecursive(r);
    r.userData.liveryKey = defaultRegKey;
    r.userData.ownsMaterials = true;
    r.visible = false;
    regionals.push(r);
  }

  return {
    jets,
    regionals,
    dispose() {
      for (const g of jets) {
        disposeMaterialsOnly(g);
        g.clear();
      }
      for (const g of regionals) {
        disposeMaterialsOnly(g);
        g.clear();
      }
      prototypeCache.forEach((p) => p.traverse((o) => disposeObj(o)));
      prototypeCache.clear();
    },
  };
}

function disposeObj(o: THREE.Object3D): void {
  const m = o as THREE.Mesh;
  if (m.geometry) m.geometry.dispose();
  if (m.material) {
    if (Array.isArray(m.material)) m.material.forEach((x) => x.dispose());
    else m.material.dispose();
  }
}

function disposeMaterialsOnly(root: THREE.Object3D): void {
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || !mesh.material) return;
    if (Array.isArray(mesh.material)) {
      mesh.material.forEach((x) => x.dispose());
    } else {
      mesh.material.dispose();
    }
  });
}

function cloneMaterialRecursive(root: THREE.Object3D): void {
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || !mesh.material) return;
    if (Array.isArray(mesh.material)) {
      mesh.material = mesh.material.map((m) => m.clone());
    } else {
      mesh.material = mesh.material.clone();
    }
  });
}

export function syncAircraftVisual(
  pool: AircraftPool,
  index: number,
  liverySlot: number,
  airframe: number,
): THREE.Group {
  const useRegional = airframe >= 0.5;
  const target = useRegional ? pool.regionals[index]! : pool.jets[index]!;
  const other = useRegional ? pool.jets[index]! : pool.regionals[index]!;
  other.visible = false;

  const key = `${liveryIdFromSlot(liverySlot)}-${useRegional ? 1 : 0}`;
  if (target.userData.liveryKey !== key) {
    const proto = prototypeFor(liverySlot, airframe);
    if (target.userData.ownsMaterials) {
      disposeMaterialsOnly(target);
    }
    target.clear();
    for (const child of proto.children) {
      const cloned = child.clone(true);
      cloneMaterialRecursive(cloned);
      target.add(cloned);
    }
    target.userData.liveryKey = key;
    target.userData.ownsMaterials = true;
  }
  return target;
}

/**
 * Animate aircraft navigation strobes, beacons, cabin window night-glow, and subtle livery
 * shadow-side lift so aircraft read vividly in bright day, twilight, and night skies.
 */
export function updateAircraftLighting(
  aircraft: THREE.Group,
  opacity: number,
  solarElevationDeg: number,
  packClock: number,
  phaseOffset: number,
  reducedMotion: boolean,
): void {
  const nightFactor = Math.max(0, Math.min(1, (8 - solarElevationDeg) / 18));
  // Realistic aviation double-flash white strobe (~1.25 s cycle)
  const strobeCycle = (packClock * 0.8 + phaseOffset) % 1;
  const strobePulse = reducedMotion
    ? 0.9
    : (strobeCycle < 0.06 || (strobeCycle > 0.14 && strobeCycle < 0.2))
      ? 2.8 + nightFactor * 1.4
      : 0.28 + nightFactor * 0.25;
  // Rotating red belly/dorsal beacon (~0.95 Hz sine pulse)
  const beaconPulse = reducedMotion
    ? 1.1
    : 0.35 + 2.1 * Math.pow(0.5 + 0.5 * Math.sin(packClock * 6.0 + phaseOffset * 6.28), 3);

  aircraft.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || !mesh.material || Array.isArray(mesh.material)) return;
    const mat = mesh.material as THREE.MeshStandardMaterial;
    const baseOpacity = (mat.userData.baseOpacity as number | undefined) ?? 1;
    const baseEmissive = (mat.userData.baseEmissive as number | undefined) ?? 0.08;
    const role = mat.userData.role as AircraftPartRole | undefined;

    mat.opacity = baseOpacity * opacity;
    mat.transparent = true;

    if (role === "strobe") {
      mat.emissiveIntensity = strobePulse;
    } else if (role === "beacon") {
      mat.emissiveIntensity = beaconPulse;
    } else if (role === "cabin-windows") {
      mat.emissiveIntensity = 0.12 + nightFactor * 1.45;
    } else if (role === "landing-light") {
      mat.emissiveIntensity = 0.55 + nightFactor * 1.85;
    } else if (role === "prop-disc") {
      if (!reducedMotion) {
        mesh.rotation.x = packClock * 24;
      }
      mat.emissiveIntensity = 0.12 + nightFactor * 0.1;
    } else {
      // Gentle self-lit floor so fuselage & tail liveries stay readable at night and on shadow flank
      mat.emissiveIntensity = baseEmissive * (1 + nightFactor * 1.15);
    }
  });
}
