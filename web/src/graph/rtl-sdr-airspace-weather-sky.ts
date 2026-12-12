import * as THREE from "three";
import {
  isPrecipCode,
  isStormCode,
  type ParsedWeatherMeta,
} from "../../../plugins/sdk/rtl-sdr-airspace-weather-meta";

const SKY_V = `
varying vec3 vWorld;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vWorld = (modelMatrix * vec4(position, 1.0)).xyz;
  gl_Position = projectionMatrix * mv;
}`;

const SKY_F = `
uniform vec3 uZenith;
uniform vec3 uHorizon;
uniform vec3 uSunDir;
uniform float uSunStrength;
uniform float uCloud;
uniform float uHaze;
uniform float uStormFlash;
uniform float uTime;
varying vec3 vWorld;
float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1,311.7)))*43758.5453); }
void main() {
  vec3 dir = normalize(vWorld);
  float h = clamp(dir.y * 0.5 + 0.5, 0.0, 1.0);
  vec3 col = mix(uHorizon, uZenith, pow(h, 0.72));
  float sun = max(0.0, dot(dir, normalize(uSunDir)));
  float disc = smoothstep(0.9975, 0.9995, sun) * uSunStrength;
  col += vec3(1.0, 0.92, 0.75) * disc * 2.2;
  float cloudL = smoothstep(0.15, 0.85, h) * uCloud;
  float n = hash(dir.xz * 40.0 + uTime * 0.02);
  col = mix(col, col * 0.72 + vec3(0.75), cloudL * (0.45 + n * 0.25));
  col = mix(col, uHorizon, uHaze * (1.0 - h) * 0.65);
  col += vec3(0.85, 0.9, 1.0) * uStormFlash * 0.35;
  gl_FragColor = vec4(col, 1.0);
}`;

