import { describe, expect, it } from "vitest";
import {
  altFtToSceneMetres,
  altFtToWorldHeight,
  clampHorizRange,
  earthCurvatureDropWorld,
  earthCurvatureNormal,
  horizRangeOpacity,
  llToLocal,
  localToLatLon,
  pickEarthZoom,
  RS_HORIZ_METRES,
} from "./rtl-sdr-airspace-geo";

describe("rtl-sdr-airspace curved Earth & altitude calibration", () => {
  it("curves the Earth smoothly downward from the receiver zenith with outward unit normals", () => {
    expect(earthCurvatureDropWorld(0, 0)).toBe(0);
    const d500 = earthCurvatureDropWorld(500, 0);
    const d1500 = earthCurvatureDropWorld(1500, 0);
    const d6000 = earthCurvatureDropWorld(6000, 0);
    expect(d500).toBeLessThan(0);
    expect(d1500).toBeLessThan(d500);
    expect(d6000).toBeLessThan(d1500);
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

  it("clearly separates aircraft flight levels from low approach to high cruise", () => {
    const h3200 = altFtToWorldHeight(3200);
    const h11500 = altFtToWorldHeight(11500);
    const h18500 = altFtToWorldHeight(18500);
    const h24000 = altFtToWorldHeight(24000);
    const h36000 = altFtToWorldHeight(36000);
    const h41000 = altFtToWorldHeight(41000);

    expect(h3200).toBeLessThan(h11500);
    expect(h11500).toBeLessThan(h18500);
    expect(h18500).toBeLessThan(h24000);
    expect(h24000).toBeLessThan(h36000);
    expect(h36000).toBeLessThan(h41000);
    // Pronounced visual height separation between approach (3,200 ft) and cruise (36,000 ft)
    expect(h36000 - h3200).toBeGreaterThan(200);
    // High cruise still stays cleanly framed inside overview
    expect(h41000).toBeLessThan(350);
    expect(altFtToSceneMetres(36000)).toBeGreaterThan(altFtToSceneMetres(3200) * 5);
  });

  it("picks lower zoom levels cleanly for wide regional and horizon satellite rings", () => {
    const zInner = pickEarthZoom(-33.874, 60_000, 81, 11);
    const zMid = pickEarthZoom(-33.874, 400_000, 64, 8);
    const zOuter = pickEarthZoom(-33.874, 1_900_000, 16, 4);
    expect(zInner).toBeGreaterThan(zMid);
    expect(zMid).toBeGreaterThanOrEqual(zOuter);
    expect(zInner).toBeGreaterThanOrEqual(12);
    expect(zMid).toBeGreaterThanOrEqual(9);
    expect(zMid).toBeLessThanOrEqual(11);
    expect(zOuter).toBeGreaterThanOrEqual(4);
  });

  it("drops below preferred minZoom at high latitudes so the tile budget is never exceeded", () => {
    // Longyearbyen: metres-per-pixel collapses; z≥11 cannot fit 60 km in 81 tiles.
    const zPolar = pickEarthZoom(78.2232, 60_000, 81, 11);
    expect(zPolar).toBeLessThan(11);
    expect(zPolar).toBeGreaterThanOrEqual(4);
    const mpp = (156543.03392 * Math.cos((78.2232 * Math.PI) / 180)) / 2 ** zPolar;
    const tilesAcross = Math.ceil(60_000 / (mpp * 256)) + 1;
    expect(tilesAcross * tilesAcross).toBeLessThanOrEqual(81);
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
