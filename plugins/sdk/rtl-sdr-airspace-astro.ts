/**
 * Self-contained astronomical helpers for rtl-sdr-airspace sky.
 *
 * Scene ENU frame (matches {@link llToLocal} / aircraft map convention):
 *   +X = East,  +Y = Up,  +Z = South  (so −Z = North)
 *
 * Azimuth is degrees clockwise from true North (0=N, 90=E, 180=S, 270=W).
 * Altitude is degrees above the geometric horizon (no refraction unless noted).
 *
 * Solar: NOAA / Meeus Julian-century equations (geometric).
 * Lunar: Meeus low-precision geocentric ephemeris + simple topocentric parallax.
 */

export type AltAz = {
  /** Degrees above horizon. */
  altitudeDeg: number;
  /** Degrees clockwise from true North [0, 360). */
  azimuthDeg: number;
};

export type EnuVec = {
  /** +East */
  x: number;
  /** +Up */
  y: number;
  /** +South (−North) */
  z: number;
};

export type SolarPosition = AltAz & {
  /** Unit direction in scene ENU. */
  dir: EnuVec;
  /** Declination degrees. */
  declinationDeg: number;
  /** Equation of time, minutes. */
  equationOfTimeMin: number;
};

export type LunarPosition = AltAz & {
  dir: EnuVec;
  /** Illuminated fraction of the disc [0, 1]. */
  phaseFraction: number;
  /** Phase angle Sun–Moon–Earth, degrees (0=full, 180=new). */
  phaseAngleDeg: number;
  /** Elongation Moon–Sun, degrees. */
  elongationDeg: number;
  /**
   * Position angle of the bright limb, degrees east of north on the sky
   * (Meeus ch.48-ish; used to orient the lit hemisphere).
   */
  brightLimbAngleDeg: number;
  /** Approximate geocentric angular diameter, arcminutes. */
  angularDiameterArcmin: number;
};

const DEG = Math.PI / 180;
const RAD = 180 / Math.PI;

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function mod(v: number, m: number): number {
  return ((v % m) + m) % m;
}

function mod360(v: number): number {
  return mod(v, 360);
}

/** Julian Date (UTC) from a Date or unix-ms. */
export function julianDate(date: Date | number): number {
  const ms = typeof date === "number" ? date : date.getTime();
  return 2440587.5 + ms / 86_400_000;
}

/** Julian centuries from J2000.0. */
export function julianCentury(jd: number): number {
  return (jd - 2451545.0) / 36525.0;
}

/**
 * Greenwich Mean Sidereal Time in degrees (IAU 1982 / Meeus approx).
 * Sufficient for bright-star sky rendering (~0.01°).
 */
export function gmstDeg(jd: number): number {
  const T = julianCentury(jd);
  // Meeus (11.4) / USNO — GMST at 0h UT + Earth rotation
  const jd0 = Math.floor(jd - 0.5) + 0.5;
  const H = (jd - jd0) * 24; // hours since 0h UT
  const T0 = julianCentury(jd0);
  const gmst0 =
    100.46061837 + 36000.770053608 * T0 + 0.000387933 * T0 * T0 - (T0 * T0 * T0) / 38710000;
  // 360.98564736629 °/day × fraction of day (H/24) — do not multiply by H alone
  return mod360(gmst0 + 360.98564736629 * (H / 24) + 0.000387933 * T * T);
}

/** Local sidereal time in degrees. Longitude east-positive. */
export function lstDeg(jd: number, lonDeg: number): number {
  return mod360(gmstDeg(jd) + lonDeg);
}

/**
 * Convert altitude / azimuth → unit vector in the rtl-sdr-airspace ENU frame.
 *   x = cos(alt)·sin(az)     (+East)
 *   y = sin(alt)             (+Up)
 *   z = −cos(alt)·cos(az)    (+South / −North)
 */
