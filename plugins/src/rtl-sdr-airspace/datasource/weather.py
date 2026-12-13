"""Open-Meteo weather for rtl-sdr-airspace (cached, offline-safe)."""
from __future__ import annotations

import json
import math
import os
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

WEATHER_CACHE_SEC = 600
# Absolute max age before a stale cached entry is discarded (repeated refresh failures).
WEATHER_MAX_STALE_SEC = 1800.0
WEATHER_NEG_CACHE_SEC = 45.0
FETCH_TIMEOUT_S = 3.5
_MEM_WEATHER: dict[str, tuple[float, dict[str, Any]]] = {}
_MEM_NEG: dict[str, float] = {}
_WEATHER_LOCK = threading.Lock()
_WEATHER_INFLIGHT: set[str] = set()

WMO_DESCRIPTIONS: dict[int, str] = {
    0: "Clear",
    1: "Mainly clear",
    2: "Partly cloudy",
    3: "Overcast",
    45: "Fog",
    48: "Depositing rime fog",
    51: "Light drizzle",
    53: "Drizzle",
    55: "Dense drizzle",
    61: "Slight rain",
    63: "Rain",
    65: "Heavy rain",
    71: "Slight snow",
    73: "Snow",
    75: "Heavy snow",
    80: "Rain showers",
    81: "Rain showers",
    82: "Violent rain showers",
    95: "Thunderstorm",
    96: "Thunderstorm with hail",
    99: "Thunderstorm with heavy hail",
}


def earth_cache_root() -> Path:
    xdg = os.environ.get("XDG_CACHE_HOME", "").strip()
    if xdg:
        root = Path(xdg).expanduser() / "zoto-viz" / "rtl-sdr-earth"
    else:
        root = Path.home() / ".cache" / "zoto-viz" / "rtl-sdr-earth"
    root.mkdir(parents=True, exist_ok=True)
    return root


def _weather_cache_path(lat: float, lon: float) -> Path:
    key = f"{lat:.4f}_{lon:.4f}".replace("-", "m").replace(".", "p")
    return earth_cache_root() / f"weather_{key}.json"


def solar_elevation_deg(lat: float, lon: float, when: float | None = None) -> float:
    """Approximate solar elevation in degrees (no refraction)."""
    ts = when if when is not None else time.time()
    dt = datetime.fromtimestamp(ts, tz=timezone.utc)
    day = dt.timetuple().tm_yday
    hour = dt.hour + dt.minute / 60.0 + dt.second / 3600.0
    decl = 23.45 * math.sin(math.radians(360.0 / 365.0 * (day - 81)))
    lat_r = math.radians(lat)
    decl_r = math.radians(decl)
    ha = math.radians(15.0 * (hour - 12.0) + lon)
    sin_el = math.sin(lat_r) * math.sin(decl_r) + math.cos(lat_r) * math.cos(decl_r) * math.cos(ha)
    return math.degrees(math.asin(max(-1.0, min(1.0, sin_el))))


def fallback_weather(lat: float, lon: float, when: float | None = None) -> dict[str, Any]:
    ts = when if when is not None else time.time()
    el = solar_elevation_deg(lat, lon, ts)
    is_day = el > -6.0
    cloud = 18.0 if is_day else 8.0
    if el < -12.0:
        cloud = 5.0
    code = 0 if is_day and el > 5 else (3 if el < -6 else 2)
    return {
        "weatherCode": code,
        "cloudCover": cloud,
        "isDay": is_day,
        "precipMm": 0.0,
        "visibilityM": 20_000.0,
        "windSpeedKmh": 12.0,
        "solarElevationDeg": el,
        "description": WMO_DESCRIPTIONS.get(code, "Clear"),
        "source": "fallback",
        "ts": ts,
    }


