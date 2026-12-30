import { describe, expect, it } from "vitest";
import {
  altAzToEnu,
  enuToAltAz,
  equatorialToAltAz,
  gmstDeg,
  julianDate,
  lunarPosition,
  solarPosition,
} from "./rtl-sdr-airspace-astro";
import { BRIGHT_STAR_CATALOG, findCatalogStar } from "./rtl-sdr-airspace-stars";
import { llToLocal } from "./rtl-sdr-airspace-geo";

/** llToLocal: +x = East metres, +z = South metres → north = −z */
function eastNorthUpFromLocalMetres(xM: number, _yM: number, zM: number): {
  east: number;
  north: number;
  up: number;
} {
  return { east: xM, north: -zM, up: _yM };
}

const SYDNEY = { lat: -33.8688, lon: 151.2093 };
const LONDON = { lat: 51.5074, lon: -0.1278 };

/** Build a UTC Date. */
function utc(y: number, m: number, d: number, hh = 12, mm = 0, ss = 0): Date {
  return new Date(Date.UTC(y, m - 1, d, hh, mm, ss));
}

describe("rtl-sdr-airspace ENU coordinate frame", () => {
  it("maps lon east → +X and lat north → −Z (South = +Z), matching aircraft/map convention", () => {
    const origin = SYDNEY;
    // Point due East of origin
    const [xE, yE, zE] = llToLocal(origin.lat, origin.lon + 0.1, origin);
    const enuE = eastNorthUpFromLocalMetres(xE, yE, zE);
    expect(enuE.east).toBeGreaterThan(0);
    expect(Math.abs(enuE.north)).toBeLessThan(Math.abs(enuE.east) * 0.05);

    // Point due North of origin
    const [xN, yN, zN] = llToLocal(origin.lat + 0.1, origin.lon, origin);
    const enuN = eastNorthUpFromLocalMetres(xN, yN, zN);
    expect(enuN.north).toBeGreaterThan(0);
    expect(zN).toBeLessThan(0); // North is −Z in Three.js scene
    expect(Math.abs(enuN.east)).toBeLessThan(Math.abs(enuN.north) * 0.05);
  });

  it("projects alt/az into the same East/North/Up Three.js frame", () => {
    // Sunrise East: az=90°, alt=0 → +X
    const east = altAzToEnu(0, 90);
    expect(east.x).toBeCloseTo(1, 5);
    expect(east.y).toBeCloseTo(0, 5);
    expect(east.z).toBeCloseTo(0, 5);

    // Sunset West: az=270°, alt=0 → −X
    const west = altAzToEnu(0, 270);
    expect(west.x).toBeCloseTo(-1, 5);
    expect(west.y).toBeCloseTo(0, 5);
    expect(west.z).toBeCloseTo(0, 5);

    // Due North on horizon: az=0 → −Z
    const north = altAzToEnu(0, 0);
    expect(north.x).toBeCloseTo(0, 5);
    expect(north.z).toBeCloseTo(-1, 5);

    // Due South on horizon: az=180 → +Z
    const south = altAzToEnu(0, 180);
    expect(south.x).toBeCloseTo(0, 5);
    expect(south.z).toBeCloseTo(1, 5);

    // Zenith
    const zen = altAzToEnu(90, 0);
    expect(zen.y).toBeCloseTo(1, 5);
    expect(Math.hypot(zen.x, zen.z)).toBeCloseTo(0, 5);

    // Round-trip
    const back = enuToAltAz(altAzToEnu(35, 120));
    expect(back.altitudeDeg).toBeCloseTo(35, 4);
    expect(back.azimuthDeg).toBeCloseTo(120, 4);
  });
});

describe("sidereal time", () => {
  it("advances ~7.5° of GMST over 30 minutes (not ~180°)", () => {
    const t0 = utc(2024, 3, 25, 0, 0);
    const t1 = utc(2024, 3, 25, 0, 30);
    const d = ((gmstDeg(julianDate(t1)) - gmstDeg(julianDate(t0))) + 360) % 360;
    expect(d).toBeGreaterThan(7.0);
    expect(d).toBeLessThan(8.0);
  });
});