export function altAzToEnu(altitudeDeg: number, azimuthDeg: number): EnuVec {
  const alt = altitudeDeg * DEG;
  const az = azimuthDeg * DEG;
  const cAlt = Math.cos(alt);
  return {
    x: cAlt * Math.sin(az),
    y: Math.sin(alt),
    z: -cAlt * Math.cos(az),
  };
}

/** Inverse of {@link altAzToEnu} (azimuth undefined near zenith/nadir). */
export function enuToAltAz(dir: EnuVec): AltAz {
  const len = Math.hypot(dir.x, dir.y, dir.z) || 1;
  const x = dir.x / len;
  const y = dir.y / len;
  const z = dir.z / len;
  const altitudeDeg = Math.asin(clamp(y, -1, 1)) * RAD;
  // atan2(East, North) with North = −z
  const azimuthDeg = mod360(Math.atan2(x, -z) * RAD);
  return { altitudeDeg, azimuthDeg };
}

/**
 * Equatorial (RA hours, Dec degrees, J2000) → topocentric alt/az for an observer.
 */
export function equatorialToAltAz(
  raHours: number,
  decDeg: number,
  observerLatDeg: number,
  observerLonDeg: number,
  date: Date | number,
): AltAz {
  const jd = julianDate(date);
  const lst = lstDeg(jd, observerLonDeg);
  const raDeg = raHours * 15;
  const ha = (lst - raDeg) * DEG; // hour angle, radians
  const dec = decDeg * DEG;
  const lat = observerLatDeg * DEG;
  const sinAlt =
    Math.sin(dec) * Math.sin(lat) + Math.cos(dec) * Math.cos(lat) * Math.cos(ha);
  const altitudeDeg = Math.asin(clamp(sinAlt, -1, 1)) * RAD;
  const cosAlt = Math.cos(altitudeDeg * DEG);
  let azimuthDeg = 0;
  if (Math.abs(cosAlt) > 1e-9 && Math.abs(Math.cos(lat)) > 1e-9) {
    const cosAz =
      (Math.sin(dec) - Math.sin(lat) * sinAlt) / (Math.cos(lat) * cosAlt);
    azimuthDeg = Math.acos(clamp(cosAz, -1, 1)) * RAD;
    // Hour angle > 0 ⇒ object is west of meridian ⇒ azimuth in (180, 360)
    if (Math.sin(ha) > 0) azimuthDeg = 360 - azimuthDeg;
  }
  return { altitudeDeg, azimuthDeg };
}

