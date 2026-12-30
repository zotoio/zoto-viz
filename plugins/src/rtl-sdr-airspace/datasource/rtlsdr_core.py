"""RTL-SDR collectors: readsb ADS-B JSON, virtual web ADS-B, rtl_power sweeps, simulation."""
from __future__ import annotations

import json
import math
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

from service import paths, rtlsdr_location, rtlsdr_routes
from service.rtlsdr_feed import FEEDS, FeedMode

_WEATHER: Any = None


def _weather_mod() -> Any:
    global _WEATHER
    if _WEATHER is not None:
        return _WEATHER
    import importlib.util

    wpath = Path(__file__).with_name("weather.py")
    spec = importlib.util.spec_from_file_location("rtl_sdr_airspace_weather", wpath)
    if spec is None or spec.loader is None:
        raise ImportError(wpath)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    _WEATHER = mod
    return mod


SpectrumBand = Literal["fm", "ism915", "dab", "tv", "cell900", "airband"]
BANDS: dict[FeedMode, SpectrumBand] = {
    "spectrum_airband": "airband", "spectrum_fm": "fm", "spectrum_ism": "ism915",
    "spectrum_dab": "dab", "spectrum_tv": "tv", "spectrum_900": "cell900",
}
# MHz endpoints and maximum kHz bin width. Keep the whole band in one sweep.
# Airband and FM use 25 kHz so a voice or carrier is not smeared across a coarse bin.
SWEEPS: dict[SpectrumBand, tuple[float, float, int]] = {
    "airband": (118, 137, 25), "fm": (87.5, 108, 25), "ism915": (915, 928, 200),
    "dab": (174, 230, 100), "tv": (470, 694, 250), "cell900": (935, 960, 50),
}

# Sydney — default centre of the demo airspace.
DEFAULT_RECEIVER_LAT = -33.874
DEFAULT_RECEIVER_LON = 151.206

_READSB_GAIN = os.environ.get("ZOTO_VIZ_RTLSDR_GAIN", "-10").strip() or "-10"
_FEED_FILE = paths.config_dir() / "rtl-sdr-airspace-feed"


def feed_config_path() -> Path:
    return _FEED_FILE


def read_feed_mode() -> FeedMode:
    env = os.environ.get("ZOTO_VIZ_RTLSDR_FEED", "").strip().lower()
    if env in FEEDS:
        return env  # type: ignore[return-value]
    try:
        raw = _FEED_FILE.read_text(encoding="utf-8").strip().lower()
    except OSError:
        return "adsb"
    if raw in FEEDS:
        return raw  # type: ignore[return-value]
    return "adsb"


def write_feed_mode(mode: FeedMode) -> None:
    if mode not in FEEDS:
        raise ValueError(f"unknown feed mode: {mode}")
    _FEED_FILE.parent.mkdir(parents=True, exist_ok=True)
    _FEED_FILE.write_text(mode + "\n", encoding="utf-8")


def _tool(name: str) -> str | None:
    return shutil.which(name)


_RTL_USB_IDS: frozenset[tuple[int, int]] = frozenset(
    {
        (0x0BDA, 0x2838),
        (0x0BDA, 0x2832),
    }
)


def usb_rtlsdr_present() -> bool:
    """Non-intrusive USB presence check (works even when readsb already holds the device)."""
    sysfs = Path("/sys/bus/usb/devices")
    if not sysfs.is_dir():
        return False
    for entry in sysfs.iterdir():
        try:
            vid = int((entry / "idVendor").read_text(encoding="utf-8").strip(), 16)
            pid = int((entry / "idProduct").read_text(encoding="utf-8").strip(), 16)
        except (OSError, ValueError):
            continue
        if (vid, pid) in _RTL_USB_IDS:
            return True
    return False


