import { afterEach, describe, expect, it, vi } from "vitest";
import {
  normaliseWeather,
  packWeatherMeta,
  parseWeatherMeta,
  solarElevationFallback,
} from "./rtl-sdr-airspace-weather-meta";
import type { VizRtlSdrFeed } from "./viz-contract";

describe("rtl-sdr-airspace weather meta", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("round-trips packed meta slots", () => {
    const meta = new Array(64).fill(0);
    packWeatherMeta(
      meta,
      {
        weatherCode: 61,
        cloudCover: 72,
        isDay: true,
        precipMm: 1.2,
        visibilityM: 8000,
        windSpeedKmh: 24,
        solarElevationDeg: 35,
        description: "Rain",
      },
      { lat: -33.874, lon: 151.206 },
    );
    const read = (slot: number, index: number) => (slot === 0 ? meta[index] : 0) ?? 0;
    const parsed = parseWeatherMeta(read);
    expect(parsed.weatherCode).toBe(61);
    expect(parsed.cloudCover).toBeCloseTo(72, 0);
    expect(parsed.precipMm).toBeCloseTo(1.2, 1);
    expect(parsed.receiverLat).toBeCloseTo(-33.874, 2);
  });

  it("falls back solar with wall-clock epoch seconds — never pluginClock", () => {
    const epochMs = 1_700_000_000_000;
    vi.useFakeTimers();
    vi.setSystemTime(epochMs);
    const feed: VizRtlSdrFeed = {
      mode: "adsb",
      live: false,
      simulated: true,
      receiver: { lat: -33.87, lon: 151.2 },
      aircraft: [],
      spectrum: [],
    };
    // pluginClock-like value (scene elapsed seconds) must be ignored
    const w = normaliseWeather(feed, 42.5);
    expect(Number.isFinite(w.solarElevationDeg)).toBe(true);
    expect(solarElevationFallback(-33.87, 151.2, epochMs / 1000)).toBe(w.solarElevationDeg);
    expect(w.solarElevationDeg).not.toBe(solarElevationFallback(-33.87, 151.2, 42.5));
  });
});