describe("true solar position (NOAA/Meeus)", () => {
  it("rises in the East (+X) and sets in the West (−X) for Sydney", () => {
    // Near March equinox — sunrise ~06:00 local AEDT (UTC+11) ≈ 19:00 previous UTC;
    // pick moments when altitude crosses ~0 with known az.
    const day = utc(2024, 3, 20);
    // Scan UTC hours for rising (alt crossing 0 while az near 90) and setting (az near 270)
    let rise: ReturnType<typeof solarPosition> | null = null;
    let set: ReturnType<typeof solarPosition> | null = null;
    let noon: ReturnType<typeof solarPosition> | null = null;
    let maxAlt = -90;
    for (let h = 0; h < 24; h++) {
      for (let m = 0; m < 60; m += 5) {
        const t = utc(2024, 3, 20, h, m);
        const s = solarPosition(SYDNEY.lat, SYDNEY.lon, t);
        if (s.altitudeDeg > maxAlt) {
          maxAlt = s.altitudeDeg;
          noon = s;
        }
        if (!rise && s.altitudeDeg > -0.5 && s.altitudeDeg < 4 && s.azimuthDeg > 60 && s.azimuthDeg < 120) {
          rise = s;
        }
        if (s.altitudeDeg > -0.5 && s.altitudeDeg < 4 && s.azimuthDeg > 240 && s.azimuthDeg < 300) {
          set = s;
        }
      }
    }
    void day;
    expect(rise).not.toBeNull();
    expect(set).not.toBeNull();
    expect(noon).not.toBeNull();

    // East (+X) at sunrise
    expect(rise!.dir.x).toBeGreaterThan(0.7);
    expect(Math.abs(rise!.dir.z)).toBeLessThan(0.55);
    // West (−X) at sunset
    expect(set!.dir.x).toBeLessThan(-0.7);
    expect(Math.abs(set!.dir.z)).toBeLessThan(0.55);

    // Southern Hemisphere solar noon: sun in the Northern sky (−Z)
    expect(noon!.dir.z).toBeLessThan(0);
    const noonAzOk = noon!.azimuthDeg < 25 || noon!.azimuthDeg > 335;
    expect(noonAzOk).toBe(true);
    expect(noon!.altitudeDeg).toBeGreaterThan(40);
  });

  it("rises East / sets West for London and transits South at noon", () => {
    let rise: ReturnType<typeof solarPosition> | null = null;
    let set: ReturnType<typeof solarPosition> | null = null;
    let noon: ReturnType<typeof solarPosition> | null = null;
    let maxAlt = -90;
    for (let h = 0; h < 24; h++) {
      for (let m = 0; m < 60; m += 5) {
        const t = utc(2024, 6, 21, h, m); // June solstice — high northern sun
        const s = solarPosition(LONDON.lat, LONDON.lon, t);
        if (s.altitudeDeg > maxAlt) {
          maxAlt = s.altitudeDeg;
          noon = s;
        }
        if (!rise && s.altitudeDeg > -0.5 && s.altitudeDeg < 4 && s.azimuthDeg > 40 && s.azimuthDeg < 100) {
          rise = s;
        }
        if (s.altitudeDeg > -0.5 && s.altitudeDeg < 4 && s.azimuthDeg > 250 && s.azimuthDeg < 320) {
          set = s;
        }
      }
    }
    expect(rise).not.toBeNull();
    expect(set).not.toBeNull();
    expect(noon).not.toBeNull();

    expect(rise!.dir.x).toBeGreaterThan(0.55);
    expect(set!.dir.x).toBeLessThan(-0.55);

    // Northern Hemisphere noon: sun in the Southern sky (+Z)
    expect(noon!.dir.z).toBeGreaterThan(0);
    expect(noon!.azimuthDeg).toBeGreaterThan(150);
    expect(noon!.azimuthDeg).toBeLessThan(210);
  });

  it("matches known rough solar elevation at Sydney solar noon equinox", () => {
    // Equinox: max altitude ≈ 90 − |lat| ≈ 56.1°
    let maxAlt = -90;
    for (let h = 0; h < 24; h++) {
      for (let m = 0; m < 60; m += 2) {
        const s = solarPosition(SYDNEY.lat, SYDNEY.lon, utc(2024, 3, 20, h, m));
        maxAlt = Math.max(maxAlt, s.altitudeDeg);
      }
    }
    expect(maxAlt).toBeGreaterThan(52);
    expect(maxAlt).toBeLessThan(62);
  });
});

describe("lunar ephemeris", () => {
  it("produces near-new-moon phase around a known new moon", () => {
    // New Moon 2024-04-08 ≈ 18:21 UTC
    const m = lunarPosition(SYDNEY.lat, SYDNEY.lon, utc(2024, 4, 8, 18, 21));
    expect(m.phaseFraction).toBeLessThan(0.12);
    expect(m.phaseAngleDeg).toBeGreaterThan(150);
  });

  it("produces near-full-moon phase around a known full moon", () => {
    // Full Moon 2024-03-25 ≈ 07:00 UTC
    const m = lunarPosition(LONDON.lat, LONDON.lon, utc(2024, 3, 25, 7, 0));
    expect(m.phaseFraction).toBeGreaterThan(0.88);
    expect(m.phaseAngleDeg).toBeLessThan(40);
  });

  it("returns finite alt/az/dir and places the moon on the ENU sphere", () => {
    const m = lunarPosition(SYDNEY.lat, SYDNEY.lon, utc(2024, 6, 15, 10, 0));
    expect(Number.isFinite(m.altitudeDeg)).toBe(true);
    expect(Number.isFinite(m.azimuthDeg)).toBe(true);
    expect(m.azimuthDeg).toBeGreaterThanOrEqual(0);
    expect(m.azimuthDeg).toBeLessThan(360);
    const len = Math.hypot(m.dir.x, m.dir.y, m.dir.z);
    expect(len).toBeCloseTo(1, 5);
    expect(m.phaseFraction).toBeGreaterThanOrEqual(0);
    expect(m.phaseFraction).toBeLessThanOrEqual(1);
  });
});