def _parse_open_meteo(doc: dict[str, Any], lat: float, lon: float) -> dict[str, Any]:
    current = doc.get("current") if isinstance(doc.get("current"), dict) else {}
    daily = doc.get("daily") if isinstance(doc.get("daily"), dict) else {}
    code = int(current.get("weather_code") or 0)
    cloud = float(current.get("cloud_cover") or 0.0)
    is_day = bool(int(current.get("is_day") or 0))
    precip = float(current.get("precipitation") or 0.0)
    rain = float(current.get("rain") or 0.0)
    showers = float(current.get("showers") or 0.0)
    snow = float(current.get("snowfall") or 0.0)
    precip_total = precip + rain + showers + snow * 0.1
    vis = float(current.get("visibility") or 20_000.0)
    wind = float(current.get("wind_speed_10m") or 0.0)
    el = solar_elevation_deg(lat, lon)
    return {
        "weatherCode": code,
        "cloudCover": max(0.0, min(100.0, cloud)),
        "isDay": is_day,
        "precipMm": max(0.0, precip_total),
        "visibilityM": max(500.0, vis),
        "windSpeedKmh": max(0.0, wind),
        "solarElevationDeg": el,
        "description": WMO_DESCRIPTIONS.get(code, "Weather"),
        "sunrise": (daily.get("sunrise") or [None])[0] if isinstance(daily.get("sunrise"), list) else None,
        "sunset": (daily.get("sunset") or [None])[0] if isinstance(daily.get("sunset"), list) else None,
        "source": "open-meteo",
        "ts": time.time(),
    }


def _weather_key(lat: float, lon: float) -> str:
    return f"{lat:.3f},{lon:.3f}"


def _with_live_solar(weather: dict[str, Any], lat: float, lon: float, ts: float) -> dict[str, Any]:
    """Recompute solarElevationDeg / isDay from *now* so a daytime cache never freezes into night."""
    out = dict(weather)
    el = solar_elevation_deg(lat, lon, ts)
    out["solarElevationDeg"] = el
    out["isDay"] = el > -6.0
    return out


def _return_cached(
    cached_at: float,
    weather: dict[str, Any],
    lat: float,
    lon: float,
    ts: float,
) -> dict[str, Any]:
    """Serve a cache hit with live solar, or fall back when the entry is too stale."""
    if ts - cached_at > WEATHER_MAX_STALE_SEC:
        return fallback_weather(lat, lon, ts)
    return _with_live_solar(weather, lat, lon, ts)


def _fetch_weather_network(lat: float, lon: float, ts: float) -> dict[str, Any]:
    """Blocking Open-Meteo fetch used by the background refresher (never call on the event loop)."""
    params = urllib.parse.urlencode(
        {
            "latitude": f"{lat:.5f}",
            "longitude": f"{lon:.5f}",
            "current": ",".join(
                [
                    "temperature_2m",
                    "weather_code",
                    "cloud_cover",
                    "is_day",
                    "precipitation",
                    "rain",
                    "showers",
                    "snowfall",
                    "wind_speed_10m",
                    "visibility",
                ]
            ),
            "daily": "sunrise,sunset",
            "timezone": "auto",
        }
    )
    url = f"https://api.open-meteo.com/v1/forecast?{params}"
    req = urllib.request.Request(url, headers={"User-Agent": "zoto-viz/rtl-sdr-airspace"})
    with urllib.request.urlopen(req, timeout=FETCH_TIMEOUT_S) as resp:
        raw = resp.read()
    doc = json.loads(raw.decode("utf-8"))
    if not isinstance(doc, dict):
        raise ValueError("invalid json")
    weather = _parse_open_meteo(doc, lat, lon)
    weather["ts"] = ts
    return weather


