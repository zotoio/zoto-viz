import {
  formatAirspaceLocationTitle,
  pluginConfigFromLocationDoc,
} from "../../../plugins/sdk/rtl-sdr-airspace-location";
import { setAirspaceLocationIntent } from "../graph/rtl-sdr-airspace-location-intent";
import { apiFetch } from "../core/http";
import { writePluginConfig } from "./plugin";

type LocationPreset = {
  name: string;
  lat: number;
  lon: number;
  country?: string;
};

type GeocodeResult = {
  name: string;
  displayName: string;
  lat: number;
  lon: number;
  country?: string;
};

type LocationDoc = {
  source?: "local" | "virtual";
  lat?: number;
  lon?: number;
  name?: string;
  rangeNm?: number;
  presets?: LocationPreset[];
};

const DEFAULT_PRESETS: readonly LocationPreset[] = [
  { name: "Sydney", lat: -33.874, lon: 151.206, country: "Australia" },
  { name: "London Heathrow", lat: 51.47, lon: -0.4543, country: "UK" },
  { name: "New York JFK", lat: 40.6413, lon: -73.7781, country: "USA" },
  { name: "Tokyo Haneda", lat: 35.5494, lon: 139.7798, country: "Japan" },
  { name: "Los Angeles", lat: 33.9416, lon: -118.4085, country: "USA" },
  { name: "Paris", lat: 49.0097, lon: 2.5479, country: "France" },
];

const API_BASE = "/api/plugins/rtl-sdr-airspace";

function canCallApi(): boolean {
  if (typeof fetch !== "function") return false;
  if (typeof process !== "undefined" && process.env.VITEST === "true") return false;
  const env =
    typeof import.meta !== "undefined"
      ? (import.meta as ImportMeta & { env?: { VITEST?: boolean; MODE?: string } }).env
      : undefined;
  return !env?.VITEST && env?.MODE !== "test";
}