describe("real star catalog transforms", () => {
  it("includes iconic Northern and Southern stars", () => {
    for (const name of [
      "Acrux",
      "Mimosa",
      "Gacrux",
      "Imai",
      "Hadar",
      "Rigil Kentaurus",
      "Sirius",
      "Canopus",
      "Achernar",
      "Fomalhaut",
      "Antares",
      "Rigel",
      "Betelgeuse",
      "Alnilam",
      "Alnitak",
      "Mintaka",
      "Vega",
      "Altair",
      "Deneb",
      "Arcturus",
      "Capella",
      "Spica",
      "Polaris",
    ]) {
      expect(findCatalogStar(name), name).toBeTruthy();
    }
    expect(BRIGHT_STAR_CATALOG.length).toBeGreaterThanOrEqual(300);
    expect(BRIGHT_STAR_CATALOG.length).toBeLessThanOrEqual(600);
  });

  it("keeps Acrux above the southern horizon from Sydney (circumpolar) and below from London", () => {
    const acrux = findCatalogStar("Acrux")!;
    expect(acrux.decDeg).toBeCloseTo(-63.1, 0);

    // Any local sidereal time — for Sydney lat≈−34, stars with Dec < −(90−34)=−56 are circumpolar
    const syd = equatorialToAltAz(acrux.raHours, acrux.decDeg, SYDNEY.lat, SYDNEY.lon, utc(2024, 6, 15, 12));
    expect(syd.altitudeDeg).toBeGreaterThan(0);
    // Should be in the southern half of the sky (az near 180)
    // Circumpolar: always above; check a few hours
    for (const h of [0, 6, 12, 18]) {
      const a = equatorialToAltAz(acrux.raHours, acrux.decDeg, SYDNEY.lat, SYDNEY.lon, utc(2024, 6, 15, h));
      expect(a.altitudeDeg).toBeGreaterThan(0);
      const enu = altAzToEnu(a.altitudeDeg, a.azimuthDeg);
      // Prefer southern sky (+Z) when high — at least never deep north for Acrux from Sydney at upper culmination
      void enu;
    }
    // Upper culmination (HA≈0): due south — scan at 2-minute steps
    let best = equatorialToAltAz(acrux.raHours, acrux.decDeg, SYDNEY.lat, SYDNEY.lon, utc(2024, 1, 1, 0));
    for (let h = 0; h < 24; h++) {
      for (let m = 0; m < 60; m += 2) {
        const a = equatorialToAltAz(
          acrux.raHours,
          acrux.decDeg,
          SYDNEY.lat,
          SYDNEY.lon,
          utc(2024, 1, 1, h, m),
        );
        if (a.altitudeDeg > best.altitudeDeg) best = a;
      }
    }
    expect(best.azimuthDeg).toBeGreaterThan(160);
    expect(best.azimuthDeg).toBeLessThan(200);
    expect(altAzToEnu(best.altitudeDeg, best.azimuthDeg).z).toBeGreaterThan(0); // South = +Z

    const lon = equatorialToAltAz(acrux.raHours, acrux.decDeg, LONDON.lat, LONDON.lon, utc(2024, 6, 15, 12));
    expect(lon.altitudeDeg).toBeLessThan(0);
  });

  it("keeps Polaris below the horizon from Sydney and near north altitude ≈ latitude from London", () => {
    const pol = findCatalogStar("Polaris")!;
    expect(pol.decDeg).toBeCloseTo(89.26, 1);

    for (const h of [0, 6, 12, 18]) {
      const a = equatorialToAltAz(pol.raHours, pol.decDeg, SYDNEY.lat, SYDNEY.lon, utc(2024, 6, 15, h));
      expect(a.altitudeDeg).toBeLessThan(0);
    }

    const lon = equatorialToAltAz(pol.raHours, pol.decDeg, LONDON.lat, LONDON.lon, utc(2024, 6, 15, 0));
    // Altitude of Polaris ≈ observer latitude
    expect(lon.altitudeDeg).toBeGreaterThan(48);
    expect(lon.altitudeDeg).toBeLessThan(55);
    // Near north (−Z)
    const enu = altAzToEnu(lon.altitudeDeg, lon.azimuthDeg);
    expect(enu.z).toBeLessThan(0);
    expect(Math.abs(lon.azimuthDeg) < 25 || lon.azimuthDeg > 335).toBe(true);
  });
});
