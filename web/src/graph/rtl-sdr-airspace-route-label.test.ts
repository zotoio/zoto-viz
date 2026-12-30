import * as THREE from "three";
import { afterEach, describe, expect, it } from "vitest";
import { createAirspaceOverlay, formatRouteLine, type AircraftLabelInput } from "./rtl-sdr-airspace-overlay";

describe("formatRouteLine", () => {
  it("formats both cities as From → To", () => {
    expect(formatRouteLine("Sydney", "Melbourne")).toBe("Sydney → Melbourne");
    expect(formatRouteLine("  Brisbane  ", " Sydney ")).toBe("Brisbane → Sydney");
  });

  it("formats a single known city without a blank opposite side", () => {
    expect(formatRouteLine("Dubai", undefined)).toBe("Dubai →");
    expect(formatRouteLine("Dubai", "")).toBe("Dubai →");
    expect(formatRouteLine(undefined, "London")).toBe("→ London");
    expect(formatRouteLine("", "London")).toBe("→ London");
  });

  it("returns empty when route data is missing (no lone arrow or undefined)", () => {
    expect(formatRouteLine()).toBe("");
    expect(formatRouteLine(undefined, undefined)).toBe("");
    expect(formatRouteLine("", "")).toBe("");
    expect(formatRouteLine("   ", "  ")).toBe("");
  });
});

describe("aircraft label route rendering", () => {
  let container: HTMLDivElement;
  let overlay: ReturnType<typeof createAirspaceOverlay>;

  afterEach(() => {
    overlay?.dispose();
    container?.remove();
  });

  function renderLabel(partial: Partial<AircraftLabelInput> & Pick<AircraftLabelInput, "hash">): HTMLElement {
    container = document.createElement("div");
    Object.defineProperty(container, "clientWidth", { value: 1280 });
    Object.defineProperty(container, "clientHeight", { value: 720 });
    document.body.appendChild(container);
    overlay = createAirspaceOverlay();
    const cam = new THREE.PerspectiveCamera(46, 16 / 9, 2, 32000);
    cam.position.set(0, 400, 900);
    cam.lookAt(0, 80, 0);
    cam.updateMatrixWorld(true);
    const ac: AircraftLabelInput = {
      callsign: "QFA547",
      airlineName: "Qantas",
      aircraftType: "B738",
      hudAccent: "#ff0",
      x: 0,
      y: 120,
      z: 0,
      altFt: 36000,
      gsKt: 465,
      heading: 170,
      vertRateFpm: 0,
      lat: -33.66,
      lon: 151.12,
      isFollowed: false,
      opacity: 1,
      ...partial,
    };
    overlay.render({
      container,
      camera: cam,
      aircraft: [ac],
      showAircraftLabels: true,
      showGroundLabels: false,
      isFollowShot: false,
      surfaceYAt: () => 0,
      hud: {
        source: "sim",
        live: false,
        simulated: true,
        locationName: "Sydney",
        locationTitle: "Sydney Kingsford Smith (SYD) · Sydney, Australia",
        locationAirport: "Sydney Kingsford Smith",
        locationIata: "SYD",
        locationCity: "Sydney",
        locationCountry: "Australia",
        lat: -33.874,
        lon: 151.206,
        aircraftCount: 1,
        cameraPhase: "overview",
        mode: "adsb",
        rangeKm: 50,
      },
    });
    const airportTitle = container.querySelector("[data-airspace-title-airport='1']") as HTMLElement | null;
    expect(airportTitle?.textContent).toBe("Sydney Kingsford Smith (SYD) · Sydney, Australia");
    const el = container.querySelector("[data-airspace-aircraft-label='1']") as HTMLElement | null;
    expect(el).toBeTruthy();
    return el!;
  }

  it("renders From → To when both cities are present", () => {
    const el = renderLabel({ hash: 1, originCity: "Brisbane", destinationCity: "Sydney" });
    expect(el.textContent).toContain("Brisbane → Sydney");
    expect(el.querySelector(".rs-ac-route")?.textContent).toBe("Brisbane → Sydney");
  });

  it("renders a one-sided route without blank undefined text", () => {
    const el = renderLabel({ hash: 2, originCity: "Dubai" });
    expect(el.textContent).toContain("Dubai →");
    expect(el.textContent).not.toContain("undefined");
    expect(el.querySelector(".rs-ac-route")?.textContent).toBe("Dubai →");
  });

  it("omits the route row entirely when cities are missing", () => {
    const el = renderLabel({ hash: 3 });
    expect(el.querySelector(".rs-ac-route")).toBeNull();
    expect(el.textContent).toContain("QFA547");
    expect(el.textContent).not.toMatch(/Brisbane|Sydney|Melbourne|undefined/);
  });

  it("does not rewrite innerHTML when the formatted label is unchanged", () => {
    const el = renderLabel({ hash: 4, originCity: "Sydney", destinationCity: "Melbourne" });
    const firstHtml = el.innerHTML;
    const before = el.dataset.sig;
    const marker = "route-sig-stable";
    el.setAttribute("data-test-marker", marker);
    const cam = new THREE.PerspectiveCamera(46, 16 / 9, 2, 32000);
    cam.position.set(0, 400, 900);
    cam.lookAt(0, 80, 0);
    cam.updateMatrixWorld(true);
    overlay.render({
      container,
      camera: cam,
      aircraft: [
        {
          hash: 4,
          callsign: "QFA547",
          airlineName: "Qantas",
          aircraftType: "B738",
          hudAccent: "#ff0",
          x: 0,
          y: 120,
          z: 0,
          altFt: 36000,
          gsKt: 465,
          heading: 170,
          vertRateFpm: 0,
          lat: -33.66,
          lon: 151.12,
          originCity: "Sydney",
          destinationCity: "Melbourne",
          isFollowed: false,
          opacity: 1,
        },
      ],
      showAircraftLabels: true,
      showGroundLabels: false,
      isFollowShot: false,
      surfaceYAt: () => 0,
      hud: {
        source: "sim",
        live: false,
        simulated: true,
        locationName: "Sydney",
        locationTitle: "Sydney Kingsford Smith (SYD) · Sydney, Australia",
        locationAirport: "Sydney Kingsford Smith",
        locationIata: "SYD",
        locationCity: "Sydney",
        locationCountry: "Australia",
        lat: -33.874,
        lon: 151.206,
        aircraftCount: 1,
        cameraPhase: "overview",
        mode: "adsb",
        rangeKm: 50,
      },
    });
    // Same sig → innerHTML left alone (marker attribute survives).
    expect(el.dataset.sig).toBe(before);
    expect(el.innerHTML).toBe(firstHtml);
    expect(el.getAttribute("data-test-marker")).toBe(marker);
  });
});
