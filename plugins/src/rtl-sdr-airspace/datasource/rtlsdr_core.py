"""RTL-SDR collectors: readsb ADS-B JSON, rtl_power sweeps, simulation, mutual exclusion."""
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

from service import paths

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

# Andrew's Sydney studio — centre of the demo airspace (approx.).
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
        alt_geom = row.get("geom_alt")
        alt = alt_geom if alt_geom is not None else alt_baro
        try:
            alt_ft = float(alt) if alt is not None else 0.0
        except (TypeError, ValueError):
            alt_ft = 0.0
        track = _float(row.get("track"), 0.0)
        gs = _float(row.get("gs"), _float(row.get("speed"), 0.0))
        vr = _float(row.get("baro_rate"), _float(row.get("geom_rate"), 0.0))
        rssi_db = _float(row.get("rssi"), -30.0)
        out.append(
            {
                "icao": hex_id,
                "callsign": callsign,
                "lat": lat_f,
                "lon": lon_f,
                "altFt": alt_ft,
                "track": track,
                "gsKt": gs,
                "vertRateFpm": vr,
                "rssiDb": rssi_db,
            }
        )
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


@dataclass
class SimState:
    t0: float = field(default_factory=time.time)
    phase: float = 0.0

    def step(self, dt: float = 1.0) -> None:
        self.phase += dt

    def aircraft(self) -> list[dict[str, Any]]:
        t = self.phase
        specs = [
            ("7c6db2", "QFA547", 0.0, 0.06, 8300.0, 170.0, 287.0, -896.0, -21.4),
            ("7c4519", "VOZ876", 0.9, -0.04, 12000.0, 250.0, 420.0, 640.0, -24.0),
            ("c0ffee", "RXA123", 1.7, 0.03, 4500.0, 90.0, 190.0, -320.0, -28.5),
            ("abcd12", "JST414", 2.4, -0.05, 22000.0, 310.0, 510.0, 120.0, -19.0),
        ]
        rows: list[dict[str, Any]] = []
        for icao, call, p0, drift, alt, _track, gs, _vr, rssi in specs:
            ang = p0 + t * 0.05
            lat = DEFAULT_RECEIVER_LAT + math.sin(ang) * 0.35 + drift * math.sin(t * 0.11)
            lon = DEFAULT_RECEIVER_LON + math.cos(ang * 1.07) * 0.42 + drift * math.cos(t * 0.09)
            dlat_dt = 0.05 * 0.35 * math.cos(ang) + drift * 0.11 * math.cos(t * 0.11)
            dlon_dt = -0.05 * 1.07 * 0.42 * math.sin(ang * 1.07) - drift * 0.09 * math.sin(t * 0.09)
            v_north = dlat_dt * 111_320.0
            v_east = dlon_dt * 111_320.0 * math.cos(math.radians(DEFAULT_RECEIVER_LAT))
            tangent_track = math.degrees(math.atan2(v_east, v_north)) % 360.0
            alt_now = alt + math.sin(t * 0.08 + p0) * 280.0
            vr_now = 280.0 * 0.08 * math.cos(t * 0.08 + p0) * 60.0
            fade = 0.55 + 0.45 * math.sin(t * 0.3 + p0)
            rows.append(
                {
                    "icao": icao,
                    "callsign": call,
                    "lat": lat,
                    "lon": lon,
                    "altFt": alt_now,
                    "track": tangent_track,
                    "gsKt": gs,
                    "vertRateFpm": vr_now,
                    "rssiDb": rssi,
                    "rssi": max(0.38, _rssi_norm(rssi) * fade),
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
        out.append(
            {
                "icao": str(row.get("icao") or ""),
                "callsign": str(row.get("callsign") or ""),
                "lat": float(row.get("lat") or 0),
                "lon": float(row.get("lon") or 0),
                "altFt": float(row.get("altFt") or 0),
                "track": float(row.get("track") or 0),
                "gsKt": float(row.get("gsKt") or 0),
                "vertRateFpm": float(row.get("vertRateFpm") or 0),
                "rssi": float(row.get("rssi")) if row.get("rssi") is not None else _rssi_norm(rssi_db),
            }
        )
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
) -> dict[str, Any]:
    ac = _serialise_aircraft(aircraft or [])
    spec = list(spectrum or [])
    wmod = _weather_mod()
    if weather is None:
        try:
            weather = wmod.fetch_weather(DEFAULT_RECEIVER_LAT, DEFAULT_RECEIVER_LON)
        except Exception:
            weather = wmod.fallback_weather(DEFAULT_RECEIVER_LAT, DEFAULT_RECEIVER_LON)
    return {
        "mode": "adsb" if mode == "adsb" else "spectrum",
        "feed": mode,
        "live": live,
        "simulated": simulated,
        "band": band,
        "receiver": {"lat": DEFAULT_RECEIVER_LAT, "lon": DEFAULT_RECEIVER_LON},
        "weather": wmod.serialise_weather(weather),
        "aircraft": ac,
        "spectrum": spec,
        "stats": stats or {},
        "ts": time.time(),
    }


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
    """Manages readsb or rtl_power with mutual exclusion and simulation fallback."""

    def __init__(self) -> None:
        self._mode: FeedMode | None = None
        self._proc: subprocess.Popen[Any] | None = None
        self._tmpdir: tempfile.TemporaryDirectory[str] | None = None
        self._json_path: Path | None = None
        self._sim = SimState()
        self._live = False
        self._last_stats: dict[str, Any] = {}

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
                # Spectrum uses one-shot rtl_power per tick (no long-lived process on the dongle).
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
        if want != self._mode:
            self.set_mode(want)

        self._sim.step(1.0)
        if not self._live:
            if want == "adsb":
                return build_payload(
                    mode=want,
                    live=False,
                    simulated=True,
                    aircraft=self._sim.aircraft(),
                )
            band: SpectrumBand = "fm" if want == "spectrum_fm" else "ism915"
            spec = self._sim.spectrum_fm() if band == "fm" else self._sim.spectrum_ism()
            return build_payload(mode=want, live=False, simulated=True, spectrum=spec, band=band)

        if want == "adsb":
            ac, stats = self._read_adsb()
            if not ac:
                ac = self._sim.aircraft()
                return build_payload(
                    mode=want,
                    live=True,
                    simulated=True,
                    aircraft=ac,
                    stats={**stats, "warmup": True},
                )
            self._last_stats = stats
            return build_payload(mode=want, live=True, simulated=False, aircraft=ac, stats=stats)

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
            )
        return build_payload(mode=want, live=True, simulated=False, spectrum=spec, band=band)