/** NOAA / Meeus solar position (geometric; no refraction). */
export function solarPosition(
  observerLatDeg: number,
  observerLonDeg: number,
  date: Date | number = Date.now(),
): SolarPosition {
  const jd = julianDate(date);
  const T = julianCentury(jd);

  const L0 = mod360(280.46646 + 36000.76983 * T + 0.0003032 * T * T);
  const M = mod360(357.52911 + 35999.05029 * T - 0.0001537 * T * T);
  const Mrad = M * DEG;
  const C =
    (1.914602 - 0.004817 * T - 0.000014 * T * T) * Math.sin(Mrad) +
    (0.019993 - 0.000101 * T) * Math.sin(2 * Mrad) +
    0.000289 * Math.sin(3 * Mrad);
  const trueLon = L0 + C;
  const omega = 125.04 - 1934.136 * T;
  const lambda = trueLon - 0.00569 - 0.00478 * Math.sin(omega * DEG);
  const eps0 = 23.439291 - 0.0130042 * T - 0.00000016 * T * T;
  const eps = eps0 + 0.00256 * Math.cos(omega * DEG);
  const epsR = eps * DEG;
  const lambdaR = lambda * DEG;

  const sinDec = Math.sin(epsR) * Math.sin(lambdaR);
  const dec = Math.asin(clamp(sinDec, -1, 1));
  const declinationDeg = dec * RAD;

  const y = Math.tan(epsR / 2) ** 2;
  const L0r = L0 * DEG;
  const ecc = 0.016708634 - 0.000042037 * T - 0.0000001267 * T * T;
  const eot =
    4 *
    RAD *
    (y * Math.sin(2 * L0r) -
      2 * ecc * Math.sin(Mrad) +
      4 * ecc * y * Math.sin(Mrad) * Math.cos(2 * L0r) -
      0.5 * y * y * Math.sin(4 * L0r) -
      1.25 * ecc * ecc * Math.sin(2 * Mrad));

  const utcMins = mod((jd + 0.5) * 1440, 1440);
  const trueSolarTime = mod(utcMins + eot + 4 * observerLonDeg, 1440);
  const haDeg = trueSolarTime / 4 - 180;
  const ha = haDeg * DEG;
  const lat = observerLatDeg * DEG;

  const sinAlt =
    Math.sin(lat) * Math.sin(dec) + Math.cos(lat) * Math.cos(dec) * Math.cos(ha);
  const altitudeDeg = Math.asin(clamp(sinAlt, -1, 1)) * RAD;
  const cosAlt = Math.cos(altitudeDeg * DEG);
  let azimuthDeg = 0;
  if (Math.abs(cosAlt) > 1e-9 && Math.abs(Math.cos(lat)) > 1e-9) {
    const cosAz =
      (Math.sin(dec) - Math.sin(lat) * sinAlt) / (Math.cos(lat) * cosAlt);
    azimuthDeg = Math.acos(clamp(cosAz, -1, 1)) * RAD;
    if (ha > 0) azimuthDeg = 360 - azimuthDeg;
  }

  return {
    altitudeDeg,
    azimuthDeg: mod360(azimuthDeg),
    dir: altAzToEnu(altitudeDeg, azimuthDeg),
    declinationDeg,
    equationOfTimeMin: eot,
  };
}

/** Solar elevation only (used by weather fallback). */
export function solarElevationDeg(
  observerLatDeg: number,
  observerLonDeg: number,
  date: Date | number = Date.now(),
): number {
  return solarPosition(observerLatDeg, observerLonDeg, date).altitudeDeg;
}

/**
 * Meeus low-precision Moon (Astronomical Algorithms ch.47 truncated).
 * Returns topocentric alt/az (simple parallax), phase & bright-limb PA.
 */
