import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { RS_HORIZ_METRES, RS_WORLD_SPAN } from "../../../plugins/sdk/rtl-sdr-airspace-geo";
import { mockPartial } from "../../test-support/mock-partial";
import {
  aerialFogDensity,
  aerialHazeStrength,
  attachAerialPerspective,
  capturePlaneBaseXZ,
  configureSatelliteTexture,
  createAerialPerspectiveUniforms,
  decodeTerrariumElevationM,
  detectMaxAnisotropy,
  displaceTerrainPlane,
  encodeTerrariumRgb,
  elevationMetresToWorldRelief,
  latLonOffsetToWorldXZ,
  localMetresToWorldXZ,
  makeTerrariumCanvas,
  northOffsetWorldZ,
  sampleHeightfieldWorld,
  worldXZToLatLon,
  worldXZToLocalMetres,
} from "./rtl-sdr-airspace-terrain";

describe("rtl-sdr-airspace terrain helpers", () => {
  it("decodes Terrarium RGB to elevation metres with sea clamped at 0", () => {
    // Sea / below-sea encodings must not raise the mesh above y=0 relief.
    expect(decodeTerrariumElevationM(0, 0, 0)).toBe(0);
    const [r0, g0, b0] = encodeTerrariumRgb(0);
    expect(decodeTerrariumElevationM(r0, g0, b0)).toBeCloseTo(0, 5);
    const [r, g, b] = encodeTerrariumRgb(327.5);
    expect(decodeTerrariumElevationM(r, g, b)).toBeCloseTo(327.5, 1);
    // Raw below-sea Terrarium value (−10 m) clamps to 0 for land mesh relief.
    expect(decodeTerrariumElevationM(127, 246, 0)).toBe(0);
  });

  it("maps local East/South metres onto +X East / +Z South (North = −Z)", () => {
    const east = localMetresToWorldXZ(10_000, 0);
    expect(east.x).toBeGreaterThan(0);
    expect(east.z).toBeCloseTo(0, 6);

    const south = localMetresToWorldXZ(0, 10_000);
    expect(south.x).toBeCloseTo(0, 6);
    expect(south.z).toBeGreaterThan(0);

    const west = localMetresToWorldXZ(-10_000, 0);
    expect(west.x).toBeLessThan(0);

    expect(northOffsetWorldZ(10_000)).toBeLessThan(0);
    expect(northOffsetWorldZ(10_000)).toBeCloseTo(-localMetresToWorldXZ(0, 10_000).z, 6);

    const back = worldXZToLocalMetres(east.x, south.z);
    expect(back.eastM).toBeCloseTo(10_000, 4);
    expect(back.southM).toBeCloseTo(10_000, 4);
  });

  it("aligns lat/lon offsets with the verified compass frame around Sydney", () => {
    const origin = { lat: -33.874, lon: 151.206 };
    // Point due east of receiver → +X
    const east = latLonOffsetToWorldXZ(origin.lat, origin.lon + 0.1, origin);
    expect(east.x).toBeGreaterThan(0);
    expect(Math.abs(east.z)).toBeLessThan(Math.abs(east.x) * 0.05);

    // Point due south → +Z
    const south = latLonOffsetToWorldXZ(origin.lat - 0.1, origin.lon, origin);
    expect(south.z).toBeGreaterThan(0);
    expect(Math.abs(south.x)).toBeLessThan(Math.abs(south.z) * 0.05);

    // Point due north → −Z
    const north = latLonOffsetToWorldXZ(origin.lat + 0.1, origin.lon, origin);
    expect(north.z).toBeLessThan(0);

    const round = worldXZToLatLon(east.x, east.z, origin);
    expect(round.lat).toBeCloseTo(origin.lat, 3);
    expect(round.lon).toBeCloseTo(origin.lon + 0.1, 3);
  });

  it("displaces a plane by DEM heights, recomputes normals, and cleans up on rebuild", () => {
    const spanWorld = RS_WORLD_SPAN;
    const geo = new THREE.PlaneGeometry(spanWorld, spanWorld, 8, 8);
    geo.rotateX(-Math.PI / 2);
    const base = capturePlaneBaseXZ(geo);

    // happy-dom often lacks a working 2d context — build Terrarium RGBA directly.
    const w = 16;
    const h = 16;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let v = 0; v < h; v++) {
      for (let u = 0; u < w; u++) {
        const [r, g, b] = encodeTerrariumRgb(400 + 200 * (u / (w - 1)) + 100 * (v / (h - 1)));
        const i = (v * w + u) * 4;
        rgba[i] = r;
        rgba[i + 1] = g;
        rgba[i + 2] = b;
        rgba[i + 3] = 255;
      }
    }
    // Still exercise the canvas helper when a 2d context exists.
    void makeTerrariumCanvas(4, 4, () => 120);

    const elevFn = (wx: number, wz: number) => sampleHeightfieldWorld(rgba, w, h, wx, wz, spanWorld);
    displaceTerrainPlane(geo, { baseXZ: base, horizScale: 1, elevFn });

    const pos = geo.attributes.position as THREE.BufferAttribute;
    let maxY = -Infinity;
    let minY = Infinity;
    for (let i = 0; i < pos.count; i++) {
      maxY = Math.max(maxY, pos.getY(i));
      minY = Math.min(minY, pos.getY(i));
    }
    expect(maxY).toBeGreaterThan(elevationMetresToWorldRelief(400) * 0.5);
    expect(minY).toBeLessThan(5);

    const normals = geo.attributes.normal as THREE.BufferAttribute;
    expect(normals).toBeTruthy();
    expect(normals.count).toBe(pos.count);

    // Flat rebuild (location change / dispose path) restores curvature-only surface.
    displaceTerrainPlane(geo, { baseXZ: base, horizScale: 1 });
    let flatMax = -Infinity;
    for (let i = 0; i < pos.count; i++) flatMax = Math.max(flatMax, pos.getY(i));
    expect(flatMax).toBeLessThanOrEqual(0.01);

    geo.dispose();
  });

  it("does not double-taper when blending untapered inner samples (rimStart >= 1)", () => {
    const spanWorld = 800;
    const rgba = new Uint8ClampedArray(4 * 4 * 4);
    for (let i = 0; i < rgba.length; i += 4) {
      const [r, g, b] = encodeTerrariumRgb(500);
      rgba[i] = r;
      rgba[i + 1] = g;
      rgba[i + 2] = b;
      rgba[i + 3] = 255;
    }
    const full = elevationMetresToWorldRelief(500);
    // At 94% of half-span with rimStart=1, height stays full (blend applies the only fade).
    const nearRim = sampleHeightfieldWorld(rgba, 4, 4, spanWorld * 0.47, 0, spanWorld, 1);
    expect(nearRim).toBeCloseTo(full, 5);
    // With rimStart=0.88 the same point would already be partially tapered.
    const tapered = sampleHeightfieldWorld(rgba, 4, 4, spanWorld * 0.47, 0, spanWorld, 0.88);
    expect(tapered).toBeLessThan(full * 0.9);
  });

  it("configures satellite textures with mipmaps and anisotropy for horizon grazing angles", () => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 8;
    const tex = new THREE.CanvasTexture(canvas);
    const aniso = detectMaxAnisotropy(16);
    configureSatelliteTexture(tex, aniso);
    expect(tex.generateMipmaps).toBe(true);
    expect(tex.minFilter).toBe(THREE.LinearMipmapLinearFilter);
    expect(tex.anisotropy).toBeGreaterThanOrEqual(1);
    expect(tex.anisotropy).toBeLessThanOrEqual(16);
    // World span scale stays consistent with shared geo constants.
    expect(RS_WORLD_SPAN / RS_HORIZ_METRES).toBeCloseTo(0.016, 5);
    tex.dispose();
  });

  it("raises aerial fog density when visibility drops or clouds thicken", () => {
    const clear = aerialFogDensity({
      visibilityM: 25_000,
      cloudCover: 10,
      solarElevationDeg: 40,
    });
    const hazy = aerialFogDensity({
      visibilityM: 6_000,
      cloudCover: 85,
      solarElevationDeg: 40,
      precip: true,
    });
    expect(hazy).toBeGreaterThan(clear);
    expect(clear).toBeGreaterThan(0.00002);
    expect(hazy).toBeLessThan(0.00025);
    expect(aerialHazeStrength(-20, 0.1)).toBeLessThan(aerialHazeStrength(30, 0.8, true));
  });

  it("patches Three MeshStandard opaque_fragment with distance→horizon aerial blend", () => {
    const mat = new THREE.MeshStandardMaterial();
    const uniforms = createAerialPerspectiveUniforms(12_000);
    attachAerialPerspective(mat, uniforms, 0.7);
    const lib = THREE.ShaderLib.physical;
    expect(lib.fragmentShader).toContain("#include <opaque_fragment>");
    expect(lib.fragmentShader).not.toContain("#include <output_fragment>");
    const shader = mockPartial<THREE.WebGLProgramParametersWithUniforms>({
      vertexShader: lib.vertexShader,
      fragmentShader: lib.fragmentShader,
      uniforms: THREE.UniformsUtils.clone(lib.uniforms),
    });
    mat.onBeforeCompile(shader, mockPartial<THREE.WebGLRenderer>({}));
    expect(shader.fragmentShader).toContain("vAerialWorldPos");
    expect(shader.fragmentShader).toContain("mix( outgoingLight, uHorizon");
    expect(shader.fragmentShader).toContain("#include <opaque_fragment>");
    // Replacement must have fired — legacy output_fragment hook would leave the stock shader untouched.
    expect(shader.fragmentShader).toContain("smoothstep( uHazeStart, uHazeEnd, aerialDist )");
    expect(shader.uniforms.uHorizon).toBe(uniforms.uHorizon);
    expect(shader.uniforms.uHazeRingScale?.value).toBeCloseTo(0.7, 5);
    mat.dispose();
  });
});