def _weather_worker(key: str, lat: float, lon: float) -> None:
    ts = time.time()
    try:
        weather = _fetch_weather_network(lat, lon, ts)
        with _WEATHER_LOCK:
            _MEM_WEATHER[key] = (ts, weather)
            _MEM_NEG.pop(key, None)
        try:
            cache = _weather_cache_path(lat, lon)
            cache.write_text(
                json.dumps({"cachedAt": ts, "weather": weather}, indent=0) + "\n",
                encoding="utf-8",
            )
        except OSError:
            pass
    except (OSError, urllib.error.URLError, json.JSONDecodeError, ValueError, TypeError):
        with _WEATHER_LOCK:
            _MEM_NEG[key] = ts
    finally:
        with _WEATHER_LOCK:
            _WEATHER_INFLIGHT.discard(key)


def fetch_weather(lat: float, lon: float, *, now: float | None = None) -> dict[str, Any]:
    """Return cached / fallback weather immediately; refresh Open-Meteo on a background thread.

    Safe to call from the aiohttp event-loop path (`publish_state` → `svc.tick`) — never blocks
    on the Open-Meteo HTTP round-trip. Uses in-memory + disk cache with negative backoff.
    """
    ts = now if now is not None else time.time()
    key = _weather_key(lat, lon)

    # 1. Fresh in-memory hit (always refresh solar elevation / isDay)
    with _WEATHER_LOCK:
        mem = _MEM_WEATHER.get(key)
        if mem and ts - mem[0] < WEATHER_CACHE_SEC:
            return _return_cached(mem[0], mem[1], lat, lon, ts)
        in_neg = key in _MEM_NEG and (ts - _MEM_NEG[key]) < WEATHER_NEG_CACHE_SEC

    # 2. Disk cache (also seed memory)
    disk_hit: tuple[float, dict[str, Any]] | None = None
    cache = _weather_cache_path(lat, lon)
    if cache.is_file():
        try:
            hit = json.loads(cache.read_text(encoding="utf-8"))
            cached_at = float(hit.get("cachedAt") or 0) if isinstance(hit, dict) else 0.0
            if isinstance(hit, dict) and ts - cached_at < WEATHER_CACHE_SEC:
                w = hit.get("weather")
                if isinstance(w, dict):
                    disk_hit = (cached_at, w)
                    with _WEATHER_LOCK:
                        _MEM_WEATHER[key] = (cached_at, w)
        except (OSError, json.JSONDecodeError, TypeError, ValueError):
            pass

    # 3. Schedule background refresh when stale / missing and not negatively cached
    with _WEATHER_LOCK:
        mem = _MEM_WEATHER.get(key)
        fresh = bool(mem and ts - mem[0] < WEATHER_CACHE_SEC * 0.85)
        should_spawn = (not fresh) and (not in_neg) and (key not in _WEATHER_INFLIGHT)
        if should_spawn:
            _WEATHER_INFLIGHT.add(key)
    if should_spawn:
        threading.Thread(target=_weather_worker, args=(key, lat, lon), daemon=True).start()

    if disk_hit is not None:
        return _return_cached(disk_hit[0], disk_hit[1], lat, lon, ts)
    with _WEATHER_LOCK:
        mem = _MEM_WEATHER.get(key)
        if mem:
            # May be older than WEATHER_CACHE_SEC (refresh in flight / failed) — still
            # recompute solar, and fall back when past WEATHER_MAX_STALE_SEC.
            return _return_cached(mem[0], mem[1], lat, lon, ts)
    return fallback_weather(lat, lon, ts)


def serialise_weather(w: dict[str, Any]) -> dict[str, Any]:
    return {
        "weatherCode": int(w.get("weatherCode") or 0),
        "cloudCover": float(w.get("cloudCover") or 0.0),
        "isDay": bool(w.get("isDay")),
        "precipMm": float(w.get("precipMm") or 0.0),
        "visibilityM": float(w.get("visibilityM") or 20_000.0),
        "windSpeedKmh": float(w.get("windSpeedKmh") or 0.0),
        "solarElevationDeg": float(w.get("solarElevationDeg") or 0.0),
        "description": str(w.get("description") or ""),
    }