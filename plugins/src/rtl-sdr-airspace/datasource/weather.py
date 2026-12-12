"""Open-Meteo weather for rtl-sdr-airspace (cached, offline-safe)."""
from __future__ import annotations

import json
import math
import os
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

WEATHER_CACHE_SEC = 600
FETCH_TIMEOUT_S = 4.0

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


def fetch_weather(lat: float, lon: float, *, now: float | None = None) -> dict[str, Any]:
    """Cached Open-Meteo fetch; returns fallback on error or offline."""
    ts = now if now is not None else time.time()
    cache = _weather_cache_path(lat, lon)
    if cache.is_file():
        try:
            hit = json.loads(cache.read_text(encoding="utf-8"))
            if isinstance(hit, dict) and ts - float(hit.get("cachedAt") or 0) < WEATHER_CACHE_SEC:
                return hit.get("weather") or fallback_weather(lat, lon, ts)
        except (OSError, json.JSONDecodeError, TypeError, ValueError):
            pass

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
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "zoto-viz/rtl-sdr-airspace"})
        with urllib.request.urlopen(req, timeout=FETCH_TIMEOUT_S) as resp:
            raw = resp.read()
        doc = json.loads(raw.decode("utf-8"))
        if not isinstance(doc, dict):
            raise ValueError("invalid json")
        weather = _parse_open_meteo(doc, lat, lon)
    except (OSError, urllib.error.URLError, json.JSONDecodeError, ValueError, TypeError):
        return fallback_weather(lat, lon, ts)

    try:
        cache.write_text(
            json.dumps({"cachedAt": ts, "weather": weather}, indent=0) + "\n",
            encoding="utf-8",
        )
    except OSError:
        pass
    return weather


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