def dongle_available() -> bool:
    if os.environ.get("ZOTO_VIZ_RTLSDR_FORCE_SIM", "").strip().lower() in ("1", "true", "yes", "on"):
        return False
    if usb_rtlsdr_present():
        return True
    probe = _tool("rtl_test")
    if probe is None:
        return False
    try:
        proc = subprocess.run(
            [probe, "-t"],
            capture_output=True,
            text=True,
            timeout=8,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return False
    out = (proc.stdout or "") + (proc.stderr or "")
    return proc.returncode == 0 and "Found" in out


def _optional_float(v: Any) -> float | None:
    """Parse a numeric ADS-B field, preserving missing / non-numeric as None."""
    if v is None:
        return None
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def _parse_on_ground(row: dict[str, Any], alt_baro: Any) -> bool:
    if alt_baro == "ground":
        return True
    for key in ("ground", "on_ground", "onground"):
        raw = row.get(key)
        if isinstance(raw, bool):
            return raw
        if isinstance(raw, (int, float)):
            return bool(raw)
        if isinstance(raw, str) and raw.strip().lower() in ("1", "true", "yes", "ground"):
            return True
    return False


def parse_aircraft_json(text: str) -> list[dict[str, Any]]:
    try:
        doc = json.loads(text)
    except json.JSONDecodeError:
        return []
    rows = doc.get("aircraft") if isinstance(doc, dict) else None
    if not isinstance(rows, list):
        return []
    out: list[dict[str, Any]] = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        hex_id = str(row.get("hex") or "").strip().lower()
        lat = row.get("lat")
        lon = row.get("lon")
        if not hex_id or lat is None or lon is None:
            continue
        try:
            lat_f = float(lat)
            lon_f = float(lon)
        except (TypeError, ValueError):
            continue
        flight = row.get("flight")
        callsign = str(flight).strip() if flight is not None else ""
        alt_baro = row.get("alt_baro")
        alt_geom = row.get("geom_alt") if "geom_alt" in row else row.get("alt_geom")
        on_ground = _parse_on_ground(row, alt_baro)
        if on_ground:
            alt_ft = 0.0
        else:
            alt = alt_geom if alt_geom is not None else alt_baro
            try:
                alt_ft = float(alt) if alt is not None else 0.0
            except (TypeError, ValueError):
                alt_ft = 0.0
        # Never default missing track to 0° (North) — omit so the client freezes last heading.
        track = _optional_float(row.get("track"))
        gs = _float(row.get("gs"), _float(row.get("speed"), 0.0))
        vr = _float(row.get("baro_rate"), _float(row.get("geom_rate"), 0.0))
        rssi_db = _float(row.get("rssi"), -30.0)
        seen_pos = _optional_float(row.get("seen_pos"))
        if seen_pos is None:
            seen_pos = _optional_float(row.get("seen"))
        item: dict[str, Any] = {
            "icao": hex_id,
            "callsign": callsign,
            "lat": lat_f,
            "lon": lon_f,
            "altFt": alt_ft,
            "gsKt": gs,
            "vertRateFpm": vr,
            "rssiDb": rssi_db,
            "onGround": on_ground,
        }
        if track is not None:
            item["track"] = track % 360.0
        if seen_pos is not None:
            item["seenPos"] = max(0.0, seen_pos)
        squawk = str(row.get("squawk") or "").strip()
        if squawk:
            item["squawk"] = squawk
        ac_type = str(row.get("t") or "").strip().upper()
        if ac_type:
            item["aircraftType"] = ac_type
        reg = str(row.get("r") or "").strip().upper()
        if reg:
            item["reg"] = reg
        out.append(item)
    return out


# Drop position reports older than this (readsb `seen_pos` seconds since last fix).
STALE_SEEN_POS_S = 15.0
# Treat lat/lon as unchanged below ~4 m (≈ 3.6e-5°).
_POS_DEDUP_DEG = 3.6e-5


def filter_stale_aircraft_positions(
    rows: list[dict[str, Any]],
    last_accepted: dict[str, tuple[float, float, float | None]],
    *,
    stale_seen_pos_s: float = STALE_SEEN_POS_S,
) -> list[dict[str, Any]]:
    """
    Drop or hold stale / duplicate ADS-B positions so re-polled unchanged frames never
    re-advance the client trajectory. Mutates `last_accepted` in place keyed by ICAO.
    """
    out: list[dict[str, Any]] = []
    for row in rows:
        icao = str(row.get("icao") or "").strip().lower()
        if not icao:
            continue
        try:
            lat = float(row["lat"])
            lon = float(row["lon"])
        except (KeyError, TypeError, ValueError):
            continue
        seen_pos = row.get("seenPos")
        try:
            seen_f = float(seen_pos) if seen_pos is not None else None
        except (TypeError, ValueError):
            seen_f = None
        if seen_f is not None and seen_f > stale_seen_pos_s:
            # Keep last accepted coordinates if we have them; otherwise skip entirely.
            prev = last_accepted.get(icao)
            if prev is None:
                continue
            held = dict(row)
            held["lat"], held["lon"] = prev[0], prev[1]
            if prev[2] is not None:
                held["seenPos"] = prev[2]
            out.append(held)
            continue
        prev = last_accepted.get(icao)
        if prev is not None:
            dlat = abs(lat - prev[0])
            dlon = abs(lon - prev[1])
            same_pos = dlat < _POS_DEDUP_DEG and dlon < _POS_DEDUP_DEG
            # `seenPos` is age-since-fix (seconds), NOT a fix id — equal ages on distinct
            # coordinates are legitimate fresh reports. Only hold when position is unchanged.
            if same_pos:
                held = dict(row)
                held["lat"], held["lon"] = prev[0], prev[1]
                if prev[2] is not None:
                    held["seenPos"] = prev[2]
                out.append(held)
                continue
        last_accepted[icao] = (lat, lon, seen_f)
        out.append(row)
    # Drop ICAOs that disappeared so a later reappearance is treated as fresh.
    live = {str(r.get("icao") or "").strip().lower() for r in out}
    for key in list(last_accepted.keys()):
        if key not in live:
            del last_accepted[key]
    return out


def _csv_power_samples(text: str) -> list[tuple[float, float]]:
    samples: list[tuple[float, float]] = []
    for ln in text.splitlines():
        parts = ln.split(",")
        if len(parts) < 7:
            continue
        try:
            start, step = float(parts[2]), float(parts[4])
        except ValueError:
            continue
        if not math.isfinite(start) or not math.isfinite(step) or step <= 0:
            continue
        for i, cell in enumerate(parts[6:]):
            try:
                db = float(cell)
            except ValueError:
                continue
            if math.isfinite(db):
                samples.append((start + i * step, db))
    return samples


def spectrum_peak_mhz(text: str, band: SpectrumBand) -> float | None:
    """Strongest raw bin before the 63-bin display pool. None when the sweep is quiet."""
    low, high, _ = SWEEPS[band]
    low_hz, high_hz = low * 1e6, high * 1e6
    picked = [(hz, db) for hz, db in _csv_power_samples(text) if low_hz <= hz < high_hz]
    if not picked:
        return None
    floor = sorted(db for _, db in picked)[len(picked) // 10]
    best_hz, best_db = max(picked, key=lambda item: item[1])
    if best_db - floor < 3:
        return None
    return best_hz / 1e6


def parse_rtl_power_csv(text: str, *, band: SpectrumBand | None = None, max_bins: int = 63) -> list[float]:
    """Peak-pool by frequency, not CSV position: hops can overlap or arrive out of order."""
    samples = _csv_power_samples(text)
    if not samples or max_bins < 1:
        return []
    if band:
        low, high, _ = SWEEPS[band]
        low, high = low * 1e6, high * 1e6
        samples = [(hz, db) for hz, db in samples if low <= hz < high]
        if not samples:
            return []
    else:
        low = min(samples)[0]
        high = max(samples)[0] + 1
        max_bins = min(max_bins, len(samples))
    # A busy broadcast band can be more than half occupied. Use the lower
    # decile as the reference and don't amplify small noise-floor fluctuations.
    power = sorted(db for _, db in samples)
    floor = power[len(power) // 10]
    span = max(12.0, power[-1] - floor)
    result = [0.0] * max_bins
    for hz, db in samples:
        idx = min(max_bins - 1, int((hz - low) * max_bins / (high - low)))
        result[idx] = max(result[idx], (db - floor) / span)
    return result


def _float(v: Any, default: float) -> float:
    try:
        return float(v)
    except (TypeError, ValueError):
        return default


def _rssi_norm(db: float) -> float:
    return max(0.0, min(1.0, (db + 35.0) / 25.0))


def _regional_callsigns(lat: float, lon: float) -> list[tuple[str, str, str, str]]:
    """Return 5 region-authentic `(icao, callsign, type, squawk)` tuples for fallback demo traffic."""
    if lat < -10 and lon > 110:
        # Australia / NZ (Sydney, Melbourne, Brisbane, Auckland)
        return [
            ("7c5b34", "RXA123", "SF34", "3104"),
            ("7c4519", "VOZ876", "B738", "4217"),
            ("c81a42", "ANZ104", "A20N", "5120"),
            ("7c2f41", "JST414", "A320", "2541"),
            ("7c6db2", "QFA547", "B738", "1402"),
        ]
    if 35 <= lat <= 62 and -12 <= lon <= 30:
        # Europe (London Heathrow, Paris, Frankfurt)
        return [
            ("406b12", "BAW117", "B77W", "2214"),
            ("4009c8", "VIR45", "A35K", "4102"),
            ("3944f1", "AFR1680", "A320", "3318"),
            ("8963e4", "UAE007", "A388", "5240"),
            ("06a12f", "QTR003", "B77W", "1455"),
        ]
    if 24 <= lat <= 50 and -130 <= lon <= -65:
        # North America (JFK, LAX, SFO)
        return [
            ("a1b2c3", "UAL901", "B738", "2104"),
            ("a4d5e6", "DAL412", "A321", "4410"),
            ("a7f809", "AAL108", "B77W", "3512"),
            ("a91234", "SWA882", "B738", "1744"),
            ("7c6db2", "QFA11", "A388", "5122"),
        ]
    # Asia-Pacific / Middle East (Tokyo, Singapore, Dubai)
    return [
        ("84a120", "ANA215", "B789", "2410"),
        ("85b340", "JAL043", "B77W", "3125"),
        ("76cd11", "SIA636", "A359", "4218"),
        ("780a44", "CPA504", "A359", "5140"),
        ("8963e4", "UAE318", "A388", "1305"),
    ]


@dataclass
class SimState:
    t0: float = field(default_factory=time.time)
    phase: float = 0.0
    _last_mono: float = field(default_factory=time.monotonic)

    def step(self, dt: float | None = None) -> None:
        now = time.monotonic()
        if dt is None:
            real_dt = max(0.05, min(3.0, now - self._last_mono))
            self.phase += real_dt
        else:
            self.phase += dt
        self._last_mono = now

    def aircraft(
        self,
        center_lat: float = DEFAULT_RECEIVER_LAT,
        center_lon: float = DEFAULT_RECEIVER_LON,
    ) -> list[dict[str, Any]]:
        """
        Generate 5 smooth, physically coherent demo flights spanning distinct flight levels:
        3,200 ft (low approach), 11,500 ft (climb), 18,500 ft (mid descent),
        24,000 ft (FL240 cruise), and 36,000 ft (FL360 high cruise).
        Reported `gsKt`, `track`, and `vertRateFpm` match exact path derivatives so
        client-side dead-reckoning produces silky-smooth, zero-stutter motion.
        """
        t = self.phase
        ident = _regional_callsigns(center_lat, center_lon)
        # (p0, radius_m, omega_rad_s, base_alt_ft, alt_amp_ft, alt_freq, rssi_db)
        # Note: omega * radius_m == real airspeed in m/s (~100..240 m/s = 195..465 kt!)
        orbits = [
            (0.25, 11_500.0, 0.0088, 3_200.0, 320.0, 0.032, -16.5),   # ~197 kt low coastal approach
            (1.45, 17_200.0, -0.0094, 11_500.0, 850.0, 0.028, -19.0), # ~315 kt regional climb
            (2.75, 22_000.0, 0.0089, 18_500.0, 720.0, 0.024, -21.5),  # ~381 kt mid descent
            (4.05, 27_500.0, -0.0079, 24_000.0, 420.0, 0.020, -18.2), # ~422 kt FL240 cruise
            (5.30, 33_000.0, 0.0073, 36_000.0, 180.0, 0.015, -17.0),  # ~468 kt FL360 high cruise
        ]
        m_per_deg_lat = 111_320.0
        m_per_deg_lon = max(10_000.0, m_per_deg_lat * math.cos(math.radians(center_lat)))

        rows: list[dict[str, Any]] = []
        for (icao, call, ac_type, squawk), (p0, rad_m, omega, base_alt, alt_amp, alt_freq, rssi) in zip(ident, orbits):
            ang = p0 + t * omega
            # Slightly elliptical flight track over the basin
            rx = rad_m * 1.08
            rz = rad_m * 0.92
            east_m = math.cos(ang) * rx
            north_m = math.sin(ang) * rz
            v_east = -omega * math.sin(ang) * rx
            v_north = omega * math.cos(ang) * rz

            lat = center_lat + north_m / m_per_deg_lat
            lon = center_lon + east_m / m_per_deg_lon
            tangent_track = math.degrees(math.atan2(v_east, v_north)) % 360.0
            gs_kt = math.hypot(v_east, v_north) / 0.514444

            alt_now = max(1_200.0, base_alt + math.sin(t * alt_freq + p0) * alt_amp)
            vr_now = alt_amp * alt_freq * math.cos(t * alt_freq + p0) * 60.0
            fade = 0.78 + 0.22 * math.sin(t * 0.18 + p0)
            rows.append(
                {
                    "icao": icao,
                    "callsign": call,
                    "aircraftType": ac_type,
                    "squawk": squawk,
                    "lat": lat,
                    "lon": lon,
                    "altFt": round(alt_now, 1),
                    "track": round(tangent_track, 2),
                    "gsKt": round(gs_kt, 1),
                    "vertRateFpm": round(vr_now, 1),
                    "rssiDb": rssi,
                    "rssi": max(0.45, min(1.0, _rssi_norm(rssi) * fade)),
                }
            )
        return rows

    def spectrum_fm(self) -> list[float]:
        """Steady demo carriers. Positions echo a broadcast layout; the view stays labeled DEMO."""
        t = self.phase
        out = [0.08 + 0.02 * math.sin(i * 0.2 + t * 0.15) for i in range(63)]
        for centre in (26, 51, 54, 58, 62):
            out[centre] = 0.92
            if centre:
                out[centre - 1] = max(out[centre - 1], 0.46)
        return out

    def spectrum_airband(self) -> list[float]:
        """Short demo bursts. Not a claim about which voice channel is on the air."""
        voices = (7, 21, 24, 40, 44)
        out = [0.05] * 63
        on = voices[int(self.phase) % len(voices)]
        out[on] = 0.88
        if on + 1 < 63:
            out[on + 1] = 0.42
        return out

    def spectrum_ism(self) -> list[float]:
        t = self.phase
        bins = 64
        out = [0.12 + 0.05 * math.sin(i * 0.4 + t) for i in range(bins)]
        for center, w in ((28, 4), (42, 3), (55, 5)):
            for j in range(max(0, center - w), min(bins, center + w)):
                out[j] = min(1.0, out[j] + 0.7 * math.exp(-((j - center) ** 2) / (2.0 * w)))
        return out

    def spectrum(self, band: SpectrumBand) -> list[float]:
        if band == "fm":
            return self.spectrum_fm()
        if band == "airband":
            return self.spectrum_airband()
        if band == "ism915":
            return self.spectrum_ism()
        # Illustrative multiplexes (centre and half-width in display bins).
        blocks = {
            "dab": [(6, 1), (12, 2), (18, 1), (25, 2), (33, 1), (39, 2), (47, 1), (57, 2)],
            "tv": [(4, 2), (13, 1), (21, 3), (32, 1), (40, 2), (48, 1), (56, 3)],
            "cell900": [(7, 4), (19, 3), (31, 6), (45, 4), (56, 5)],
        }[band]
        t = self.phase
        bins = [0.09 + 0.05 * math.sin(i * 13.7 + t) for i in range(63)]
        for centre, width in blocks:
            level = 0.68 + 0.21 * math.sin(centre + t * 0.63)
            for i in range(centre - width, centre + width + 1):
                if band == "cell900":
                    bins[i] = level * (0.65 + 0.35 * math.sin(i * 4 + t * 1.7))
                else:
                    bins[i] = level + 0.09 * math.cos(i * 2 + t)
        return bins


def _serialise_aircraft(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for row in rows[:24]:
        rssi_db = _float(row.get("rssiDb"), -30.0)
        item: dict[str, Any] = {
            "icao": str(row.get("icao") or ""),
            "callsign": str(row.get("callsign") or ""),
            "lat": float(row.get("lat") or 0),
            "lon": float(row.get("lon") or 0),
            "altFt": float(row.get("altFt") or 0),
            "gsKt": float(row.get("gsKt") or 0),
            "vertRateFpm": float(row.get("vertRateFpm") or 0),
            "rssi": float(row.get("rssi")) if row.get("rssi") is not None else _rssi_norm(rssi_db),
            "onGround": bool(row.get("onGround")),
        }
        track = _optional_float(row.get("track"))
        if track is not None:
            item["track"] = track % 360.0
        seen_pos = _optional_float(row.get("seenPos"))
        if seen_pos is not None:
            item["seenPos"] = max(0.0, seen_pos)
        if row.get("squawk"):
            item["squawk"] = str(row["squawk"])
        if row.get("aircraftType"):
            item["aircraftType"] = str(row["aircraftType"])
        if row.get("reg"):
            item["reg"] = str(row["reg"])
        for key in ("originCity", "destinationCity", "originIata", "destinationIata"):
            val = row.get(key)
            if isinstance(val, str) and val.strip():
                item[key] = val.strip()
        out.append(item)
    return out


def build_payload(
    *,
    mode: FeedMode,
    live: bool,
    simulated: bool,
    aircraft: list[dict[str, Any]] | None = None,
    spectrum: list[float] | None = None,
    band: SpectrumBand | None = None,
    stats: dict[str, Any] | None = None,
    weather: dict[str, Any] | None = None,
    receiver_lat: float = DEFAULT_RECEIVER_LAT,
    receiver_lon: float = DEFAULT_RECEIVER_LON,
    source: str | None = None,
    location_name: str | None = None,
    location_airport: str | None = None,
    location_iata: str | None = None,
    location_city: str | None = None,
    location_country: str | None = None,
    location_title: str | None = None,
    range_nm: float | None = None,
) -> dict[str, Any]:
    enriched = rtlsdr_routes.enrich_aircraft_routes(aircraft or [], simulated=simulated)
    ac = _serialise_aircraft(enriched)
    spec = list(spectrum or [])
    wmod = _weather_mod()
    if weather is None and mode in (
        "spectrum_airband", "spectrum_fm", "spectrum_dab", "spectrum_tv", "spectrum_900",
    ):
        weather = wmod.fallback_weather(receiver_lat, receiver_lon)
    if weather is None:
        try:
            weather = wmod.fetch_weather(receiver_lat, receiver_lon)
        except Exception:
            weather = wmod.fallback_weather(receiver_lat, receiver_lon)
    place = rtlsdr_location.enrich_location_place_meta_for_feed(
        receiver_lat,
        receiver_lon,
        name=location_name,
        airport=location_airport,
        iata=location_iata,
        city=location_city,
        country=location_country,
        title=location_title,
    )
    payload: dict[str, Any] = {
        "mode": "adsb" if mode == "adsb" else "spectrum",
        "feed": mode,
        "live": live,
        "simulated": simulated,
        "band": band,
        "source": source or ("local" if (live and not simulated) else "sim"),
        "locationName": place["name"],
        "locationAirport": place["airport"],
        "locationIata": place["iata"],
        "locationCity": place["city"],
        "locationCountry": place["country"],
        "locationTitle": place["title"],
        "rangeNm": range_nm if range_nm is not None else rtlsdr_location.DEFAULT_RANGE_NM,
        "receiver": {"lat": receiver_lat, "lon": receiver_lon},
        "weather": wmod.serialise_weather(weather),
        "aircraft": ac,
        "spectrum": spec,
        "stats": stats or {},
        "ts": time.time(),
    }
    return payload


def _kill_proc(proc: subprocess.Popen[Any] | None) -> None:
    if proc is None or proc.poll() is not None:
        return
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except OSError:
        proc.terminate()
    try:
        proc.wait(timeout=4)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except OSError:
            proc.kill()
        proc.wait(timeout=2)


class RtlSdrService:
    """Manages local readsb/rtl_power, virtual web ADS-B locations, and realistic simulation fallback."""

    def __init__(self) -> None:
        self._mode: FeedMode | None = None
        self._proc: subprocess.Popen[Any] | None = None
        self._tmpdir: tempfile.TemporaryDirectory[str] | None = None
        self._json_path: Path | None = None
        self._sim = SimState()
        self._live = False
        self._last_stats: dict[str, Any] = {}
        self._sweep_started = 0.0
        self._last_sweep: dict[str, Any] | None = None
        self._peak_mhz: float | None = None
        # ICAO → (lat, lon, seenPos) of last accepted position advance.
        self._accepted_pos: dict[str, tuple[float, float, float | None]] = {}

    def _readsb_cmd(self, out_dir: Path) -> list[str]:
        readsb = _tool("readsb")
        if not readsb:
            raise FileNotFoundError("readsb")
        gain = _READSB_GAIN
        if gain.lower() in ("auto", "agc"):
            gain = "auto"
        return [
            readsb,
            "--quiet",
            "--device-type",
            "rtlsdr",
            f"--gain={gain}",
            f"--write-json={out_dir}",
            "--write-json-every",
            "2",
            f"--lat={DEFAULT_RECEIVER_LAT}",
            f"--lon={DEFAULT_RECEIVER_LON}",
        ]

    def _rtl_power_cmd(self, band: SpectrumBand) -> list[str]:
        rtl_power = _tool("rtl_power")
        if not rtl_power:
            raise FileNotFoundError("rtl_power")
        low, high, step = SWEEPS[band]
        return [rtl_power, "-1", "-i", "1", "-f", f"{low}M:{high}M:{step}k"]

    def _stop_locked(self) -> None:
        _kill_proc(self._proc)
        self._proc = None
        if self._tmpdir is not None:
            self._tmpdir.cleanup()
            self._tmpdir = None
        self._json_path = None
        self._last_sweep = None
        self._peak_mhz = None
        self._mode = None

    def set_mode(self, mode: FeedMode) -> None:
        if mode == self._mode and self._proc is not None and self._proc.poll() is None:
            return
        self._stop_locked()
        self._mode = mode
        if not dongle_available():
            self._live = False
            return
        try:
            if mode == "adsb":
                self._tmpdir = tempfile.TemporaryDirectory(prefix="zoto-readsb-")
                out = Path(self._tmpdir.name)
                self._json_path = out / "aircraft.json"
                self._proc = subprocess.Popen(
                    self._readsb_cmd(out),
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    start_new_session=True,
                )
            else:
                self._proc = None
            self._live = True
        except (OSError, FileNotFoundError):
            self._stop_locked()
            self._live = False

    def stop(self) -> None:
        self._stop_locked()
        self._live = False

    def _read_adsb(self) -> tuple[list[dict[str, Any]], dict[str, Any]]:
        stats: dict[str, Any] = {}
        if not self._json_path:
            return [], stats
        try:
            raw = self._json_path.read_text(encoding="utf-8")
        except OSError:
            return [], stats
        try:
            doc = json.loads(raw)
        except json.JSONDecodeError:
            return [], stats
        if isinstance(doc, dict):
            stats = {k: doc.get(k) for k in ("now", "messages", "aircraft") if k in doc}
            if isinstance(stats.get("aircraft"), list):
                stats["aircraft_count"] = len(stats["aircraft"])
        return parse_aircraft_json(raw), stats

    def _read_spectrum(self, band: SpectrumBand) -> list[float] | None:
        """Poll one shot without blocking the monitor's 1 Hz snapshot. None = pending."""
        if self._tmpdir is None:
            self._tmpdir = tempfile.TemporaryDirectory(prefix="zoto-spectrum-")
        output = Path(self._tmpdir.name) / "sweep.csv"
        bins: list[float] | None = None
        if self._proc is not None:
            if self._proc.poll() is None:
                if time.monotonic() - self._sweep_started < 14:
                    return None
                _kill_proc(self._proc)
            bins = []
            peak: float | None = None
            if self._proc.returncode == 0:
                try:
                    raw = output.read_text(encoding="ascii")
                    bins = parse_rtl_power_csv(raw, band=band)
                    peak = spectrum_peak_mhz(raw, band) if bins else None
                except (OSError, UnicodeError):
                    pass
            self._peak_mhz = peak
            self._proc = None
        try:
            self._proc = subprocess.Popen(
                [*self._rtl_power_cmd(band), str(output)],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True,
            )
            self._sweep_started = time.monotonic()
        except OSError:
            self._live = False
            return []
        return bins

    def tick(self, mode: FeedMode | None = None) -> dict[str, Any]:
        want = mode or read_feed_mode()
        loc = rtlsdr_location.read_location_config()
        loc_source = str(loc.get("source") or "local")
        loc_lat = float(loc.get("lat", DEFAULT_RECEIVER_LAT))
        loc_lon = float(loc.get("lon", DEFAULT_RECEIVER_LON))
        loc_name = str(loc.get("name") or rtlsdr_location.DEFAULT_NAME)
        loc_airport = str(loc.get("airport") or rtlsdr_location.DEFAULT_AIRPORT)
        loc_iata = str(loc.get("iata") or rtlsdr_location.DEFAULT_IATA)
        loc_city = str(loc.get("city") or rtlsdr_location.DEFAULT_CITY)
        loc_country = str(loc.get("country") or rtlsdr_location.DEFAULT_COUNTRY)
        loc_title = str(loc.get("title") or rtlsdr_location.DEFAULT_TITLE)
        range_nm = float(loc.get("rangeNm", rtlsdr_location.DEFAULT_RANGE_NM))
        loc_kwargs = {
            "location_name": loc_name,
            "location_airport": loc_airport,
            "location_iata": loc_iata,
            "location_city": loc_city,
            "location_country": loc_country,
            "location_title": loc_title,
        }
        default_loc_kwargs = {
            "location_name": rtlsdr_location.DEFAULT_NAME,
            "location_airport": rtlsdr_location.DEFAULT_AIRPORT,
            "location_iata": rtlsdr_location.DEFAULT_IATA,
            "location_city": rtlsdr_location.DEFAULT_CITY,
            "location_country": rtlsdr_location.DEFAULT_COUNTRY,
            "location_title": rtlsdr_location.DEFAULT_TITLE,
        }

        self._sim.step()

        # Virtual ADS-B Location mode (real-world public web ADS-B + localized sim fallback).
        # Always release the local RTL-SDR dongle so virtual mode never holds the USB device.
        if want == "adsb" and loc_source == "virtual":
            if self._mode is not None or self._live or self._proc is not None:
                self._stop_locked()
            web_ac, provider = rtlsdr_location.poll_virtual_adsb(loc_lat, loc_lon, range_nm)
            if web_ac:
                web_ac = filter_stale_aircraft_positions(web_ac, self._accepted_pos)
                return build_payload(
                    mode=want,
                    live=True,
                    simulated=False,
                    aircraft=web_ac,
                    stats={"provider": provider, "aircraft_count": len(web_ac)},
                    receiver_lat=loc_lat,
                    receiver_lon=loc_lon,
                    source="virtual",
                    range_nm=range_nm,
                    **loc_kwargs,
                )
            self._accepted_pos.clear()
            return build_payload(
                mode=want,
                live=False,
                simulated=True,
                aircraft=self._sim.aircraft(loc_lat, loc_lon),
                stats={"provider": provider or "fallback-sim"},
                receiver_lat=loc_lat,
                receiver_lon=loc_lon,
                source="virtual",
                range_nm=range_nm,
                **loc_kwargs,
            )

        if want != self._mode:
            self.set_mode(want)

        if want != "adsb":
            band = BANDS[want]
            bins = self._read_spectrum(band) if self._live else []
            if bins is None and self._last_sweep:
                return self._last_sweep
            stats: dict[str, Any] = {"warmup": bins is None}
            if bins and self._peak_mhz is not None:
                stats["peakMHz"] = round(self._peak_mhz, 3)
            self._last_sweep = build_payload(
                mode=want, band=band, live=bool(bins), simulated=not bins,
                spectrum=bins or self._sim.spectrum(band), range_nm=range_nm,
                stats=stats,
            )
            return self._last_sweep

        if not self._live:
            return build_payload(
                mode=want, live=False, simulated=True,
                aircraft=self._sim.aircraft(DEFAULT_RECEIVER_LAT, DEFAULT_RECEIVER_LON),
                receiver_lat=DEFAULT_RECEIVER_LAT,
                receiver_lon=DEFAULT_RECEIVER_LON,
                source="local",
                range_nm=range_nm,
                **default_loc_kwargs,
            )
        ac, stats = self._read_adsb()
        if not ac:
            self._accepted_pos.clear()
            return build_payload(
                mode=want,
                live=True,
                simulated=True,
                aircraft=self._sim.aircraft(DEFAULT_RECEIVER_LAT, DEFAULT_RECEIVER_LON),
                stats={**stats, "warmup": True},
                receiver_lat=DEFAULT_RECEIVER_LAT,
                receiver_lon=DEFAULT_RECEIVER_LON,
                source="local",
                range_nm=range_nm,
                **default_loc_kwargs,
            )
        ac = filter_stale_aircraft_positions(ac, self._accepted_pos)
        self._last_stats = stats
        return build_payload(
            mode=want,
            live=True,
            simulated=False,
            aircraft=ac,
            stats=stats,
            receiver_lat=DEFAULT_RECEIVER_LAT,
            receiver_lon=DEFAULT_RECEIVER_LON,
            source="local",
            **default_loc_kwargs,
            range_nm=range_nm,
        )
