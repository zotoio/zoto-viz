import { describe, expect, it } from "vitest";
import {
  ingestRtlFeed,
  packAirspaceSlots,
  parseAirspaceOptions,
  resetAirspaceTracks,
  RS_HORIZ_METRES,
  RS_WORLD_SPAN,
} from "./airspace";
import { LiveryId, mapCallsignToLivery, packLiverySlot } from "plugins/sdk/rtl-sdr-airspace-livery";
import { instruments, RS_META_INSTRUMENT, RS_META_PEAK_MHZ, RS_META_SWEEP } from "plugins/sdk/rtl-sdr-spectrum";
import { RS_META_RECV_LAT, RS_META_RECV_LON, RS_META_SOURCE_MODE } from "plugins/sdk/rtl-sdr-airspace-weather-meta";
import { aircraftColour, harmonyHues } from "./munsell";
import type { VizDataFrame } from "../../../sdk/viz-contract";

describe("rtl-sdr-airspace pack", () => {
  it.each(instruments)("packs the entire $band band and substitutes only labeled demos", (view) => {
    const opts = parseAirspaceOptions({ feed: view.feed, reducedMotion: "true" });
    const frame: VizDataFrame = {
      t: 1, dt: 1, audio: 0, packets: [], rf: [], talkers: [], headlines: [],
      rtlsdr: {
        mode: "spectrum", band: view.band, feed: view.feed, ts: 1800000001.5,
        live: true, simulated: false, aircraft: [], receiver: { lat: 0, lon: 0 },
        spectrum: [...new Array(127).fill(0), 0.98],
      },
    };
    const slots = packAirspaceSlots(frame.rtlsdr, frame, opts, 5, 2);
    expect(slots[0]!.slice(0, 6)).toEqual([1, 1, 0, 1, 0, 63]);
    expect(slots[0]![RS_META_INSTRUMENT]).toBe(view.id);
    expect(slots[0]![RS_META_SWEEP]).toBe(1500);
    expect(slots[5]![63]).toBe(0.98);
    frame.rtlsdr!.band = "ism915";
    const demo = packAirspaceSlots(frame.rtlsdr, frame, opts, 5, 2);
    expect(demo[0]!.slice(0, 3)).toEqual([1, 0, 1]);
    expect(demo[5]!.slice(1).some(v => v > 0.4)).toBe(true);
    expect(packAirspaceSlots(undefined, frame, opts, 6, 2)[5]).not.toEqual(demo[5]);
  });

  it("keeps playout delay separate from the instrument selector", () => {
    const opts = parseAirspaceOptions({ feed: "adsb", playoutBufferSec: "1" });
    const frame = { t: 1, dt: 1, audio: 0, packets: [], rf: [], talkers: [], headlines: [] };
    expect(packAirspaceSlots(undefined, frame, opts, 1, 2)[0]![RS_META_INSTRUMENT]).toBe(0);
  });

  it("keeps a measured airband peak out of the playout slot", () => {
    const opts = parseAirspaceOptions({ feed: "spectrum_airband", playoutBufferSec: "12" });
    const frame: VizDataFrame = {
      t: 1, dt: 1, audio: 0, packets: [], rf: [], talkers: [], headlines: [],
      rtlsdr: {
        mode: "spectrum", band: "airband", feed: "spectrum_airband", ts: 10,
        live: true, simulated: false, aircraft: [], receiver: { lat: 0, lon: 0 },
        spectrum: [0.2, 0.9], stats: { peakMHz: 120.121 },
      },
    };
    const meta = packAirspaceSlots(frame.rtlsdr, frame, opts, 1, 2)[0]!;
    expect(meta[RS_META_PEAK_MHZ]).toBeCloseTo(120.121);
    expect(meta[28]).toBe(0);
    frame.rtlsdr!.stats = { peakMHz: 1090 };
    expect(packAirspaceSlots(frame.rtlsdr, frame, opts, 1, 2)[0]![RS_META_PEAK_MHZ]).toBe(0);
  });

  it("parses playoutBufferSec with a 30s default", () => {
    expect(parseAirspaceOptions({}).playoutBufferSec).toBe(30);
    expect(parseAirspaceOptions({ playoutBufferSec: "30" }).playoutBufferSec).toBe(30);
    expect(parseAirspaceOptions({ playoutBufferSec: "12" }).playoutBufferSec).toBe(12);
    expect(parseAirspaceOptions({ playoutBufferSec: "99" }).playoutBufferSec).toBe(60);
  });

  it("eases aircraft tracks without popping", () => {
    resetAirspaceTracks();
    const opts = parseAirspaceOptions({ harmony: "Y", reducedMotion: "true", feed: "adsb" });
    const frame: VizDataFrame = {
      t: 1,
      dt: 0.5,
      audio: 0.2,
      packets: [],
      rf: [],
      talkers: [],
      headlines: [],
      rtlsdr: {
        mode: "adsb",
        live: false,
        simulated: true,
        receiver: { lat: -33.87, lon: 151.2 },
        aircraft: [
          {
            icao: "abc",
            callsign: "TST",
            lat: -33.66,
            lon: 151.12,
            altFt: 5000,
            track: 0,
            gsKt: 200,
            vertRateFpm: 0,
            rssi: 0.7,
          },
        ],
        spectrum: [],
      },
    };
    ingestRtlFeed(frame, 0.5, opts);
    frame.rtlsdr!.aircraft[0]!.lat += 0.01;
    ingestRtlFeed(frame, 0.5, opts);
    const slots = packAirspaceSlots(frame.rtlsdr, frame, opts, 1, 2);
    expect(slots[0]![4]).toBeGreaterThan(0);
  });

  it("packs −1 heading sentinel when ADS-B track is missing", () => {
    resetAirspaceTracks();
    const opts = parseAirspaceOptions({ harmony: "Y", feed: "adsb" });
    const frame: VizDataFrame = {
      t: 1,
      dt: 1,
      audio: 0.1,
      packets: [],
      rf: [],
      talkers: [],
      headlines: [],
      rtlsdr: {
        mode: "adsb",
        live: true,
        simulated: false,
        receiver: { lat: -33.87, lon: 151.2 },
        aircraft: [
          {
            icao: "7c6db2",
            callsign: "QFA1",
            lat: -33.66,
            lon: 151.12,
            altFt: 5000,
            track: null,
            gsKt: 280,
            vertRateFpm: 0,
            rssi: 0.8,
          },
        ],
        spectrum: [],
      },
    };
    ingestRtlFeed(frame, 1, opts);
    const slots = packAirspaceSlots(frame.rtlsdr, frame, opts, 1, 2);
    expect(slots[1]![4]).toBe(-1);
    // Later confident track overwrites the sentinel.
    frame.rtlsdr!.aircraft[0]!.track = 180;
    ingestRtlFeed(frame, 1, opts);
    const slots2 = packAirspaceSlots(frame.rtlsdr, frame, opts, 2, 2);
    expect(slots2[1]![4]).toBeCloseTo(180 / 360, 5);
  });

  it("normalises Sydney demo aircraft into roughly one scene span", () => {
    resetAirspaceTracks();
    const opts = parseAirspaceOptions({ harmony: "Y", feed: "adsb" });
    const frame: VizDataFrame = {
      t: 0,
      dt: 1 / 60,
      audio: 0.15,
      packets: [],
      rf: [],
      talkers: [],
      headlines: [],
      rtlsdr: {
        mode: "adsb",
        live: false,
        simulated: true,
        receiver: { lat: -33.874, lon: 151.206 },
        aircraft: [
          {
            icao: "7c6db2",
            callsign: "QFA547",
            lat: -33.66,
            lon: 151.125,
            altFt: 8300,
            track: 170,
            gsKt: 287,
            vertRateFpm: -896,
            rssi: 0.82,
          },
        ],
        spectrum: [],
      },
    };
    ingestRtlFeed(frame, 1, opts);
    const slots = packAirspaceSlots(frame.rtlsdr, frame, opts, 0, 32 / 9);
    const sx = slots[1]![0]! * RS_WORLD_SPAN;
    const sz = slots[1]![2]! * RS_WORLD_SPAN;
    expect(Math.hypot(sx, sz)).toBeLessThan(RS_HORIZ_METRES * 0.45);
    expect(Math.hypot(sx, sz)).toBeGreaterThan(40);
  });

  it("packs livery id and track hash for known airlines", () => {
    resetAirspaceTracks();
    const opts = parseAirspaceOptions({ harmony: "Y", feed: "adsb" });
    const frame: VizDataFrame = {
      t: 0,
      dt: 1,
      audio: 0.1,
      packets: [],
      rf: [],
      talkers: [],
      headlines: [],
      rtlsdr: {
        mode: "adsb",
        live: false,
        simulated: true,
        receiver: { lat: -33.874, lon: 151.206 },
        aircraft: [
          {
            icao: "7c6db2",
            callsign: "QFA547",
            lat: -33.66,
            lon: 151.125,
            altFt: 8300,
            track: 170,
            gsKt: 287,
            vertRateFpm: -896,
            rssi: 0.82,
          },
        ],
        spectrum: [],
      },
    };
    ingestRtlFeed(frame, 1, opts);
    const slots = packAirspaceSlots(frame.rtlsdr, frame, opts, 0, 16 / 9);
    expect(mapCallsignToLivery("QFA547").liveryId).toBe(LiveryId.Qantas);
    expect(slots[1]![5]).toBeCloseTo(packLiverySlot(LiveryId.Qantas), 5);
    expect(slots[1]![8]).toBeGreaterThan(0);
    expect(slots[1]![9]).toBeGreaterThan(0);
  });

  it("Munsell harmony returns distinct hues", () => {
    const hues = harmonyHues("Y");
    expect(new Set(hues).size).toBeGreaterThan(1);
    const [r, g, b] = aircraftColour(12000, 500, "Y");
    expect(r + g + b).toBeGreaterThan(0.5);
  });

  it("parses and packs cameraMode into meta slot 21 and bounds distant high-altitude tracks", () => {
    resetAirspaceTracks();
    const opts = parseAirspaceOptions({ harmony: "Y", feed: "adsb", cameraMode: "follow" });
    expect(opts.cameraMode).toBe("follow");
    expect(parseAirspaceOptions(undefined).cameraMode).toBe("auto");

    const frame: VizDataFrame = {
      t: 0,
      dt: 1,
      audio: 0,
      packets: [],
      rf: [],
      talkers: [],
      headlines: [],
      rtlsdr: {
        mode: "adsb",
        live: true,
        simulated: false,
        receiver: { lat: -33.874, lon: 151.206 },
        aircraft: [
          {
            icao: "7c9999",
            callsign: "QFA1",
            lat: -32.8,
            lon: 151.206,
            altFt: 41000,
            track: 180,
            gsKt: 480,
            vertRateFpm: 0,
            rssi: 0.75,
          },
        ],
        spectrum: [],
      },
    };
    ingestRtlFeed(frame, 1, opts);
    const slots = packAirspaceSlots(frame.rtlsdr, frame, opts, 0, 16 / 9);
    expect(slots[0]![21]).toBe(2);
    // Steady active track ramps smoothly to full lifecycle (1.0), never stuck at 0.35
    expect(slots[1]![9]).toBeCloseTo(1, 5);
    // Clamped to 1.12× outer fade skirt (linear through 1.0× with no boundary pile-up) and compressed vertically
    const rNorm = Math.hypot(slots[1]![0]!, slots[1]![2]!);
    expect(rNorm).toBeGreaterThan(1.0);
    expect(rNorm).toBeLessThanOrEqual(1.12 + 1e-6);
    expect(slots[1]![1]! * RS_WORLD_SPAN).toBeLessThan(350);
  });

  it("parses location presets and packs config receiver when feed is absent", () => {
    const mel = parseAirspaceOptions({ location: "melbourne" });
    expect(mel.location).toMatchObject({
      id: "melbourne",
      source: "virtual",
      lat: -37.669,
      lon: 144.841,
    });
    const frame = { t: 1, dt: 1, audio: 0, packets: [], rf: [], talkers: [], headlines: [] };
    const meta = packAirspaceSlots(undefined, frame, mel, 1, 2)[0]!;
    expect(meta[RS_META_RECV_LAT] * 180 - 90).toBeCloseTo(-37.669, 3);
    expect(meta[RS_META_RECV_LON] * 360 - 180).toBeCloseTo(144.841, 3);
    expect(meta[RS_META_SOURCE_MODE]).toBe(2);

    const custom = parseAirspaceOptions({
      location: "custom",
      locationLat: "37.7749",
      locationLon: "-122.4194",
      locationName: "San Francisco",
    });
    expect(custom.location.name).toBe("San Francisco");
    const sfMeta = packAirspaceSlots(undefined, frame, custom, 1, 2)[0]!;
    expect(sfMeta[RS_META_RECV_LAT] * 180 - 90).toBeCloseTo(37.7749, 3);
    expect(sfMeta[RS_META_RECV_LON] * 360 - 180).toBeCloseTo(-122.4194, 3);
  });
});