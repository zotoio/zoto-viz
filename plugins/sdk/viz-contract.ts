/**
 * Standalone viz frame contract for plugin packs (zero runtime imports).
 * Copy or type-only-import this file from shipped zips; never import host internals.
 */

/** Bump when frame slice shapes or semantics change. */
export const VIZ_CONTRACT_VERSION = 2;

/**
 * Host → sandbox tick when `viz.presentTick` is true in plugin.yml.
 * Delivered once per sandbox per display frame (mosaic panes may share one sandbox).
 */
export interface VizPresentTick {
  /** rAF / vsync timestamp in milliseconds (`performance.now()` clock). */
  frameMs: number;
  /**
   * **Pack id** (`plugins/src/<id>/`), not a view-instance id or mosaic slot id.
   * Field reserved until Andrew decides the sandbox model (one sandbox per tile vs
   * per pack); semantics will be re-scoped together with `aspect` when that lands.
   */
  tileId: string;
  /**
   * Host sky clock in seconds (`scene.skyTime()` / shader `uTime`): monotonic (never
   * decreases), global across views, always sent on present ticks. Per-frame `dt` is
   * clamped to 0.25 s **before** speed scaling; the integrated rate follows the motion
   * speed slider and scene pulse (up to **2.4×** extra at full pulse, same as the sky).
   */
  pluginClock?: number;
  /**
   * Width/height of the **stage tile** the sandbox is drawing into (`w / h`), not the
   * hidden iframe size. In mosaic layout the host currently uses the main scene camera
   * aspect while this field is reserved. Re-scoped with `tileId` after the sandbox model
   * decision; do not use `innerWidth`/`innerHeight` alone in the iframe.
   */
  aspect?: number;
  /**
   * Device-pixel area (w * h) of the same stage tile, so a pack can size its world to the
   * pane (a 5120x1440 wall gets a bigger scene than a small mosaic pane).
   */
  pixels?: number;
}

export interface VizPacketSample {
  /** Uppercased protocol label from the decimated capture slice (e.g. TCP, UDP). */
  proto: string;
  /** Representative packet size in bytes for this sample row. */
  size: number;
  /** Size scaled to 0..1 for sky fields (no graph walk). */
  field: number;
}

export interface VizRfBeacon {
  /** SSID or placeholder label for the RF row. */
  ssid: string;
  /** Normalized RSSI 0..1 from the host (`normalizeRssi`; 1 is strongest). */
  rssi: number;
  /** Wi-Fi channel number. */
  channel: number;
}

export interface VizLinkSample {
  /** Talker id for the source host (same id space as `talkers[].id`). */
  src: string;
  /** Talker id for the destination host. */
  dst: string;
  /** Directional sent-packet rate over the frame window (sent packets/s). */
  rate: number;
}

export interface VizTalkerSample {
  /** Stable talker id (often IP or alias). */
  id: string;
  /** With live flow rates: summed directional sent packets/s for the host (same units as `links[].rate`). When no host has live rates, the whole top-K uses lifetime packet counts — never both in one frame. */
  rate: number;
  /** Role bucket: gateway, internet, lan, self, etc. */
  role: string;
  /** Per-host failed-connection ratio 0..1 (RST/refused over SYN attempts in the window). Present on v2 frames when link collection is enabled and the host reports conn_fail; omitted when link collection is off. */
  failed?: number;
}

export interface VizHeadline {
  /** Stable headline id from the bound source. */
  id: string;
  /** Short source label shown in the feed chrome. */
  label: string;
  /** Primary headline text. */
  text: string;
  /** Optional kind tag from the source parser. */
  kind?: string;
  /** Optional longer summary or blurb. */
  summary?: string;
  /** Optional image URL for rich headlines. */
  image?: string;
}

/** Compact this-host SYS gauges (0..1). Missing views stay 0. */
export interface VizSysTelemetry {
  /** CPU load on the monitor host hub device. */
  cpu: number;
  /** Memory pressure on the monitor host. */
  mem: number;
  /** Disk utilization on the monitor host. */
  disk: number;
  /** GPU utilization when exposed by the host view. */
  gpu: number;
  /** Package temperature normalized 0..1. */
  temp: number;
  /** Power draw normalized 0..1 (RAPL / GPU watts). */
  watts: number;
  /** PSI memory stall pressure 0..1. */
  psi: number;
  /** Open socket count scaled 0..1. */
  sockets: number;
  /** Failed systemd units on the monitor host, divided by 4 and clamped 0..1 (machine-wide). */
  failed: number;
  /** Recent udev events scaled 0..1. */
  udev: number;
}

/** Optional pack hooks implemented on `window.zoto` in the plugin iframe. */
export interface VizZotoPluginHooks {}

