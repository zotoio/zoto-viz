import { describe, expect, it } from "vitest";
import {
  altFtToMetres,
  altFtToSceneMetres,
  altFtToWorldHeight,
  clampHorizRange,
  EARTH_LOD_RINGS,
  earthCurvatureDropWorld,
  earthCurvatureNormal,
  gearClearanceWu,
  geometricHorizonMetres,
  horizRangeOpacity,
  llToLocal,
  localToLatLon,
  metresToWorldUnits,
  metresToWorldY,
  pickEarthZoom,
  RS_EARTH_CURVATURE_EXAGGERATION,
  RS_EARTH_CURV_RADIUS_WORLD,
  RS_EARTH_MEAN_RADIUS_M,
  RS_FT_TO_METRES,
  RS_HORIZ_METRES,
  RS_METRES_PER_WORLD_UNIT,
  RS_VERTICAL_SCALE,
  RS_WORLD_SPAN,
  selectEarthLodZoom,
} from "./rtl-sdr-airspace-geo";

describe("rtl-sdr-airspace curved Earth & altitude calibration", () => {
  it("uses real Earth radius (6371 km) with exaggeration capped at 1.0", () => {
    expect(RS_EARTH_MEAN_RADIUS_M).toBe(6_371_000);
    expect(RS_METRES_PER_WORLD_UNIT).toBeCloseTo(62.5, 8);
    expect(RS_EARTH_CURVATURE_EXAGGERATION).toBeLessThanOrEqual(1);
    expect(RS_EARTH_CURV_RADIUS_WORLD).toBeCloseTo(RS_EARTH_MEAN_RADIUS_M / RS_METRES_PER_WORLD_UNIT, 6);
    // ≈ 101_936 wu — not the old ~28_000 exaggerated bowl
    expect(RS_EARTH_CURV_RADIUS_WORLD).toBeGreaterThan(100_000);
  });

  it("matches the R=6371 km parabolic drop −r²/(2R) in world units", () => {
    expect(earthCurvatureDropWorld(0, 0)).toBe(0);
    // 50 km = 800 wu at the shared metres-per-wu scale
    const drop50km = earthCurvatureDropWorld(800, 0);
    const expected50 = -(800 * 800) / (2 * RS_EARTH_CURV_RADIUS_WORLD);
    expect(drop50km).toBeCloseTo(expected50, 8);
    expect(drop50km).toBeCloseTo(-3.139, 2);
    // Subtle only — almost flat from aircraft altitudes (old exaggerated drop was ~−11.4)
    expect(Math.abs(drop50km)).toBeLessThan(4);

    const d500 = earthCurvatureDropWorld(500, 0);
    const d1500 = earthCurvatureDropWorld(1500, 0);
    const d6000 = earthCurvatureDropWorld(6000, 0);
    expect(d500).toBeLessThan(0);
    expect(d1500).toBeLessThan(d500);
    expect(d6000).toBeLessThan(d1500);
    // Exact geometry check at an arbitrary offset
    expect(earthCurvatureDropWorld(2400, 0)).toBeCloseTo(-(2400 * 2400) / (2 * RS_EARTH_CURV_RADIUS_WORLD), 10);
    // Radially symmetric
    expect(earthCurvatureDropWorld(800, 600)).toBeCloseTo(earthCurvatureDropWorld(1000, 0), 6);

    const [nx0, ny0, nz0] = earthCurvatureNormal(0, 0);
    expect(nx0).toBeCloseTo(0, 6);
    expect(ny0).toBeCloseTo(1, 6);
    expect(nz0).toBeCloseTo(0, 6);

    const [nx1, ny1, nz1] = earthCurvatureNormal(2400, -1200);
    expect(Math.hypot(nx1, ny1, nz1)).toBeCloseTo(1, 6);
    expect(nx1).toBeGreaterThan(0);
    expect(nz1).toBeLessThan(0);
    expect(ny1).toBeGreaterThan(0.8);
  });

  it("sizes geometric horizon distance from eye height on a 6371 km sphere", () => {
    const hCruise = geometricHorizonMetres(10_000);
    // sqrt(2·R·h) ≈ 357 km at FL330-ish
    expect(hCruise / 1000).toBeCloseTo(357.0, 0);
    expect(geometricHorizonMetres(0)).toBe(0);
  });

  it("round-trips llToLocal and localToLatLon accurately across global hubs", () => {
    const hubs = [
      { lat: -33.874, lon: 151.206 },
      { lat: 51.47, lon: -0.4543 },
      { lat: 35.5494, lon: 139.7798 },
      { lat: 40.6413, lon: -73.7781 },
    ];
    for (const origin of hubs) {
      const targetLat = origin.lat + 0.18;
      const targetLon = origin.lon - 0.24;
      const [xM, , zM] = llToLocal(targetLat, targetLon, origin);
      const back = localToLatLon(xM, zM, origin);
      expect(back.lat).toBeCloseTo(targetLat, 4);
      expect(back.lon).toBeCloseTo(targetLon, 4);
    }
  });

  it("maps altitude with true feet→metres and the shared terrain vertical scale", () => {
    expect(RS_FT_TO_METRES).toBeCloseTo(0.3048, 6);
    expect(RS_VERTICAL_SCALE).toBeCloseTo(0.85, 5);

    expect(altFtToMetres(0)).toBe(0);
    expect(altFtToMetres(36000)).toBeCloseTo(36000 * 0.3048, 6);

    const h3200 = altFtToWorldHeight(3200);
    const h11500 = altFtToWorldHeight(11500);
    const h24000 = altFtToWorldHeight(24000);
    const h36000 = altFtToWorldHeight(36000);
    const h41000 = altFtToWorldHeight(41000);

    expect(h3200).toBeLessThan(h11500);
    expect(h11500).toBeLessThan(h24000);
    expect(h24000).toBeLessThan(h36000);
    expect(h36000).toBeLessThan(h41000);

    // Exact shared mapping: metres × (span/horiz) × vertical scale.
    const expected360 = (36000 * RS_FT_TO_METRES * RS_WORLD_SPAN) / RS_HORIZ_METRES * RS_VERTICAL_SCALE;
    expect(h36000).toBeCloseTo(expected360, 6);
    expect(h36000).toBeCloseTo(metresToWorldY(36000 * RS_FT_TO_METRES), 6);

    // Scene metres helper is geometric × vertical scale (for packers).
    expect(altFtToSceneMetres(36000)).toBeCloseTo(36000 * RS_FT_TO_METRES * RS_VERTICAL_SCALE, 6);

    // Gear clearance is unscaled physical metres in world units.
    expect(gearClearanceWu()).toBeCloseTo(metresToWorldUnits(1.8), 6);
    expect(gearClearanceWu()).toBeCloseTo(1.8 / RS_METRES_PER_WORLD_UNIT, 6);
  });

  it("selects LOD ring zooms z13 / z11 / z9 / z6 around Sydney within tile budgets", () => {
    const zNear = selectEarthLodZoom(-33.874, "near");
    const zMid = selectEarthLodZoom(-33.874, "mid");
    const zFar = selectEarthLodZoom(-33.874, "far");
    const zSkirt = selectEarthLodZoom(-33.874, "skirt");
    expect(zNear).toBe(13);
    expect(zMid).toBe(11);
    expect(zFar).toBe(9);
    expect(zSkirt).toBe(6);
    expect(zNear).toBeGreaterThan(zMid);
    expect(zMid).toBeGreaterThan(zFar);
    expect(zFar).toBeGreaterThan(zSkirt);
    expect(EARTH_LOD_RINGS.near.targetZoom).toBe(13);
    expect(EARTH_LOD_RINGS.mid.targetZoom).toBe(11);
    expect(EARTH_LOD_RINGS.far.targetZoom).toBe(9);
  });

  it("picks lower zoom levels cleanly for wide regional and horizon satellite rings", () => {
    const zInner = pickEarthZoom(-33.874, EARTH_LOD_RINGS.near.spanM, EARTH_LOD_RINGS.near.maxTiles, 11);
    const zMid = pickEarthZoom(-33.874, EARTH_LOD_RINGS.mid.spanM, EARTH_LOD_RINGS.mid.maxTiles, 9);
    const zFar = pickEarthZoom(-33.874, EARTH_LOD_RINGS.far.spanM, EARTH_LOD_RINGS.far.maxTiles, 7);
    const zOuter = pickEarthZoom(-33.874, EARTH_LOD_RINGS.skirt.spanM, EARTH_LOD_RINGS.skirt.maxTiles, 4);
    expect(zInner).toBeGreaterThan(zMid);
    expect(zMid).toBeGreaterThanOrEqual(zFar);
    expect(zFar).toBeGreaterThanOrEqual(zOuter);
    expect(zInner).toBeGreaterThanOrEqual(12);
    expect(zMid).toBeGreaterThanOrEqual(10);
    expect(zFar).toBeGreaterThanOrEqual(8);
    expect(zOuter).toBeGreaterThanOrEqual(4);
  });

  it("drops below preferred minZoom at high latitudes so the tile budget is never exceeded", () => {
    // Longyearbyen: metres-per-pixel collapses; z13 cannot fit the near span in budget.
    const zPolar = selectEarthLodZoom(78.2232, "near");
    expect(zPolar).toBeLessThan(EARTH_LOD_RINGS.near.targetZoom);
    expect(zPolar).toBeGreaterThanOrEqual(4);
    const mpp = (156543.03392 * Math.cos((78.2232 * Math.PI) / 180)) / 2 ** zPolar;
    const tilesAcross = Math.ceil(EARTH_LOD_RINGS.near.spanM / (mpp * 256)) + 1;
    expect(tilesAcross * tilesAcross).toBeLessThanOrEqual(EARTH_LOD_RINGS.near.maxTiles);
  });

  it("keeps linear horizontal motion out to 1.12× range with a soft opacity fade (no boundary pile-up)", () => {
    const span = RS_HORIZ_METRES;
    // Inside range: identity
    expect(clampHorizRange(10_000, 0, span)).toEqual([10_000, 0]);
    // Between 1.0× and 1.12×: still linear (no soft-knee compression)
    const [xMid] = clampHorizRange(span * 1.06, 0, span);
    expect(xMid).toBeCloseTo(span * 1.06, 6);
    // Beyond 1.12×: hard-capped
    const [xFar] = clampHorizRange(span * 2, 0, span);
    expect(xFar).toBeCloseTo(span * 1.12, 6);

    expect(horizRangeOpacity(0, 0, span)).toBe(1);
    expect(horizRangeOpacity(span, 0, span)).toBe(1);
    expect(horizRangeOpacity(span * 1.06, 0, span)).toBeCloseTo(0.5, 5);
    expect(horizRangeOpacity(span * 1.12, 0, span)).toBe(0);
  });
});
