import { describe, expect, it } from "vitest";
import type { PluginField } from "../core/modes";
import { omitUnsetRtlSdrLocationKeys } from "./plugin-ui";

const fields: PluginField[] = [
  {
    key: "location",
    label: "location",
    type: "select",
    default: "local",
    values: [
      ["local", "Local"],
      ["melbourne", "Melbourne"],
      ["custom", "Custom"],
    ],
  },
  { key: "locationLat", label: "lat", type: "number", default: -33.874 },
  { key: "locationLon", label: "lon", type: "number", default: 151.206 },
  { key: "locationName", label: "name", type: "text", default: "" },
  { key: "rangeKm", label: "range", type: "number", default: 50 },
];

const baselines: Record<string, string> = {
  location: "local",
  locationLat: "-33.874",
  locationLon: "151.206",
  locationName: "",
};

describe("omitUnsetRtlSdrLocationKeys", () => {
  it("keeps a newly selected location even before DOM dirty markers update", () => {
    const out = omitUnsetRtlSdrLocationKeys(
      {
        location: "melbourne",
        locationLat: "-33.874",
        locationLon: "151.206",
        locationName: "",
        rangeKm: "50",
      },
      {
        fields,
        baselineFor: (k) => baselines[k],
        isStored: () => false,
      },
    );
    expect(out.location).toBe("melbourne");
    expect(out.locationLat).toBeUndefined();
    expect(out.rangeKm).toBe("50");
  });

  it("strips untouched location defaults when another knob changes", () => {
    const out = omitUnsetRtlSdrLocationKeys(
      {
        location: "local",
        locationLat: "-33.874",
        locationLon: "151.206",
        locationName: "",
        rangeKm: "80",
      },
      {
        fields,
        baselineFor: (k) => baselines[k],
        isStored: () => false,
      },
    );
    expect(out.location).toBeUndefined();
    expect(out.locationLat).toBeUndefined();
    expect(out.rangeKm).toBe("80");
  });

  it("preserves already-stored location keys even at baseline", () => {
    const out = omitUnsetRtlSdrLocationKeys(
      {
        location: "local",
        locationLat: "-33.874",
        locationLon: "151.206",
        locationName: "",
        rangeKm: "50",
      },
      {
        fields,
        baselineFor: (k) => baselines[k],
        isStored: (k) => k === "location",
      },
    );
    expect(out.location).toBe("local");
  });
});