export function lunarPosition(
  observerLatDeg: number,
  observerLonDeg: number,
  date: Date | number = Date.now(),
): LunarPosition {
  const jd = julianDate(date);
  const T = julianCentury(jd);

  // Moon mean elements (degrees)
  const Lp = mod360(218.3164477 + 481267.88123421 * T - 0.0015786 * T * T);
  const D = mod360(297.8501921 + 445267.1114034 * T - 0.0018819 * T * T);
  const M = mod360(357.5291092 + 35999.0502909 * T - 0.0001536 * T * T); // Sun
  const Mp = mod360(134.9633964 + 477198.8675055 * T + 0.0087414 * T * T); // Moon
  const F = mod360(93.272095 + 483202.0175233 * T - 0.0036539 * T * T);

  const Dr = D * DEG;
  const Mr = M * DEG;
  const Mpr = Mp * DEG;
  const Fr = F * DEG;

  // Longitude periodic terms (arcseconds → deg via /3600), primary set
  let sumL =
    6288774 * Math.sin(Mpr) +
    1274027 * Math.sin(2 * Dr - Mpr) +
    658314 * Math.sin(2 * Dr) +
    213618 * Math.sin(2 * Mpr) -
    185116 * Math.sin(Mr) -
    114332 * Math.sin(2 * Fr) +
    58793 * Math.sin(2 * Dr - 2 * Mpr) +
    57066 * Math.sin(2 * Dr - Mr - Mpr) +
    53322 * Math.sin(2 * Dr + Mpr) +
    45758 * Math.sin(2 * Dr - Mr) -
    40923 * Math.sin(Mr - Mpr) -
    34720 * Math.sin(Dr) -
    30383 * Math.sin(Mr + Mpr) +
    15327 * Math.sin(2 * Dr - 2 * Fr) -
    12528 * Math.sin(Mpr + 2 * Fr) +
    10980 * Math.sin(Mpr - 2 * Fr);

  let sumB =
    5128122 * Math.sin(Fr) +
    280602 * Math.sin(Mpr + Fr) +
    277693 * Math.sin(Mpr - Fr) +
    173237 * Math.sin(2 * Dr - Fr) +
    55413 * Math.sin(2 * Dr - Mpr + Fr) +
    46271 * Math.sin(2 * Dr - Mpr - Fr) +
    32573 * Math.sin(2 * Dr + Fr) +
    17198 * Math.sin(2 * Mpr + Fr) +
    9266 * Math.sin(2 * Dr + Mpr - Fr) +
    8822 * Math.sin(2 * Mpr - Fr);

  let sumR =
    -20905355 * Math.cos(Mpr) -
    3699111 * Math.cos(2 * Dr - Mpr) -
    2955968 * Math.cos(2 * Dr) -
    569925 * Math.cos(2 * Mpr) +
    48888 * Math.cos(Mr) -
    3149 * Math.cos(2 * Fr) +
    246158 * Math.cos(2 * Dr - 2 * Mpr) -
    152138 * Math.cos(2 * Dr - Mr - Mpr) -
    170733 * Math.cos(2 * Dr + Mpr) -
    204586 * Math.cos(2 * Dr - Mr) -
    129620 * Math.cos(Mr - Mpr) +
    108743 * Math.cos(Dr) +
    104755 * Math.cos(Mr + Mpr);

  const lon = Lp + sumL / 1_000_000;
  const lat = sumB / 1_000_000;
  const distKm = 385000.56 + sumR / 1000; // km

  // Ecliptic → equatorial
  const eps = (23.439291 - 0.0130042 * T) * DEG;
  const beta = lat * DEG;
  const lambda = lon * DEG;
  const sinDec = Math.sin(beta) * Math.cos(eps) + Math.cos(beta) * Math.sin(eps) * Math.sin(lambda);
  const dec = Math.asin(clamp(sinDec, -1, 1));
  const yEq = Math.sin(lambda) * Math.cos(eps) - Math.tan(beta) * Math.sin(eps);
  const xEq = Math.cos(lambda);
  const ra = Math.atan2(yEq, xEq); // radians
  const raHours = mod((ra * RAD) / 15, 24);
  const decDeg = dec * RAD;

  // Geocentric horizontal, then simple topocentric parallax in altitude
  const geo = equatorialToAltAz(raHours, decDeg, observerLatDeg, observerLonDeg, date);
  const parallaxDeg = Math.asin(clamp(6378.14 / Math.max(1, distKm), 0, 1)) * RAD;
  const altitudeDeg = geo.altitudeDeg - parallaxDeg * Math.cos(geo.altitudeDeg * DEG);
  const azimuthDeg = geo.azimuthDeg;

  // Sun ecliptic longitude (same Meeus terms as solarPosition) for phase / bright limb
  const L0s = mod360(280.46646 + 36000.76983 * T);
  const Ms = mod360(357.52911 + 35999.05029 * T);
  const Cs =
    (1.914602 - 0.004817 * T) * Math.sin(Ms * DEG) + 0.019993 * Math.sin(2 * Ms * DEG);
  const sunLon = L0s + Cs;
  const elongationDeg = mod360(Math.abs(lon - sunLon) > 180 ? 360 - Math.abs(lon - sunLon) : Math.abs(lon - sunLon));
  const signedElong = mod360(lon - sunLon);
  // Phase angle i (Meeus 48.2): cos i = −cos elon · cos β
  const cosI = clamp(-Math.cos(signedElong * DEG) * Math.cos(beta), -1, 1);
  const phaseAngleDeg = Math.acos(cosI) * RAD;
  const phaseFraction = (1 + Math.cos(phaseAngleDeg * DEG)) / 2;

  // Bright-limb position angle (Meeus 48.5), degrees east of north on the sky
  const alpha = ra;
  const delta = dec;
  const sl2 = sunLon * DEG;
  const alpha0 = Math.atan2(Math.sin(sl2) * Math.cos(eps), Math.cos(sl2));
  const delta0 = Math.asin(clamp(Math.sin(eps) * Math.sin(sl2), -1, 1));
  const brightLimbAngleDeg = mod360(
    Math.atan2(
      Math.cos(delta0) * Math.sin(alpha0 - alpha),
      Math.sin(delta0) * Math.cos(delta) -
        Math.cos(delta0) * Math.sin(delta) * Math.cos(alpha0 - alpha),
    ) * RAD,
  );

  const angularDiameterArcmin = 2 * Math.atan(1737.4 / distKm) * RAD * 60;

  return {
    altitudeDeg,
    azimuthDeg,
    dir: altAzToEnu(altitudeDeg, azimuthDeg),
    phaseFraction: clamp(phaseFraction, 0, 1),
    phaseAngleDeg,
    elongationDeg: mod360(elongationDeg),
    brightLimbAngleDeg,
    angularDiameterArcmin,
  };
}

