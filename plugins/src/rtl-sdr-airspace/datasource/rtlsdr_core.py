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

from service import paths, rtlsdr_location

FeedMode = Literal["adsb", "spectrum_fm", "spectrum_ism"]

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


SpectrumBand = Literal["fm", "ism915"]

# Sydney — default centre of the demo airspace.
DEFAULT_RECEIVER_LAT = -33.874
DEFAULT_RECEIVER_LON = 151.206

FEEDS: tuple[FeedMode, ...] = ("adsb", "spectrum_fm", "spectrum_ism")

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


def parse_rtl_power_csv(text: str, *, max_bins: int = 128) -> list[float]:
    """Normalise rtl_power `-1` CSV rows to 0..1 dB bins (low frequency first)."""
    lines = [ln.strip() for ln in text.splitlines() if ln.strip() and not ln.startswith("#")]
    if not lines:
        return []
    db_vals: list[float] = []
    for ln in lines:
        if ln.startswith("date,"):
            continue
        parts = ln.split(",")
        if len(parts) < 7:
            continue
        try:
            db_start = 6
            chunk = [float(x) for x in parts[db_start:]]
        except ValueError:
            continue
        db_vals.extend(chunk)
    if not db_vals:
        return []
    med = sorted(db_vals)[len(db_vals) // 2]
    span = max(6.0, max(db_vals) - med)
    normed = [max(0.0, min(1.0, (v - med) / span)) for v in db_vals]
    if len(normed) > max_bins:
        step = len(normed) / max_bins
        return [normed[int(i * step)] for i in range(max_bins)]
    return normed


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
        t = self.phase
        bins = 96
        out = [0.0] * bins
        for i in range(bins):
            base = 0.18 + 0.12 * math.sin((i / bins) * math.pi * 2.0 + t * 0.4)
            out[i] = base
        peak = int(bins * 0.38 + math.sin(t * 0.07) * 3.0)
        for j in range(max(0, peak - 2), min(bins, peak + 3)):
            out[j] = min(1.0, out[j] + 0.55 + 0.15 * math.sin(t))
        return out

    def spectrum_ism(self) -> list[float]:
        t = self.phase
        bins = 64
        out = [0.12 + 0.05 * math.sin(i * 0.4 + t) for i in range(bins)]
        for center, w in ((28, 4), (42, 3), (55, 5)):
            for j in range(max(0, center - w), min(bins, center + w)):
                out[j] = min(1.0, out[j] + 0.7 * math.exp(-((j - center) ** 2) / (2.0 * w)))
        return out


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
    range_nm: float | None = None,
) -> dict[str, Any]:
    ac = _serialise_aircraft(aircraft or [])
    spec = list(spectrum or [])
    wmod = _weather_mod()
    if weather is None:
        try:
            weather = wmod.fetch_weather(receiver_lat, receiver_lon)
        except Exception:
            weather = wmod.fallback_weather(receiver_lat, receiver_lon)
    payload: dict[str, Any] = {
        "mode": "adsb" if mode == "adsb" else "spectrum",
        "feed": mode,
        "live": live,
        "simulated": simulated,
        "band": band,
        "source": source or ("local" if (live and not simulated) else "sim"),
        "locationName": location_name or rtlsdr_location.DEFAULT_NAME,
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
        freq = "87.5M:108M:200k" if band == "fm" else "915M:928M:200k"
        return [rtl_power, "-1", "-f", freq]

    def _stop_locked(self) -> None:
        _kill_proc(self._proc)
        self._proc = None
        if self._tmpdir is not None:
            self._tmpdir.cleanup()
            self._tmpdir = None
        self._json_path = None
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

    def _read_spectrum(self, band: SpectrumBand) -> list[float]:
        try:
            proc = subprocess.run(
                self._rtl_power_cmd(band),
                capture_output=True,
                text=True,
                timeout=14,
                check=False,
            )
        except (OSError, subprocess.TimeoutExpired):
            self._live = False
            return []
        if proc.returncode != 0:
            return []
        return parse_rtl_power_csv(proc.stdout or "")

    def tick(self, mode: FeedMode | None = None) -> dict[str, Any]:
        want = mode or read_feed_mode()
        loc = rtlsdr_location.read_location_config()
        loc_source = str(loc.get("source") or "local")
        loc_lat = float(loc.get("lat", DEFAULT_RECEIVER_LAT))
        loc_lon = float(loc.get("lon", DEFAULT_RECEIVER_LON))
        loc_name = str(loc.get("name") or rtlsdr_location.DEFAULT_NAME)
        range_nm = float(loc.get("rangeNm", rtlsdr_location.DEFAULT_RANGE_NM))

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
                    location_name=loc_name,
                    range_nm=range_nm,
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
                location_name=loc_name,
                range_nm=range_nm,
            )

        if want != self._mode:
            self.set_mode(want)

        if not self._live:
            if want == "adsb":
                return build_payload(
                    mode=want,
                    live=False,
                    simulated=True,
                    aircraft=self._sim.aircraft(DEFAULT_RECEIVER_LAT, DEFAULT_RECEIVER_LON),
                    receiver_lat=DEFAULT_RECEIVER_LAT,
                    receiver_lon=DEFAULT_RECEIVER_LON,
                    source="local",
                    location_name=rtlsdr_location.DEFAULT_NAME,
                    range_nm=range_nm,
                )
            band: SpectrumBand = "fm" if want == "spectrum_fm" else "ism915"
            spec = self._sim.spectrum_fm() if band == "fm" else self._sim.spectrum_ism()
            return build_payload(
                mode=want,
                live=False,
                simulated=True,
                spectrum=spec,
                band=band,
                receiver_lat=DEFAULT_RECEIVER_LAT,
                receiver_lon=DEFAULT_RECEIVER_LON,
                source="local",
                location_name=rtlsdr_location.DEFAULT_NAME,
                range_nm=range_nm,
            )

        if want == "adsb":
            ac, stats = self._read_adsb()
            if not ac:
                self._accepted_pos.clear()
                ac = self._sim.aircraft(DEFAULT_RECEIVER_LAT, DEFAULT_RECEIVER_LON)
                return build_payload(
                    mode=want,
                    live=True,
                    simulated=True,
                    aircraft=ac,
                    stats={**stats, "warmup": True},
                    receiver_lat=DEFAULT_RECEIVER_LAT,
                    receiver_lon=DEFAULT_RECEIVER_LON,
                    source="local",
                    location_name=rtlsdr_location.DEFAULT_NAME,
                    range_nm=range_nm,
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
                location_name=rtlsdr_location.DEFAULT_NAME,
                range_nm=range_nm,
            )

        band = "fm" if want == "spectrum_fm" else "ism915"
        spec = self._read_spectrum(band)  # type: ignore[arg-type]
        if not spec:
            spec = self._sim.spectrum_fm() if band == "fm" else self._sim.spectrum_ism()
            return build_payload(
                mode=want,
                live=True,
                simulated=True,
                spectrum=spec,
                band=band,
                stats={"warmup": True},
                receiver_lat=DEFAULT_RECEIVER_LAT,
                receiver_lon=DEFAULT_RECEIVER_LON,
                source="local",
                location_name=rtlsdr_location.DEFAULT_NAME,
                range_nm=range_nm,
            )
        return build_payload(
            mode=want,
            live=True,
            simulated=False,
            spectrum=spec,
            band=band,
            receiver_lat=DEFAULT_RECEIVER_LAT,
            receiver_lon=DEFAULT_RECEIVER_LON,
            source="local",
            location_name=rtlsdr_location.DEFAULT_NAME,
            range_nm=range_nm,
        )