const CLOUD_V = `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

const CLOUD_F = `
uniform float uCloud;
uniform float uTime;
uniform float uWind;
varying vec2 vUv;
float hash(vec2 p){ return fract(sin(dot(p, vec2(41.0, 289.0)))*45758.5453); }
void main() {
  vec2 uv = vUv * 3.0 + vec2(uTime * 0.01 * uWind, uTime * 0.006);
  float n = 0.0;
  for(int i=0;i<3;i++){
    float f = float(i+1);
    n += hash(floor(uv*f)) / f;
  }
  n /= 1.83;
  float a = smoothstep(0.42, 0.78, n) * uCloud * 0.55;
  if(a < 0.02) discard;
  gl_FragColor = vec4(0.92, 0.94, 0.98, a);
}`;

function damp(cur: number, tgt: number, dt: number, tau: number): number {
  const a = 1 - Math.exp(-dt / Math.max(0.001, tau));
  return cur + (tgt - cur) * a;
}

function smoothColor(cur: THREE.Color, tgt: THREE.Color, dt: number): void {
  cur.r = damp(cur.r, tgt.r, dt, 2.8);
  cur.g = damp(cur.g, tgt.g, dt, 2.8);
  cur.b = damp(cur.b, tgt.b, dt, 2.8);
}

export type WeatherSkyScenery = {
  root: THREE.Group;
  fog: THREE.FogExp2;
  update(weather: ParsedWeatherMeta, dt: number, reducedMotion: boolean, packClock: number): void;
  dispose(): void;
};

export function createWeatherSkyScenery(): WeatherSkyScenery {
  const root = new THREE.Group();
  root.name = "rtl-weather-sky";

  const skyGeo = new THREE.SphereGeometry(4200, 48, 32);
  const skyUni = {
    uZenith: { value: new THREE.Color(0x1a4a8a) },
    uHorizon: { value: new THREE.Color(0x8cb8e8) },
    uSunDir: { value: new THREE.Vector3(0.4, 0.65, 0.2) },
    uSunStrength: { value: 1.0 },
    uCloud: { value: 0.2 },
    uHaze: { value: 0.15 },
    uStormFlash: { value: 0 },
    uTime: { value: 0 },
  };
  const skyMat = new THREE.ShaderMaterial({
    vertexShader: SKY_V,
    fragmentShader: SKY_F,
    uniforms: skyUni,
    side: THREE.BackSide,
    depthWrite: false,
  });
  const sky = new THREE.Mesh(skyGeo, skyMat);
  root.add(sky);

  const cloudGeo = new THREE.SphereGeometry(3600, 32, 16, 0, Math.PI * 2, 0, Math.PI * 0.42);
  const cloudUni = {
    uCloud: { value: 0.2 },
    uTime: { value: 0 },
    uWind: { value: 0.2 },
  };
  const cloudMat = new THREE.ShaderMaterial({
    vertexShader: CLOUD_V,
    fragmentShader: CLOUD_F,
    uniforms: cloudUni,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const clouds = new THREE.Mesh(cloudGeo, cloudMat);
  clouds.position.y = 200;
  root.add(clouds);

  const starCount = 420;
  const starPos = new Float32Array(starCount * 3);
  for (let i = 0; i < starCount; i++) {
    const u = Math.random();
    const v = Math.random() * 0.55 + 0.45;
    const theta = 2 * Math.PI * u;
    const phi = Math.acos(1 - v);
    const r = 4000;
    starPos[i * 3] = r * Math.sin(phi) * Math.cos(theta);
    starPos[i * 3 + 1] = r * Math.cos(phi);
    starPos[i * 3 + 2] = r * Math.sin(phi) * Math.sin(theta);
  }
  const starGeo = new THREE.BufferGeometry();
  starGeo.setAttribute("position", new THREE.BufferAttribute(starPos, 3));
  const stars = new THREE.Points(
    starGeo,
    new THREE.PointsMaterial({ color: 0xdde8ff, size: 2.2, transparent: true, opacity: 0 }),
  );
  root.add(stars);

  const rainMax = 600;
  const rainVerts = new Float32Array(rainMax * 2 * 3);
  const rainGeo = new THREE.BufferGeometry();
  rainGeo.setAttribute("position", new THREE.BufferAttribute(rainVerts, 3));
  const rainMat = new THREE.LineBasicMaterial({
    color: 0xa8c8e8,
    transparent: true,
    opacity: 0,
    depthWrite: false,
  });
  const rain = new THREE.LineSegments(rainGeo, rainMat);
  root.add(rain);

  const zenT = new THREE.Color();
  const horT = new THREE.Color();
  let stormAcc = 0;
  let flash = 0;

  const key = new THREE.DirectionalLight(0xfff4e8, 1.2);
  key.position.set(420, 1100, 380);
  const fill = new THREE.DirectionalLight(0x557799, 0.55);
  fill.position.set(-520, 280, -460);
  const rim = new THREE.DirectionalLight(0x88b8e8, 0.35);
  rim.position.set(0, 200, -800);
  const hemi = new THREE.HemisphereLight(0xa8c8f0, 0x141c28, 0.55);
  root.add(hemi, key, fill, rim);

  function palette(w: ParsedWeatherMeta): void {
    const el = w.solarElevationDeg;
  const cloud = w.cloudCover / 100;
    const storm = isStormCode(w.weatherCode);
    const overcast = cloud > 0.65 || w.weatherCode === 3;
    if (el < -8) {
      zenT.setRGB(0.03, 0.05, 0.12);
      horT.setRGB(0.06, 0.08, 0.14);
    } else if (el < 6) {
      zenT.setRGB(0.25, 0.2, 0.45);
      horT.setRGB(0.95, 0.55, 0.32);
    } else if (overcast || storm) {
      zenT.setRGB(0.32, 0.38, 0.48);
      horT.setRGB(0.52, 0.56, 0.6);
    } else {
      zenT.setRGB(0.05, 0.28, 0.62);
      horT.setRGB(0.55, 0.78, 0.95);
    }
    if (storm) {
      zenT.multiplyScalar(0.75);
      horT.multiplyScalar(0.82);
    }
    const az = ((w.receiverLon + 151) * 0.02 + 0.4) % (Math.PI * 2);
    const elR = Math.max(-0.15, Math.sin((el * Math.PI) / 180));
    skyUni.uSunDir.value.set(Math.cos(az) * 0.6, elR, Math.sin(az) * 0.6);
    skyUni.uSunStrength.value = el > -10 ? Math.min(1.3, 0.35 + el / 35) : 0;
    skyUni.uCloud.value = cloud;
    skyUni.uHaze.value = isPrecipCode(w.weatherCode) ? 0.55 : overcast ? 0.38 : 0.12 + cloud * 0.25;
    cloudUni.uCloud.value = cloud;
    cloudUni.uWind.value = Math.min(1, w.windSpeedKmh / 45);
    stars.material.opacity = el < -4 ? 0.65 * (1 - cloud * 0.8) : 0;
    const sunWarm = el > -4 && el < 18 ? 1.1 : 0.85;
    key.color.setRGB(1.0 * sunWarm, 0.95 * sunWarm, 0.88);
    key.intensity = damp(key.intensity, el > 0 ? 1.45 : 0.35, 0.05, 1.2);
    hemi.intensity = damp(hemi.intensity, 0.45 + cloud * 0.25, 0.05, 1.2);
    fog.color.set(horT);
    fog.density = damp(fog.density, skyUni.uHaze.value * 0.00035 + (isPrecipCode(w.weatherCode) ? 0.00025 : 0), 0.05, 2.5);
  }

  const fog = new THREE.FogExp2(0x9ab8d0, 0.00022);

  function updateRain(w: ParsedWeatherMeta, clock: number, reduced: boolean): void {
    const on = w.precipMm > 0.02 || isPrecipCode(w.weatherCode);
    rainMat.opacity = on ? 0.35 : 0;
    if (!on) {
      rainGeo.setDrawRange(0, 0);
      return;
    }
    let vi = 0;
    const n = reduced ? 160 : rainMax;
    for (let i = 0; i < n; i++) {
      const x = (hash01(i * 1.7) - 0.5) * 1600;
      const z = (hash01(i * 2.3) - 0.5) * 1600;
      const y0 = 400 + hash01(i) * 800;
      const len = 18 + hash01(i * 0.5) * 24;
      const phase = (clock * (2 + w.windSpeedKmh * 0.04) + i) % 1;
      const y = y0 - phase * 120;
      rainVerts[vi++] = x;
      rainVerts[vi++] = y;
      rainVerts[vi++] = z;
      rainVerts[vi++] = x;
      rainVerts[vi++] = y - len;
      rainVerts[vi++] = z;
    }
    rainGeo.attributes.position!.needsUpdate = true;
    rainGeo.setDrawRange(0, n * 2);
  }

  function hash01(x: number): number {
    return fract(Math.sin(x * 12.9898) * 43758.5453);
  }
  function fract(x: number): number {
    return x - Math.floor(x);
  }

  function update(weather: ParsedWeatherMeta, dt: number, reducedMotion: boolean, packClock: number): void {
    palette(weather);
    smoothColor(skyUni.uZenith.value, zenT, dt);
    smoothColor(skyUni.uHorizon.value, horT, dt);
    skyUni.uTime.value = packClock;
    cloudUni.uTime.value = reducedMotion ? 0 : packClock;
    if (isStormCode(weather.weatherCode)) {
      stormAcc += dt;
      if (stormAcc > 4.5 + (weather.stormPhase % 3)) {
        flash = 1;
        stormAcc = 0;
      }
    }
    flash = damp(flash, 0, dt, 0.35);
    skyUni.uStormFlash.value = flash;
    updateRain(weather, packClock, reducedMotion);
  }

  function dispose(): void {
    skyGeo.dispose();
    skyMat.dispose();
    cloudGeo.dispose();
    cloudMat.dispose();
    starGeo.dispose();
    (stars.material as THREE.Material).dispose();
    rainGeo.dispose();
    rainMat.dispose();
  }

  return { root, fog, update, dispose };
}