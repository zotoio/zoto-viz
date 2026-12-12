import { describe, expect, it } from "vitest";
import { ingestRtlFeed, packAirspaceSlots, parseAirspaceOptions, resetAirspaceTracks } from "./airspace";
import { aircraftColour, harmonyHues } from "./munsell";
import type { VizDataFrame } from "../../../sdk/viz-contract";

describe("rtl-sdr-airspace pack", () => {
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

  it("Munsell harmony returns distinct hues", () => {
    const hues = harmonyHues("Y");
    expect(new Set(hues).size).toBeGreaterThan(1);
    const [r, g, b] = aircraftColour(12000, 500, "Y");
    expect(r + g + b).toBeGreaterThan(0.5);
  });
});