export function mountRtlSdrLocationSection(host: HTMLElement): void {
  const sec = document.createElement("div");
  sec.className = "sec";
  sec.setAttribute("data-rtlsdr-location-panel", "1");

  const title = document.createElement("div");
  title.className = "sec-title";
  title.textContent = "ADS-B Source & Virtual Location";

  const statusLine = document.createElement("div");
  statusLine.className = "sec-hint";
  statusLine.textContent = "Loading active location…";

  const modeRow = document.createElement("div");
  modeRow.className = "sec-controls";
  modeRow.style.display = "flex";
  modeRow.style.gap = "6px";
  modeRow.style.marginTop = "6px";

  const localBtn = document.createElement("button");
  localBtn.type = "button";
  localBtn.className = "pill";
  localBtn.textContent = "Local RTL-SDR";
  localBtn.setAttribute("data-rtlsdr-mode", "local");

  const virtualBtn = document.createElement("button");
  virtualBtn.type = "button";
  virtualBtn.className = "pill";
  virtualBtn.textContent = "Virtual ADS-B Location";
  virtualBtn.setAttribute("data-rtlsdr-mode", "virtual");

  modeRow.append(localBtn, virtualBtn);

  const searchRow = document.createElement("div");
  searchRow.style.display = "flex";
  searchRow.style.gap = "6px";
  searchRow.style.marginTop = "8px";

  const input = document.createElement("input");
  input.type = "search";
  input.placeholder = "Search place, airport, or lat, lon…";
  input.style.flex = "1";
  input.style.minWidth = "0";
  input.setAttribute("data-rtlsdr-place-search", "1");

  const searchBtn = document.createElement("button");
  searchBtn.type = "button";
  searchBtn.className = "pill";
  searchBtn.textContent = "Search";
  searchBtn.setAttribute("data-rtlsdr-place-search-btn", "1");

  searchRow.append(input, searchBtn);

  const suggestions = document.createElement("div");
  suggestions.style.display = "none";
  suggestions.style.flexDirection = "column";
  suggestions.style.gap = "4px";
  suggestions.style.marginTop = "6px";
  suggestions.setAttribute("data-rtlsdr-suggestions", "1");

  const presetsLabel = document.createElement("div");
  presetsLabel.className = "sec-hint";
  presetsLabel.style.marginTop = "8px";
  presetsLabel.textContent = "Quick presets:";

  const presetsRow = document.createElement("div");
  presetsRow.style.display = "flex";
  presetsRow.style.flexWrap = "wrap";
  presetsRow.style.gap = "5px";
  presetsRow.style.marginTop = "4px";

  let currentDoc: LocationDoc = {
    source: "local",
    lat: -33.874,
    lon: 151.206,
    name: "Sydney, Australia",
    rangeNm: 45,
  };

  function paintState(doc: LocationDoc): void {
    currentDoc = { ...currentDoc, ...doc };
    const isVirtual = currentDoc.source === "virtual";
    localBtn.classList.toggle("on", !isVirtual);
    virtualBtn.classList.toggle("on", isVirtual);
    const lat = typeof currentDoc.lat === "number" ? currentDoc.lat.toFixed(3) : "-33.874";
    const lon = typeof currentDoc.lon === "number" ? currentDoc.lon.toFixed(3) : "151.206";
    const label = isVirtual ? "Virtual Web ADS-B" : "Local RTL-SDR";
    statusLine.textContent = `${label} · ${currentDoc.name || "Sydney"} (${lat}°, ${lon}°)`;
  }

  function mirrorPluginConfig(doc: LocationDoc): void {
    try {
      writePluginConfig("rtl-sdr-airspace", pluginConfigFromLocationDoc(doc));
    } catch {
      /* ignore storage failures */
    }
  }

  async function saveLocation(patch: Record<string, unknown>): Promise<void> {
    if (!canCallApi()) {
      paintState(patch as LocationDoc);
      mirrorPluginConfig({ ...currentDoc, ...(patch as LocationDoc) });
      return;
    }
    statusLine.textContent = "Updating location…";
    try {
      const res = await apiFetch(`${API_BASE}/location`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      if (res.ok) {
        const doc = (await res.json()) as LocationDoc & {
          title?: string;
          airport?: string;
          iata?: string;
          city?: string;
          country?: string;
        };
        paintState(doc);
        mirrorPluginConfig(doc);
        if (typeof doc.lat === "number" && typeof doc.lon === "number") {
          setAirspaceLocationIntent({
            lat: doc.lat,
            lon: doc.lon,
            name: doc.name || "",
            title:
              doc.title ||
              formatAirspaceLocationTitle({
                airport: doc.airport,
                iata: doc.iata,
                city: doc.city,
                country: doc.country,
                name: doc.name,
              }),
            airport: doc.airport,
            iata: doc.iata,
            city: doc.city,
            country: doc.country,
            source: doc.source === "virtual" ? "virtual" : "local",
          });
        }
      } else {
        statusLine.textContent = `Location update failed (${res.status}).`;
      }
    } catch {
      statusLine.textContent = "Location update failed (offline).";
    }
  }

  async function runGeocode(): Promise<void> {
    const q = input.value.trim();
    if (!q) return;
    if (!canCallApi()) return;
    searchBtn.disabled = true;
    searchBtn.textContent = "…";
    try {
      const res = await apiFetch(`${API_BASE}/geocode?q=${encodeURIComponent(q)}`);
      const doc = (await res.json()) as { results?: GeocodeResult[] };
      const rows = Array.isArray(doc.results) ? doc.results : [];
      suggestions.replaceChildren();
      if (!rows.length) {
        suggestions.style.display = "flex";
        const empty = document.createElement("div");
        empty.className = "sec-hint";
        empty.textContent = `No locations found for "${q}".`;
        suggestions.append(empty);
      } else {
        suggestions.style.display = "flex";
        for (const r of rows) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "pill";
          btn.style.textAlign = "left";
          btn.textContent = `${r.name} (${r.lat.toFixed(3)}°, ${r.lon.toFixed(3)}°)`;
          btn.title = r.displayName;
          btn.addEventListener("click", () => {
            suggestions.style.display = "none";
            input.value = r.name;
            void saveLocation({ source: "virtual", lat: r.lat, lon: r.lon, name: r.name });
          });
          suggestions.append(btn);
        }
      }
    } catch {
      suggestions.style.display = "none";
    } finally {
      searchBtn.disabled = false;
      searchBtn.textContent = "Search";
    }
  }

  localBtn.addEventListener("click", () => {
    void saveLocation({ source: "local" });
  });
  virtualBtn.addEventListener("click", () => {
    void saveLocation({
      source: "virtual",
      lat: currentDoc.lat ?? -33.874,
      lon: currentDoc.lon ?? 151.206,
      name: currentDoc.name ?? "Sydney",
    });
  });
  searchBtn.addEventListener("click", () => {
    void runGeocode();
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void runGeocode();
    }
  });

  for (const p of DEFAULT_PRESETS) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "pill";
    chip.textContent = p.name;
    chip.setAttribute("data-rtlsdr-preset", p.name);
    chip.addEventListener("click", () => {
      suggestions.style.display = "none";
      input.value = p.name;
      void saveLocation({ source: "virtual", lat: p.lat, lon: p.lon, name: p.name });
    });
    presetsRow.append(chip);
  }

  sec.append(title, statusLine, modeRow, searchRow, suggestions, presetsLabel, presetsRow);
  host.append(sec);

  paintState(currentDoc);
  if (canCallApi()) {
    void apiFetch(`${API_BASE}/location`)
      .then((res) => (res.ok ? res.json() : null))
      .then((doc: LocationDoc | null) => {
        if (doc) paintState(doc);
      })
      .catch(() => {
        /* keep default label */
      });
  }
}