/** Host-decimated snapshot delivered to viz.read plugins each frame. */
export interface VizDataFrame {
  /** Present on v2 frames from the host; v1 plugin deliveries omit this key. Matches {@link VIZ_CONTRACT_VERSION} on v2 host-built frames. */
  contract?: number;
  /** Monotonic frame time in seconds. */
  t: number;
  /** Delta since the previous delivered frame in seconds. */
  dt: number;
  /** Master audio level 0..1. */
  audio: number;
  /** Decimated protocol/size samples (no per-packet host field). */
  packets: VizPacketSample[];
  /** Wi-Fi / RF beacon rows from the watch slice. */
  rf: VizRfBeacon[];
  /** Top talkers by traffic. In live mode, `rate` is the sum of directional sent flow packet rates (sent packets/s) for that host; when no flow rates exist, the whole top-K uses lifetime `packets` counts instead (never mixed in one frame). */
  talkers: VizTalkerSample[];
  /** Directional host-pair rates (v2). When the monitor enables link collection, always present (use {@link EMPTY_VIZ_LINKS} when none qualify). Omitted entirely when link collection is disabled. */
  links?: VizLinkSample[];
  /** Count of pair rows dropped by the top-N cap (v2). Present when {@link links} is present and pairs were dropped; omitted when zero. */
  linksDropped?: number;
  /** Headlines from bound sources (HN, RSS, etc.). */
  headlines: VizHeadline[];
  /** True when any slice was filled from viz.idle (host fixture or inline seed). */
  demo?: boolean;
  /** Per-slice flags for idle-filled slices — drives pack-specific HUD demo cues. */
  demoSlices?: Partial<Record<"packets" | "rf" | "talkers" | "headlines", true>>;
  /** Linux SYS gauges for holotable / CIC plugins. */
  sys?: VizSysTelemetry;
  /** Optional spectrum bins (low frequency first) for analyser skies. */
  spectrum?: number[];
  /** RTL-SDR plugin feed (ADS-B aircraft + optional spectrum sweep metadata). */
  rtlsdr?: VizRtlSdrFeed;
}

export interface VizRtlSdrAircraft {
  icao: string;
  callsign: string;
  lat: number;
  lon: number;
  altFt: number;
  /**
   * True track / heading in degrees. May be omitted or null when ADS-B has no
   * track — consumers must NOT treat missing as 0° (North).
   */
  track?: number | null;
  gsKt: number;
  vertRateFpm: number;
  /** Normalised signal strength 0..1. */
  rssi: number;
  /** True when alt_baro == "ground" or the provider marks the aircraft on the ground. */
  onGround?: boolean;
  /** Seconds since the last position fix (`seen_pos` from readsb / ADS-B). */
  seenPos?: number | null;
  /** Optional 4-digit transponder squawk code. */
  squawk?: string;
  /** Optional ICAO aircraft type designator (e.g. B738, A320, SF34). */
  aircraftType?: string;
  /** Optional registration tail number (e.g. VH-VXM). */
  reg?: string;
  /** Optional published route origin city (from callsign lookup; never fabricated for live traffic). */
  originCity?: string;
  /** Optional published route destination city. */
  destinationCity?: string;
  /** Optional origin IATA airport code. */
  originIata?: string;
  /** Optional destination IATA airport code. */
  destinationIata?: string;
}

export interface VizRtlSdrWeather {
  weatherCode: number;
  cloudCover: number;
  isDay: boolean;
  precipMm: number;
  visibilityM: number;
  windSpeedKmh: number;
  solarElevationDeg: number;
  description: string;
}

export interface VizRtlSdrFeed {
  mode: "adsb" | "spectrum";
  feed?: string;
  live: boolean;
  simulated: boolean;
  band?: "fm" | "ism915" | "dab" | "tv" | "cell900" | "airband";
  /** Active receiver source mode ("local" | "virtual" | "sim"). */
  source?: "local" | "virtual" | "sim";
  /** Human-readable place name for active receiver location. */
  locationName?: string;
  /** Airport name for the airspace title overlay. */
  locationAirport?: string;
  /** IATA code for the airspace title overlay. */
  locationIata?: string;
  /** City for the airspace title overlay. */
  locationCity?: string;
  /** Country for the airspace title overlay. */
  locationCountry?: string;
  /** Formatted title: `Airport (IATA) · City, Country`. */
  locationTitle?: string;
  /** Active radar / web ADS-B fetch radius in nautical miles. */
  rangeNm?: number;
  receiver: { lat: number; lon: number };
  weather?: VizRtlSdrWeather;
  aircraft: VizRtlSdrAircraft[];
  spectrum: number[];
  stats?: Record<string, unknown>;
  ts?: number;
}

/** Shared empty links slice for v2 frames when collection is on but no pairs qualify (no per-frame allocation). Always frozen in dev and production builds. */
export const EMPTY_VIZ_LINKS: readonly VizLinkSample[] = Object.freeze([]);

export const EMPTY_SYS_TELEMETRY: VizSysTelemetry = {
  cpu: 0,
  mem: 0,
  disk: 0,
  gpu: 0,
  temp: 0,
  watts: 0,
  psi: 0,
  sockets: 0,
  failed: 0,
  udev: 0,
};
