import * as THREE from "three";
import { devicePxRatioNumber, layoutDevicePxRatio } from "./render-host-device-px-ratio";
import {
  altAzToEnu,
  atmosphericExtinction,
  bvToRgb,
  equatorialToAltAz,
  lunarPosition,
  solarPosition,
  starBrightnessFromMag,
  starSizeFromMag,
  starVisibilityFromSolarElevation,
} from "../../../plugins/sdk/rtl-sdr-airspace-astro";
import { BRIGHT_STAR_CATALOG } from "../../../plugins/sdk/rtl-sdr-airspace-stars";
import {
  isPrecipCode,
  isStormCode,
  type ParsedWeatherMeta,
} from "../../../plugins/sdk/rtl-sdr-airspace-weather-meta";

const SKY_RADIUS = 24_000;
const STAR_RADIUS = 22_000;
const MOON_RADIUS = 21_200;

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
uniform vec3 uMoonDir;
uniform float uMoonStrength;
varying vec3 vWorld;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

float fbm(vec2 p) {
  float v = 0.0;
  float amp = 0.5;
  for (int i = 0; i < 4; i++) {
    v += amp * vnoise(p);
    p *= 2.03;
    amp *= 0.5;
  }
  return v;
}

void main() {
  vec3 dir = normalize(vWorld);
  float elev = clamp(dir.y, -0.45, 1.0);
  float h = clamp(elev, 0.0, 1.0);
  vec3 col = mix(uHorizon, uZenith, pow(h, 0.56));

  // Rayleigh atmospheric limb glow right at Earth's curved horizon line
  float limb = exp(-pow((dir.y + 0.03) * 7.5, 2.0));
  col = mix(col, uHorizon * 1.12 + vec3(0.04, 0.07, 0.11), limb * 0.32);

  // Soft below-horizon Earth-glow blend so steep pitch angles never see a harsh seam
  if (dir.y < -0.02) {
    float below = clamp((-dir.y - 0.02) * 3.2, 0.0, 1.0);
    col = mix(uHorizon, uHorizon * 0.45 + uZenith * 0.18, below);
  }

  vec3 sdir = normalize(uSunDir);
  float sun = max(0.0, dot(dir, sdir));
  // Mie solar glow + crisp solar disc — dusk/dawn tint follows solar altitude (sdir.y)
  float halo = pow(sun, 14.0) * 0.28 * uSunStrength;
  float disc = smoothstep(0.9965, 0.9993, sun) * uSunStrength;
  vec3 sunTint = mix(vec3(1.0, 0.62, 0.34), vec3(1.0, 0.95, 0.84), smoothstep(0.0, 0.35, sdir.y));
  // Horizon warm-up on the sun side (western dusk / eastern dawn)
  float sunSide = max(0.0, dot(normalize(dir.xz), normalize(sdir.xz + 1e-5)));
  float duskGlow = smoothstep(0.15, 0.0, abs(sdir.y)) * smoothstep(-0.12, 0.08, dir.y) * sunSide;
  col += sunTint * (halo + disc * 2.1);
  col = mix(col, sunTint * 0.85 + uHorizon * 0.4, duskGlow * uSunStrength * 0.42);

  // Soft moonlight wash when the sun is down
  if (uMoonStrength > 0.01) {
    vec3 mdir = normalize(uMoonDir);
    float moonDot = max(0.0, dot(dir, mdir));
    col += vec3(0.62, 0.72, 0.92) * pow(moonDot, 40.0) * uMoonStrength * 0.22;
  }

  // Subtle upper-sky wispy cloud veil
  if (dir.y > 0.03 && uCloud > 0.02) {
    vec2 skyUv = dir.xz / (dir.y + 0.38) * 1.45 + vec2(uTime * 0.008, uTime * 0.003);
    float c = fbm(skyUv);
    float mask = smoothstep(0.44 - uCloud * 0.16, 0.78, c) * smoothstep(0.03, 0.24, dir.y) * uCloud;
    vec3 cloudCol = mix(uHorizon * 0.88 + vec3(0.18), vec3(0.96, 0.97, 0.99), clamp(uSunStrength, 0.0, 1.0));
    col = mix(col, cloudCol, mask * 0.52);
  }

  // Horizon atmospheric haze
  float hazeBand = pow(1.0 - h, 2.4);
  col = mix(col, uHorizon, uHaze * hazeBand * 0.68);
  col += vec3(0.86, 0.92, 1.0) * uStormFlash * 0.36;
  gl_FragColor = vec4(col, 1.0);
}`;

const CLOUD_V = `
varying vec2 vUv;
varying float vElev;
void main() {
  vUv = uv;
  vElev = normalize(position).y;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

const CLOUD_F = `
uniform float uCloud;
uniform float uTime;
uniform float uWind;
uniform vec3 uTint;
varying vec2 vUv;
varying float vElev;

float hash21(vec2 p) {
  p = fract(p * vec2(127.1, 311.7));
  p += dot(p, p + 34.53);
  return fract(p.x * p.y);
}

float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

float fbm(vec2 p) {
  float v = 0.0;
  float amp = 0.52;
  for (int i = 0; i < 4; i++) {
    v += amp * vnoise(p);
    p *= 2.05;
    amp *= 0.5;
  }
  return v;
}

void main() {
  vec2 uv = vec2(vUv.x * 8.0, vUv.y * 5.0) + vec2(uTime * 0.012 * (0.3 + uWind), uTime * 0.005);
  float n = fbm(uv);
  float edgeFade = smoothstep(0.05, 0.35, vElev);
  float a = smoothstep(0.50 - uCloud * 0.18, 0.80, n) * uCloud * 0.44 * edgeFade;
  if (a < 0.015) discard;
  vec3 shaded = uTint * (0.86 + 0.18 * n);
  gl_FragColor = vec4(shaded, a);
}`;

const STAR_V = `
attribute float aSize;
attribute vec3 aColor;
attribute float aBright;
uniform float uOpacity;
uniform float uPixelRatio;
varying vec3 vColor;
varying float vBright;
void main() {
  vColor = aColor;
  vBright = aBright;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  float distScale = clamp(220.0 / max(1.0, -mv.z), 0.35, 2.4);
  gl_PointSize = aSize * uPixelRatio * distScale * (0.55 + 0.45 * uOpacity);
}`;

const STAR_F = `
uniform float uOpacity;
varying vec3 vColor;
varying float vBright;
void main() {
  vec2 p = gl_PointCoord * 2.0 - 1.0;
  float r2 = dot(p, p);
  if (r2 > 1.0) discard;
  float core = exp(-r2 * 3.8);
  float a = core * uOpacity * clamp(vBright, 0.0, 2.5);
  if (a < 0.012) discard;
  gl_FragColor = vec4(vColor, a);
}`;

const MOON_V = `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

const MOON_F = `
uniform float uPhase;          // illuminated fraction 0..1
uniform float uLimbAngle;      // radians, bright-limb PA
uniform float uOpacity;
uniform vec3 uLit;
uniform vec3 uEarthshine;
varying vec2 vUv;

void main() {
  vec2 p = vUv * 2.0 - 1.0;
  float r = length(p);
  if (r > 1.0) discard;
  // Soft limb
  float disc = smoothstep(1.0, 0.92, r);
  // Rotate UV so +X faces the bright limb
  float ca = cos(uLimbAngle);
  float sa = sin(uLimbAngle);
  vec2 q = vec2(ca * p.x - sa * p.y, sa * p.x + ca * p.y);
  // Phase terminator: uPhase 0=new, 0.5=quarter, 1=full (light from +X after limb rotate).
  // Orthographic sphere: x + (2p-1)·√(1-y²) ≥ 0 is lit — full is entirely ≥0, new entirely ≤0.
  float term = uPhase * 2.0 - 1.0; // -1..+1
  float terminator = q.x + term * sqrt(max(0.0, 1.0 - q.y * q.y));
  float litMask = smoothstep(-0.035, 0.035, terminator);
  float shade = mix(0.08, 1.0, litMask);
  vec3 col = mix(uEarthshine, uLit, shade);
  // Subtle limb brightening
  col += uLit * 0.12 * smoothstep(0.75, 1.0, r) * litMask;
  float a = disc * uOpacity;
  gl_FragColor = vec4(col, a);
}`;

function damp(cur: number, tgt: number, dt: number, tau: number): number {
  const a = 1 - Math.exp(-Math.max(0, dt) / Math.max(0.001, tau));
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
  skyBrightness(): number;
  horizonColor(): THREE.Color;
  update(weather: ParsedWeatherMeta, dt: number, reducedMotion: boolean, packClock: number): void;
  dispose(): void;
};

export function createWeatherSkyScenery(): WeatherSkyScenery {
  const root = new THREE.Group();
  root.name = "rtl-weather-sky";

  const skyGeo = new THREE.SphereGeometry(SKY_RADIUS, 48, 32);
  const skyUni = {
    uZenith: { value: new THREE.Color(0x164a8c) },
    uHorizon: { value: new THREE.Color(0x8dbce8) },
    uSunDir: { value: new THREE.Vector3(0.45, 0.65, 0.25) },
    uSunStrength: { value: 1.0 },
    uCloud: { value: 0.2 },
    uHaze: { value: 0.15 },
    uStormFlash: { value: 0 },
    uTime: { value: 0 },
    uMoonDir: { value: new THREE.Vector3(0, 1, 0) },
    uMoonStrength: { value: 0 },
  };
  const skyMat = new THREE.ShaderMaterial({
    vertexShader: SKY_V,
    fragmentShader: SKY_F,
    uniforms: skyUni,
    side: THREE.BackSide,
    transparent: true,
    depthWrite: false,
    depthTest: false,
  });
  const sky = new THREE.Mesh(skyGeo, skyMat);
  sky.renderOrder = -3;
  sky.frustumCulled = false;
  root.add(sky);

  const cloudGeo = new THREE.SphereGeometry(19_500, 36, 18, 0, Math.PI * 2, 0, Math.PI * 0.44);
  const cloudUni = {
    uCloud: { value: 0.2 },
    uTime: { value: 0 },
    uWind: { value: 0.2 },
    uTint: { value: new THREE.Color(0xf4f7fc) },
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
  clouds.position.y = 320;
  clouds.renderOrder = 0;
  clouds.frustumCulled = false;
  root.add(clouds);

  // --- Real starfield (single Points + BufferGeometry, no per-frame alloc) ---
  const starCount = BRIGHT_STAR_CATALOG.length;
  const starPos = new Float32Array(starCount * 3);
  const starSize = new Float32Array(starCount);
  const starColor = new Float32Array(starCount * 3);
  const starBright = new Float32Array(starCount);
  // Placeholder positions; refreshed each update from observer lat/lon/time
  for (let i = 0; i < starCount; i++) {
    const s = BRIGHT_STAR_CATALOG[i]!;
    starPos[i * 3] = 0;
    starPos[i * 3 + 1] = STAR_RADIUS;
    starPos[i * 3 + 2] = 0;
    starSize[i] = starSizeFromMag(s.mag, 2.8);
    const [r, g, b] = bvToRgb(s.bv);
    starColor[i * 3] = r;
    starColor[i * 3 + 1] = g;
    starColor[i * 3 + 2] = b;
    starBright[i] = starBrightnessFromMag(s.mag);
  }
  const starGeo = new THREE.BufferGeometry();
  starGeo.setAttribute("position", new THREE.BufferAttribute(starPos, 3));
  starGeo.setAttribute("aSize", new THREE.BufferAttribute(starSize, 1));
  starGeo.setAttribute("aColor", new THREE.BufferAttribute(starColor, 3));
  starGeo.setAttribute("aBright", new THREE.BufferAttribute(starBright, 1));
  const starUni = {
    uOpacity: { value: 0 },
    uPixelRatio: {
      value:
        typeof window !== "undefined" ? Math.min(2, devicePxRatioNumber(layoutDevicePxRatio()) || 1) : 1,
    },
  };
  const starMat = new THREE.ShaderMaterial({
    vertexShader: STAR_V,
    fragmentShader: STAR_F,
    uniforms: starUni,
    transparent: true,
    depthWrite: false,
    depthTest: false,
    blending: THREE.AdditiveBlending,
  });
  const stars = new THREE.Points(starGeo, starMat);
  stars.renderOrder = -2;
  stars.frustumCulled = false;
  root.add(stars);

  // --- Phased moon disc ---
  const moonGeo = new THREE.PlaneGeometry(420, 420);
  const moonUni = {
    uPhase: { value: 0.5 },
    uLimbAngle: { value: 0 },
    uOpacity: { value: 0 },
    uLit: { value: new THREE.Color(0xf2f0e6) },
    uEarthshine: { value: new THREE.Color(0x1a2233) },
  };
  const moonMat = new THREE.ShaderMaterial({
    vertexShader: MOON_V,
    fragmentShader: MOON_F,
    uniforms: moonUni,
    transparent: true,
    depthWrite: false,
    depthTest: false,
    side: THREE.DoubleSide,
  });
  const moon = new THREE.Mesh(moonGeo, moonMat);
  moon.renderOrder = -1;
  moon.frustumCulled = false;
  root.add(moon);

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
  rain.renderOrder = 7;
  rain.frustumCulled = false;
  root.add(rain);

  const zenT = new THREE.Color();
  const horT = new THREE.Color();
  const cloudTintT = new THREE.Color();
  const sunVec = new THREE.Vector3();
  const moonVec = new THREE.Vector3();
  const moonLook = new THREE.Vector3();
  let stormAcc = 0;
  let flash = 0;
  let currentSkyBright = 0.7;
  let lastStarUpdateMs = 0;
  let lastStarLat = NaN;
  let lastStarLon = NaN;

  // High-craft 4-point atmospheric light rig synced to live sun/moon & weather
  const key = new THREE.DirectionalLight(0xfff5e8, 1.95);
  key.position.set(520, 1250, 440);
  const fill = new THREE.DirectionalLight(0x7ca2cc, 0.7);
  fill.position.set(-620, 440, -520);
  const rim = new THREE.DirectionalLight(0xa8ccf4, 0.6);
  rim.position.set(0, 320, -900);
  const hemi = new THREE.HemisphereLight(0xb8d4f8, 0x263448, 0.76);
  const moonLight = new THREE.DirectionalLight(0xc8d6f0, 0);
  moonLight.position.set(0, 800, 0);
  root.add(hemi, key, fill, rim, moonLight);

  // Subtle aerial-perspective fog: crisp over the 50 km basin, gracefully dissolving the 1,000 km horizon
  const fog = new THREE.FogExp2(0x9ab8d0, 0.000055);

  function effectiveSolarElevation(w: ParsedWeatherMeta, trueAlt: number): number {
    // Weather overrides intentionally pin elevation for QA palettes; keep true azimuth.
    return w.weatherOverride === "live" ? trueAlt : w.solarElevationDeg;
  }

  function refreshStars(lat: number, lon: number, when: Date, force: boolean): void {
    const now = when.getTime();
    if (
      !force &&
      now - lastStarUpdateMs < 30_000 &&
      Math.abs(lat - lastStarLat) < 0.05 &&
      Math.abs(lon - lastStarLon) < 0.05
    ) {
      return;
    }
    lastStarUpdateMs = now;
    lastStarLat = lat;
    lastStarLon = lon;
    const posAttr = starGeo.getAttribute("position") as THREE.BufferAttribute;
    const brightAttr = starGeo.getAttribute("aBright") as THREE.BufferAttribute;
    for (let i = 0; i < starCount; i++) {
      const s = BRIGHT_STAR_CATALOG[i]!;
      const { altitudeDeg, azimuthDeg } = equatorialToAltAz(s.raHours, s.decDeg, lat, lon, when);
      if (altitudeDeg < -1.5) {
        // Park below horizon far away so the point is never visible
        starPos[i * 3] = 0;
        starPos[i * 3 + 1] = -STAR_RADIUS;
        starPos[i * 3 + 2] = 0;
        starBright[i] = 0;
      } else {
        const enu = altAzToEnu(altitudeDeg, azimuthDeg);
        starPos[i * 3] = enu.x * STAR_RADIUS;
        starPos[i * 3 + 1] = enu.y * STAR_RADIUS;
        starPos[i * 3 + 2] = enu.z * STAR_RADIUS;
        const ext = atmosphericExtinction(altitudeDeg);
        starBright[i] = starBrightnessFromMag(s.mag) * ext;
      }
    }
    posAttr.needsUpdate = true;
    brightAttr.needsUpdate = true;
  }

  function palette(w: ParsedWeatherMeta, dt: number, when: Date): void {
    const sunTrue = solarPosition(w.receiverLat, w.receiverLon, when);
    const moonTrue = lunarPosition(w.receiverLat, w.receiverLon, when);
    const el = effectiveSolarElevation(w, sunTrue.altitudeDeg);
    const az = sunTrue.azimuthDeg;
    // For overrides, keep true azimuth (E/W correctness) but pin altitude to override.
    const sunDir =
      w.weatherOverride === "live"
        ? sunTrue.dir
        : altAzToEnu(el, az);

    const cloud = Math.max(0, Math.min(1, w.cloudCover / 100));
    const storm = isStormCode(w.weatherCode);
    const overcast = cloud > 0.65 || w.weatherCode === 3;
    const night = el < -8;
    const twilight = !night && el < 8;

    if (night) {
      zenT.setRGB(0.025, 0.045, 0.11);
      horT.setRGB(0.065, 0.095, 0.17);
      cloudTintT.setRGB(0.24, 0.3, 0.42);
      currentSkyBright = 0.12;
    } else if (twilight) {
      const tw = (el + 8) / 16;
      zenT.setRGB(0.14 + tw * 0.12, 0.18 + tw * 0.16, 0.38 + tw * 0.22);
      // Horizon warmth leans toward the sun azimuth (east at dawn, west at dusk)
      horT.setRGB(0.94, 0.52 + tw * 0.18, 0.3 + tw * 0.22);
      cloudTintT.setRGB(0.98, 0.76 + tw * 0.16, 0.62 + tw * 0.26);
      currentSkyBright = 0.36 + tw * 0.3;
    } else if (overcast || storm) {
      zenT.setRGB(0.32, 0.39, 0.49);
      horT.setRGB(0.56, 0.6, 0.65);
      cloudTintT.setRGB(0.84, 0.87, 0.91);
      currentSkyBright = storm ? 0.48 : 0.62;
    } else {
      zenT.setRGB(0.06, 0.3, 0.66);
      horT.setRGB(0.58, 0.8, 0.96);
      cloudTintT.setRGB(0.96, 0.98, 1.0);
      currentSkyBright = 0.85;
    }

    if (storm) {
      zenT.multiplyScalar(0.75);
      horT.multiplyScalar(0.82);
    }

    skyUni.uSunDir.value.set(sunDir.x, sunDir.y, sunDir.z);
    skyUni.uSunStrength.value = el > -10 ? Math.min(1.3, 0.32 + Math.max(0, el + 6) / 36) : 0;
    skyUni.uCloud.value = cloud;
    skyUni.uHaze.value = isPrecipCode(w.weatherCode) ? 0.52 : overcast ? 0.36 : 0.12 + cloud * 0.22;
    cloudUni.uCloud.value = cloud;
    cloudUni.uWind.value = Math.min(1, w.windSpeedKmh / 45);

    // Moon
    moonVec.set(moonTrue.dir.x, moonTrue.dir.y, moonTrue.dir.z);
    skyUni.uMoonDir.value.copy(moonVec);
    const moonAbove = moonTrue.altitudeDeg > 0;
    const moonVis = moonAbove ? Math.min(1, moonTrue.altitudeDeg / 12) * moonTrue.phaseFraction : 0;
    const moonNightBoost = night || twilight ? 1 : 0.15;
    skyUni.uMoonStrength.value = moonVis * moonNightBoost * (1 - cloud * 0.7);

    moon.position.set(moonVec.x * MOON_RADIUS, moonVec.y * MOON_RADIUS, moonVec.z * MOON_RADIUS);
    moonLook.set(0, 0, 0);
    moon.lookAt(moonLook);
    moonUni.uPhase.value = moonTrue.phaseFraction;
    // Bright-limb PA: convert sky PA (east of north) into disc plane rotation.
    // Scene: +X east, +Z south — a PA of 0° (bright limb to north) rotates toward −Z.
    moonUni.uLimbAngle.value = (moonTrue.brightLimbAngleDeg * Math.PI) / 180;
    const moonOpacity =
      moonAbove && el < 6
        ? 0.92 * Math.min(1, (moonTrue.altitudeDeg + 1) / 8) * (0.35 + 0.65 * moonTrue.phaseFraction) * (1 - cloud * 0.55)
        : 0;
    moonUni.uOpacity.value = damp(moonUni.uOpacity.value, moonOpacity, Math.max(0.016, dt), 1.1);

    // Stars — twilight fade from true solar elevation
    const starVis = starVisibilityFromSolarElevation(el) * (1 - cloud * 0.78);
    starUni.uOpacity.value = damp(starUni.uOpacity.value, starVis, Math.max(0.016, dt), 1.4);
    refreshStars(w.receiverLat, w.receiverLon, when, false);

    sunVec.set(sunDir.x, sunDir.y, sunDir.z).normalize();
    const lightY = Math.max(0.38, Math.abs(sunVec.y));
    key.position.set(sunVec.x * 1450, lightY * 1450, sunVec.z * 1450);
    fill.position.set(-sunVec.x * 980, 480, -sunVec.z * 980);
    rim.position.set(-sunVec.z * 1050, 360, sunVec.x * 1050);

    if (moonAbove) {
      moonLight.position.set(moonVec.x * 1200, Math.max(0.2, moonVec.y) * 1200, moonVec.z * 1200);
    }

    const stepDt = Math.max(0.016, dt);
    if (night) {
      key.color.setRGB(0.76, 0.86, 1.0);
      key.intensity = damp(key.intensity, 0.22 + moonVis * 0.55, stepDt, 1.2);
      fill.color.setRGB(0.38, 0.5, 0.72);
      fill.intensity = damp(fill.intensity, 0.42 + moonVis * 0.18, stepDt, 1.2);
      rim.color.setRGB(0.62, 0.78, 1.0);
      rim.intensity = damp(rim.intensity, 0.48, stepDt, 1.2);
      hemi.color.setRGB(0.36, 0.48, 0.72);
      hemi.groundColor.setRGB(0.14, 0.18, 0.26);
      hemi.intensity = damp(hemi.intensity, 0.5 + moonVis * 0.12, stepDt, 1.2);
      moonLight.color.setRGB(0.72, 0.8, 0.95);
      moonLight.intensity = damp(moonLight.intensity, moonVis * 0.55, stepDt, 1.2);
    } else if (twilight) {
      key.color.setRGB(1.0, 0.78, 0.56);
      key.intensity = damp(key.intensity, 1.65, stepDt, 1.2);
      fill.color.setRGB(0.55, 0.64, 0.88);
      fill.intensity = damp(fill.intensity, 0.68, stepDt, 1.2);
      rim.color.setRGB(1.0, 0.82, 0.64);
      rim.intensity = damp(rim.intensity, 0.66, stepDt, 1.2);
      hemi.color.setRGB(0.78, 0.72, 0.88);
      hemi.groundColor.setRGB(0.24, 0.22, 0.26);
      hemi.intensity = damp(hemi.intensity, 0.72, stepDt, 1.2);
      moonLight.intensity = damp(moonLight.intensity, moonVis * 0.2, stepDt, 1.2);
    } else {
      key.color.setRGB(1.0, 0.97, 0.91);
      key.intensity = damp(key.intensity, overcast ? 1.5 : 2.05, stepDt, 1.2);
      fill.color.setRGB(0.64, 0.8, 0.98);
      fill.intensity = damp(fill.intensity, 0.72, stepDt, 1.2);
      rim.color.setRGB(0.86, 0.94, 1.0);
      rim.intensity = damp(rim.intensity, 0.56, stepDt, 1.2);
      hemi.color.setRGB(0.76, 0.88, 1.0);
      hemi.groundColor.setRGB(0.26, 0.34, 0.38);
      hemi.intensity = damp(hemi.intensity, 0.76 + cloud * 0.16, stepDt, 1.2);
      moonLight.intensity = damp(moonLight.intensity, 0, stepDt, 1.2);
    }

    fog.color.copy(skyUni.uHorizon.value);
    const targetFog =
      0.000042 + skyUni.uHaze.value * 0.00012 + (isPrecipCode(w.weatherCode) ? 0.00009 : 0);
    fog.density = damp(fog.density, targetFog, stepDt, 2.2);
  }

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
    // Astronomy uses real UTC wall clock (packClock is scene-local sim time only).
    const when = new Date();
    palette(weather, dt, when);
    smoothColor(skyUni.uZenith.value, zenT, dt);
    smoothColor(skyUni.uHorizon.value, horT, dt);
    smoothColor(cloudUni.uTint.value, cloudTintT, dt);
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
    starMat.dispose();
    moonGeo.dispose();
    moonMat.dispose();
    rainGeo.dispose();
    rainMat.dispose();
  }

  return {
    root,
    fog,
    skyBrightness: () => currentSkyBright,
    horizonColor: () => skyUni.uHorizon.value,
    update,
    dispose,
  };
}
