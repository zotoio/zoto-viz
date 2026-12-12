import * as THREE from "three";
import {
  AirframeClass,
  getLiverySpec,
  LiveryId,
  liveryIdFromSlot,
  type LiverySpec,
} from "../../../plugins/src/rtl-sdr-airspace/frontend/livery";

export type AircraftPool = {
  jets: THREE.Group[];
  regionals: THREE.Group[];
  dispose(): void;
};

function mat(color: string, opts?: Partial<THREE.MeshStandardMaterialParameters>): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({
    color: new THREE.Color(color),
    metalness: opts?.metalness ?? 0.22,
    roughness: opts?.roughness ?? 0.42,
    emissive: opts?.emissive ?? new THREE.Color(0x000000),
    emissiveIntensity: opts?.emissiveIntensity ?? 0,
  });
}

function buildJetMesh(spec: LiverySpec): THREE.Group {
  const g = new THREE.Group();
  g.name = `jet-${spec.id}`;

  const fuselage = new THREE.Mesh(
    new THREE.CylinderGeometry(0.34, 0.38, 3.6, 14, 1),
    mat(spec.fuselage),
  );
  fuselage.rotation.z = Math.PI / 2;
  g.add(fuselage);

  const nose = new THREE.Mesh(new THREE.ConeGeometry(0.34, 0.9, 12), mat(spec.fuselage));
  nose.rotation.z = -Math.PI / 2;
  nose.position.x = 2.2;
  g.add(nose);

  const tailCone = new THREE.Mesh(new THREE.ConeGeometry(0.2, 0.55, 10), mat(spec.fuselage));
  tailCone.rotation.z = Math.PI / 2;
  tailCone.position.x = -2.05;
  g.add(tailCone);

  const visor = new THREE.Mesh(new THREE.BoxGeometry(0.55, 0.14, 0.5), mat(spec.windowBand, { roughness: 0.2 }));
  visor.position.set(1.25, 0.22, 0);
  g.add(visor);

  const wing = new THREE.Mesh(new THREE.BoxGeometry(1.15, 0.06, 2.9), mat(spec.fuselage));
  wing.position.set(0.05, -0.04, 0);
  g.add(wing);

  const wingletL = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.32, 0.06), mat(spec.accent));
  wingletL.position.set(0.2, 0.12, 1.42);
  g.add(wingletL);
  const wingletR = wingletL.clone();
  wingletR.position.z = -1.42;
  g.add(wingletR);

  const stab = new THREE.Mesh(new THREE.BoxGeometry(0.55, 0.05, 1.15), mat(spec.fuselage));
  stab.position.set(-1.65, 0.08, 0);
  g.add(stab);

  const fin = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.75, 0.07), mat(spec.tail));
  fin.position.set(-1.75, 0.45, 0);
  g.add(fin);

  const cheat = new THREE.Mesh(new THREE.BoxGeometry(2.8, 0.04, 0.02), mat(spec.cheatline));
  cheat.position.set(0, -0.18, 0.36);
  g.add(cheat);

  for (const side of [-1, 1]) {
    const pod = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.24, 0.75, 10), mat(spec.engine));
    pod.rotation.x = Math.PI / 2;
    pod.position.set(0.15, -0.28, side * 0.95);
    g.add(pod);
    const intake = new THREE.Mesh(new THREE.TorusGeometry(0.18, 0.03, 8, 16), mat(spec.engine, { metalness: 0.5 }));
    intake.position.set(0.52, -0.28, side * 0.95);
    intake.rotation.y = Math.PI / 2;
    g.add(intake);
  }

  const navR = new THREE.Mesh(
    new THREE.SphereGeometry(0.05, 6, 6),
    mat("#ff3030", { emissive: new THREE.Color(0xff3030), emissiveIntensity: 1.2 }),
  );
  navR.position.set(0.3, 0.02, 1.38);
  g.add(navR);
  const navG = navR.clone();
  (navG.material as THREE.MeshStandardMaterial).color.set(0x30ff50);
  (navG.material as THREE.MeshStandardMaterial).emissive.set(0x30ff50);
  navG.position.z = -1.38;
  g.add(navG);

  const strobe = new THREE.Mesh(
    new THREE.SphereGeometry(0.06, 6, 6),
    mat("#ffffff", { emissive: new THREE.Color(0xffeed0), emissiveIntensity: 0.9 }),
  );
  strobe.position.set(-1.9, 0.72, 0);
  g.add(strobe);

  return g;
}

function buildRegionalMesh(spec: LiverySpec): THREE.Group {
  const g = new THREE.Group();
  g.name = `regional-${spec.id}`;

  const fuselage = new THREE.Mesh(
    new THREE.CylinderGeometry(0.28, 0.3, 2.4, 12, 1),
    mat(spec.fuselage),
  );
  fuselage.rotation.z = Math.PI / 2;
  g.add(fuselage);

  const nose = new THREE.Mesh(new THREE.ConeGeometry(0.28, 0.55, 10), mat(spec.fuselage));
  nose.rotation.z = -Math.PI / 2;
  nose.position.x = 1.45;
  g.add(nose);

  const wing = new THREE.Mesh(new THREE.BoxGeometry(0.85, 0.05, 2.35), mat(spec.fuselage));
  wing.position.set(0.1, -0.02, 0);
  g.add(wing);

  const stab = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.04, 0.85), mat(spec.tail));
  stab.position.set(-1.05, 0.55, 0);
  g.add(stab);

  const fin = new THREE.Mesh(new THREE.BoxGeometry(0.35, 0.55, 0.06), mat(spec.tail));
  fin.position.set(-1.1, 0.78, 0);
  g.add(fin);

  const stripe = new THREE.Mesh(new THREE.BoxGeometry(2.0, 0.03, 0.02), mat(spec.cheatline));
  stripe.position.set(0, -0.1, 0.28);
  g.add(stripe);

  for (const side of [-1, 1]) {
    const pod = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.14, 0.55, 8), mat(spec.engine));
    pod.rotation.x = Math.PI / 2;
    pod.position.set(-0.05, -0.12, side * 0.62);
    g.add(pod);
  }

  return g;
}

const prototypeCache = new Map<string, THREE.Group>();

function prototypeFor(liverySlot: number, airframe: number): THREE.Group {
  const lid = liveryIdFromSlot(liverySlot);
  const key = `${lid}-${airframe}`;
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
  const defaultJet = buildJetMesh(getLiverySpec(LiveryId.Qantas));
  const defaultReg = buildRegionalMesh(getLiverySpec(LiveryId.Rex));

  for (let i = 0; i < count; i++) {
    const j = defaultJet.clone(true);
    j.visible = false;
    jets.push(j);
    const r = defaultReg.clone(true);
    r.visible = false;
    regionals.push(r);
  }

  return {
    jets,
    regionals,
    dispose() {
      for (const g of jets) g.traverse((o) => disposeObj(o));
      for (const g of regionals) g.traverse((o) => disposeObj(o));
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

  const proto = prototypeFor(liverySlot, airframe);
  if (target.userData.liveryKey !== `${liveryIdFromSlot(liverySlot)}-${airframe}`) {
    target.clear();
    for (const child of proto.children) {
      target.add(child.clone(true));
    }
    target.userData.liveryKey = `${liveryIdFromSlot(liverySlot)}-${airframe}`;
  }
  return target;
}