/** Civil / nautical / astronomical twilight helpers from solar elevation (deg). */
export function starVisibilityFromSolarElevation(solarAltDeg: number): number {
  // 0 while sun is above the horizon; ramp through civil (−0 → −6) and nautical (−6 → −12);
  // full by astronomical night (el ≤ −18). Past civil end (−6°) stars are clearly visible.
  if (solarAltDeg >= 0) return 0;
  if (solarAltDeg <= -18) return 1;
  if (solarAltDeg > -6) {
    // Civil twilight: 0 → 0.55
    return clamp(-solarAltDeg / 6, 0, 1) * 0.55;
  }
  if (solarAltDeg > -12) {
    const t = (-6 - solarAltDeg) / 6;
    return 0.55 + t * 0.25;
  }
  const t = (-12 - solarAltDeg) / 6;
  return 0.8 + t * 0.2;
}

/** Atmospheric extinction factor near the horizon (1 at zenith, ~0.2 at alt≈0). */
export function atmosphericExtinction(altitudeDeg: number): number {
  if (altitudeDeg <= 0) return 0;
  const airmass = 1 / Math.max(0.05, Math.sin(altitudeDeg * DEG) + 0.025 * Math.exp(-11 * altitudeDeg * DEG));
  return Math.exp(-0.12 * (airmass - 1));
}

/** Map B−V colour index to a soft RGB tint for star points. */
export function bvToRgb(bv: number): [number, number, number] {
  const t = clamp(bv, -0.4, 2.0);
  // Piecewise blackbody-ish tint (calm, not neon)
  if (t < 0.0) {
    const u = (t + 0.4) / 0.4;
    return [0.72 + 0.18 * u, 0.8 + 0.12 * u, 1.0];
  }
  if (t < 0.5) {
    const u = t / 0.5;
    return [0.9 + 0.1 * u, 0.92 + 0.05 * u, 1.0 - 0.08 * u];
  }
  if (t < 1.2) {
    const u = (t - 0.5) / 0.7;
    return [1.0, 0.92 - 0.22 * u, 0.82 - 0.4 * u];
  }
  const u = (t - 1.2) / 0.8;
  return [1.0, 0.7 - 0.25 * u, 0.42 - 0.22 * u];
}

/** Point size scale from visual magnitude (brighter → larger). */
export function starSizeFromMag(mag: number, base = 2.4): number {
  return base * Math.pow(10, -0.15 * (mag - 1.0));
}

/** Relative brightness weight from magnitude. */
export function starBrightnessFromMag(mag: number): number {
  return Math.pow(10, -0.4 * (mag - 1.2));
}
