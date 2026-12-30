"""Virtual ADS-B location config, place geocoding, and public web ADS-B feed client.

Supports switching rtl-sdr-airspace between:
  - ``local``: local RTL-SDR dongle (readsb / rtl_power, falling back to Sydney demo traffic)
  - ``virtual``: any location on Earth searched by place name or ``lat, lon``, fetching live
    ADS-B aircraft around the virtual coordinates from public web ADS-B APIs (adsb.lol ->
    airplanes.live -> OpenSky Network -> localized realistic demo traffic fallback).
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import math
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Literal

from aiohttp import web

from service import paths, rtlsdr_airports, rtlsdr_earth

SourceMode = Literal["local", "virtual"]

DEFAULT_LAT = -33.874
DEFAULT_LON = 151.206
DEFAULT_NAME = "Sydney, Australia"
DEFAULT_AIRPORT = "Sydney Kingsford Smith"
DEFAULT_IATA = "SYD"
DEFAULT_CITY = "Sydney"
DEFAULT_COUNTRY = "Australia"
DEFAULT_RANGE_NM = 35.0
DEFAULT_TITLE = rtlsdr_airports.format_airspace_location_title(
    airport=DEFAULT_AIRPORT,
    iata=DEFAULT_IATA,
    city=DEFAULT_CITY,
    country=DEFAULT_COUNTRY,
    name=DEFAULT_NAME,
)

USER_AGENT = "zoto-viz/rtl-sdr-airspace (virtual-adsb-location)"
NOMINATIM_URL = "https://nominatim.openstreetmap.org/search"
ADSB_LOL_URL = "https://api.adsb.lol/v2/lat/{lat:.4f}/lon/{lon:.4f}/dist/{nm}"
AIRPLANES_LIVE_URL = "https://api.airplanes.live/v2/point/{lat:.4f}/{lon:.4f}/{nm}"
OPENSKY_URL = "https://opensky-network.org/api/states/all?lamin={lamin:.4f}&lomin={lomin:.4f}&lamax={lamax:.4f}&lomax={lomax:.4f}"

GEOCODE_CACHE_TTL_S = 14 * 86400
VIRTUAL_POLL_MIN_S = 3.5
VIRTUAL_STALE_S = 25.0
WEB_TIMEOUT_S = 3.5
OPENSKY_TIMEOUT_S = 3.0
PROVIDER_BACKOFF_S = {
    "adsb.lol": 8.0,
    "airplanes.live": 20.0,
    "opensky": 30.0,
}

PRESET_LOCATIONS: tuple[dict[str, Any], ...] = (
    {"id": "sydney", "name": "Sydney", "displayName": "Sydney, Australia", "lat": -33.874, "lon": 151.206, "country": "Australia"},
    {"id": "heathrow", "name": "London Heathrow", "displayName": "London Heathrow Airport (LHR), UK", "lat": 51.4700, "lon": -0.4543, "country": "United Kingdom"},
    {"id": "jfk", "name": "New York JFK", "displayName": "New York JFK Airport (JFK), USA", "lat": 40.6413, "lon": -73.7781, "country": "United States"},
    {"id": "haneda", "name": "Tokyo Haneda", "displayName": "Tokyo Haneda Airport (HND), Japan", "lat": 35.5494, "lon": 139.7798, "country": "Japan"},
    {"id": "lax", "name": "Los Angeles", "displayName": "Los Angeles LAX, USA", "lat": 33.9416, "lon": -118.4085, "country": "United States"},
    {"id": "paris", "name": "Paris", "displayName": "Paris Charles de Gaulle (CDG), France", "lat": 49.0097, "lon": 2.5479, "country": "France"},
    {"id": "melbourne", "name": "Melbourne", "displayName": "Melbourne Airport (MEL), Australia", "lat": -37.6690, "lon": 144.8410, "country": "Australia"},
    {"id": "singapore", "name": "Singapore", "displayName": "Singapore Changi (SIN)", "lat": 1.3644, "lon": 103.9915, "country": "Singapore"},
    {"id": "dubai", "name": "Dubai", "displayName": "Dubai International (DXB), UAE", "lat": 25.2532, "lon": 55.3657, "country": "UAE"},
    {"id": "san-francisco", "name": "San Francisco", "displayName": "San Francisco (SFO), USA", "lat": 37.6213, "lon": -122.3790, "country": "United States"},
    {"id": "frankfurt", "name": "Frankfurt", "displayName": "Frankfurt Airport (FRA), Germany", "lat": 50.0379, "lon": 8.5622, "country": "Germany"},
    {"id": "auckland", "name": "Auckland", "displayName": "Auckland Airport (AKL), New Zealand", "lat": -37.0082, "lon": 174.7850, "country": "New Zealand"},
)

# Plugin Settings drawer presets (plugin.yml `location` select). SF uses city-centre coords.
PLUGIN_LOCATION_PRESETS: dict[str, dict[str, Any]] = {
    "local": {
        "source": "local",
        "lat": DEFAULT_LAT,
        "lon": DEFAULT_LON,
        "name": DEFAULT_NAME,
        "airport": DEFAULT_AIRPORT,
        "iata": DEFAULT_IATA,
        "city": DEFAULT_CITY,
        "country": DEFAULT_COUNTRY,
    },
    "sydney": {
        "source": "virtual",
        "lat": -33.874,
        "lon": 151.206,
        "name": "Sydney",
        "airport": "Sydney Kingsford Smith",
        "iata": "SYD",
        "city": "Sydney",
        "country": "Australia",
    },
    "melbourne": {
        "source": "virtual",
        "lat": -37.669,
        "lon": 144.841,
        "name": "Melbourne",
        "airport": "Melbourne Tullamarine",
        "iata": "MEL",
        "city": "Melbourne",
        "country": "Australia",
    },
    "san-francisco": {
        "source": "virtual",
        "lat": 37.7749,
        "lon": -122.4194,
        "name": "San Francisco",
        "airport": "San Francisco International",
        "iata": "SFO",
        "city": "San Francisco",
        "country": "United States",
    },
    "saigon": {
        "source": "virtual",
        "lat": 10.8231,
        "lon": 106.6297,
        "name": "Ho Chi Minh City (Saigon)",
        "airport": "Tan Son Nhat International",
        "iata": "SGN",
        "city": "Ho Chi Minh City",
        "country": "Vietnam",
    },
    "london": {
        "source": "virtual",
        "lat": 51.47,
        "lon": -0.4543,
        "name": "London",
        "airport": "London Heathrow",
        "iata": "LHR",
        "city": "London",
        "country": "United Kingdom",
    },
    "new-york": {
        "source": "virtual",
        "lat": 40.6413,
        "lon": -73.7781,
        "name": "New York",
        "airport": "New York JFK",
        "iata": "JFK",
        "city": "New York",
        "country": "United States",
    },
    "tokyo": {
        "source": "virtual",
        "lat": 35.5494,
        "lon": 139.7798,
        "name": "Tokyo",
        "airport": "Tokyo Haneda",
        "iata": "HND",
        "city": "Tokyo",
        "country": "Japan",
    },
    "dubai": {
        "source": "virtual",
        "lat": 25.2532,
        "lon": 55.3657,
        "name": "Dubai",
        "airport": "Dubai International",
        "iata": "DXB",
        "city": "Dubai",
        "country": "United Arab Emirates",
    },
    "singapore": {
        "source": "virtual",
        "lat": 1.3644,
        "lon": 103.9915,
        "name": "Singapore",
        "airport": "Singapore Changi",
        "iata": "SIN",
        "city": "Singapore",
        "country": "Singapore",
    },
}

_VALID_PLUGIN_LOCATION_IDS = frozenset({*PLUGIN_LOCATION_PRESETS.keys(), "custom"})

_COORD_RE = re.compile(r"^\s*(-?\d+(?:\.\d+)?)\s*[,;\s]\s*(-?\d+(?:\.\d+)?)\s*$")
_MEM_GEO_CACHE: dict[str, tuple[float, list[dict[str, Any]]]] = {}
_LAST_NOMINATIM_TS = 0.0
_NOMINATIM_LOCK = threading.Lock()


def location_config_path() -> Path:
    return paths.config_dir() / "rtl-sdr-airspace-location.json"


def default_location_config() -> dict[str, Any]:
    return {
        "source": "local",
        "lat": DEFAULT_LAT,
        "lon": DEFAULT_LON,
        "name": DEFAULT_NAME,
        "airport": DEFAULT_AIRPORT,
        "iata": DEFAULT_IATA,
        "city": DEFAULT_CITY,
        "country": DEFAULT_COUNTRY,
        "title": DEFAULT_TITLE,
        "rangeNm": DEFAULT_RANGE_NM,
    }


def _apply_place_meta(cfg: dict[str, Any], *, prefer_name: str | None = None) -> dict[str, Any]:
    """Fill airport / city / country / title from explicit fields or nearest hub."""
    enriched = rtlsdr_airports.enrich_location_place_meta(
        float(cfg["lat"]),
        float(cfg["lon"]),
        airport=str(cfg.get("airport") or ""),
        iata=str(cfg.get("iata") or ""),
        city=str(cfg.get("city") or ""),
        country=str(cfg.get("country") or ""),
        name=str(prefer_name if prefer_name is not None else cfg.get("name") or ""),
    )
    cfg["airport"] = enriched["airport"]
    cfg["iata"] = enriched["iata"]
    cfg["city"] = enriched["city"]
    cfg["country"] = enriched["country"]
    if prefer_name is not None and prefer_name.strip():
        cfg["name"] = prefer_name.strip()[:80]
    else:
        cfg["name"] = enriched["name"]
    cfg["title"] = rtlsdr_airports.format_airspace_location_title(
        airport=cfg["airport"],
        iata=cfg["iata"],
        city=cfg["city"],
        country=cfg["country"],
        name=str(cfg.get("name") or ""),
    )
    return cfg


def enrich_location_place_meta_for_feed(
    lat: float,
    lon: float,
    *,
    name: str | None = None,
    airport: str | None = None,
    iata: str | None = None,
    city: str | None = None,
    country: str | None = None,
    title: str | None = None,
) -> dict[str, str]:
    """Normalise place fields for the ADS-B feed / HUD title overlay."""
    enriched = rtlsdr_airports.enrich_location_place_meta(
        lat,
        lon,
        airport=airport or "",
        iata=iata or "",
        city=city or "",
        country=country or "",
        name=name or "",
    )
    formatted = (title or "").strip() or rtlsdr_airports.format_airspace_location_title(
        airport=enriched["airport"],
        iata=enriched["iata"],
        city=enriched["city"],
        country=enriched["country"],
        name=enriched["name"],
    )
    return {
        "name": enriched["name"] or DEFAULT_NAME,
        "airport": enriched["airport"],
        "iata": enriched["iata"],
        "city": enriched["city"],
        "country": enriched["country"],
        "title": formatted,
    }


def read_location_config() -> dict[str, Any]:
    cfg = default_location_config()
    p = location_config_path()
    try:
        raw = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return cfg
    if not isinstance(raw, dict):
        return cfg
    src = str(raw.get("source") or "local").strip().lower()
    cfg["source"] = "virtual" if src == "virtual" else "local"
    try:
        lat = float(raw.get("lat", DEFAULT_LAT))
        lon = float(raw.get("lon", DEFAULT_LON))
        if -85.0 <= lat <= 85.0 and -180.0 <= lon <= 180.0:
            cfg["lat"] = round(lat, 5)
            cfg["lon"] = round(lon, 5)
    except (TypeError, ValueError):
        pass
    name = str(raw.get("name") or "").strip()
    if name:
        cfg["name"] = name[:80]
    for key, limit in (("airport", 80), ("iata", 8), ("city", 60), ("country", 60)):
        val = str(raw.get(key) or "").strip()
        if val:
            cfg[key] = val[:limit].upper() if key == "iata" else val[:limit]
    try:
        rnm = float(raw.get("rangeNm", DEFAULT_RANGE_NM))
        if 10.0 <= rnm <= 150.0:
            cfg["rangeNm"] = round(rnm, 1)
    except (TypeError, ValueError):
        pass
    return _apply_place_meta(cfg, prefer_name=str(cfg.get("name") or ""))


def write_location_config(patch: dict[str, Any]) -> dict[str, Any]:
    cur = read_location_config()
    prev_lat = float(cur["lat"])
    prev_lon = float(cur["lon"])
    if "source" in patch and patch["source"] is not None:
        src = str(patch["source"]).strip().lower()
        if src not in ("local", "virtual"):
            raise ValueError(f"invalid source mode: {src}")
        cur["source"] = src
    if "lat" in patch and patch["lat"] is not None:
        lat = float(patch["lat"])
        if not (-85.0 <= lat <= 85.0):
            raise ValueError("lat out of range (-85..85)")
        cur["lat"] = round(lat, 5)
    if "lon" in patch and patch["lon"] is not None:
        lon = float(patch["lon"])
        if not (-180.0 <= lon <= 180.0):
            raise ValueError("lon out of range (-180..180)")
        cur["lon"] = round(lon, 5)
    coords_changed = abs(float(cur["lat"]) - prev_lat) > 1e-5 or abs(float(cur["lon"]) - prev_lon) > 1e-5
    place_in_patch = any(k in patch for k in ("airport", "iata", "city", "country"))
    # Moving the origin without new place fields must re-resolve the nearest hub.
    if coords_changed and not place_in_patch:
        cur["airport"] = ""
        cur["iata"] = ""
        cur["city"] = ""
        cur["country"] = ""
    prefer_name: str | None = None
    if "name" in patch and patch["name"] is not None:
        nm = str(patch["name"]).strip()
        if nm:
            prefer_name = nm[:80]
            cur["name"] = prefer_name
    # Explicit place fields from Settings / HUD — empty string clears so nearest can refill.
    for key, limit in (("airport", 80), ("iata", 8), ("city", 60), ("country", 60)):
        if key not in patch:
            continue
        raw_val = patch[key]
        if raw_val is None:
            cur[key] = ""
            continue
        val = str(raw_val).strip()
        cur[key] = val[:limit].upper() if key == "iata" else val[:limit]
    if "rangeNm" in patch and patch["rangeNm"] is not None:
        rnm = float(patch["rangeNm"])
        if not math.isfinite(rnm):
            raise ValueError("rangeNm must be a finite number")
        cur["rangeNm"] = round(max(10.0, min(150.0, rnm)), 1)

    cur = _apply_place_meta(cur, prefer_name=prefer_name if prefer_name is not None else str(cur.get("name") or ""))

    p = location_config_path()
    p.parent.mkdir(parents=True, exist_ok=True)
    # Atomic replace so concurrent readers never observe a half-written JSON (which
    # briefly snaps the airspace origin back to the Sydney defaults).
    tmp = p.with_suffix(p.suffix + ".tmp")
    tmp.write_text(json.dumps(cur, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, p)
    invalidate_virtual_adsb_cache()
    return cur


def location_patch_from_plugin_config(cfg: dict[str, Any] | None) -> dict[str, Any] | None:
    """Map plugin.yml location knobs → write_location_config patch.

    Returns ``None`` when ``location`` is absent / empty so callers keep the
    existing backend file (HUD / prior PUT) unchanged.
    """
    if not isinstance(cfg, dict):
        return None
    raw_id = cfg.get("location")
    if raw_id is None:
        return None
    loc_id = str(raw_id).strip().lower()
    if not loc_id:
        return None
    if loc_id in PLUGIN_LOCATION_PRESETS:
        preset = PLUGIN_LOCATION_PRESETS[loc_id]
        return {
            "source": preset["source"],
            "lat": float(preset["lat"]),
            "lon": float(preset["lon"]),
            "name": str(preset["name"]),
            "airport": str(preset.get("airport") or ""),
            "iata": str(preset.get("iata") or ""),
            "city": str(preset.get("city") or ""),
            "country": str(preset.get("country") or ""),
        }
    if loc_id != "custom":
        raise ValueError(
            "invalid location preset "
            f"{loc_id!r}; expected {', '.join(sorted(_VALID_PLUGIN_LOCATION_IDS))}"
        )
    try:
        lat = float(cfg.get("locationLat", DEFAULT_LAT))
        lon = float(cfg.get("locationLon", DEFAULT_LON))
    except (TypeError, ValueError) as e:
        raise ValueError("locationLat/locationLon must be finite numbers") from e
    if not math.isfinite(lat) or not math.isfinite(lon):
        raise ValueError("locationLat/locationLon must be finite numbers")
    if not (-85.0 <= lat <= 85.0):
        raise ValueError("locationLat out of range (-85..85)")
    if not (-180.0 <= lon <= 180.0):
        raise ValueError("locationLon out of range (-180..180)")
    name = str(cfg.get("locationName") or "").strip()
    airport = str(cfg.get("locationAirport") or "").strip()
    city = str(cfg.get("locationCity") or "").strip()
    country = str(cfg.get("locationCountry") or "").strip()
    enriched = rtlsdr_airports.enrich_location_place_meta(
        lat,
        lon,
        airport=airport,
        city=city,
        country=country,
        name=name,
    )
    return {
        "source": "virtual",
        "lat": round(lat, 5),
        "lon": round(lon, 5),
        "name": enriched["name"],
        "airport": enriched["airport"],
        "iata": enriched["iata"],
        "city": enriched["city"],
        "country": enriched["country"],
    }


def apply_plugin_location_config(cfg: dict[str, Any] | None) -> dict[str, Any] | None:
    """Write the location file from plugin config when a location key is set.

    No-op (returns ``None``) when config has no ``location`` key so existing
    HUD / file state is preserved.
    """
    patch = location_patch_from_plugin_config(cfg)
    if patch is None:
        return None
    saved = write_location_config(patch)
    if saved.get("source") == "virtual":
        poll_virtual_adsb(float(saved["lat"]), float(saved["lon"]), float(saved.get("rangeNm", DEFAULT_RANGE_NM)))
    return saved


def plugin_config_from_location(doc: dict[str, Any] | None) -> dict[str, str]:
    """Inverse of location_patch_from_plugin_config for live knob sync."""
    cfg = doc if isinstance(doc, dict) else {}
    source = "virtual" if str(cfg.get("source") or "").strip().lower() == "virtual" else "local"
    try:
        lat = float(cfg.get("lat", DEFAULT_LAT))
        lon = float(cfg.get("lon", DEFAULT_LON))
    except (TypeError, ValueError):
        lat, lon = DEFAULT_LAT, DEFAULT_LON
    name = str(cfg.get("name") or DEFAULT_NAME).strip() or DEFAULT_NAME
    airport = str(cfg.get("airport") or "").strip()
    city = str(cfg.get("city") or "").strip()
    country = str(cfg.get("country") or "").strip()
    if source == "local":
        return {
            "location": "local",
            "locationLat": str(DEFAULT_LAT),
            "locationLon": str(DEFAULT_LON),
            "locationName": DEFAULT_NAME,
            "locationAirport": DEFAULT_AIRPORT,
            "locationCity": DEFAULT_CITY,
            "locationCountry": DEFAULT_COUNTRY,
        }
    for pid, preset in PLUGIN_LOCATION_PRESETS.items():
        if preset["source"] != "virtual":
            continue
        # Exact match only (5-dp file precision) — nearby custom coords must stay custom.
        if abs(float(preset["lat"]) - lat) < 1e-5 and abs(float(preset["lon"]) - lon) < 1e-5:
            return {
                "location": pid,
                "locationLat": str(preset["lat"]),
                "locationLon": str(preset["lon"]),
                "locationName": str(preset["name"]),
                "locationAirport": str(preset.get("airport") or ""),
                "locationCity": str(preset.get("city") or ""),
                "locationCountry": str(preset.get("country") or ""),
            }
    return {
        "location": "custom",
        "locationLat": str(round(lat, 5)),
        "locationLon": str(round(lon, 5)),
        "locationName": name[:80],
        "locationAirport": airport[:80],
        "locationCity": city[:60],
        "locationCountry": country[:60],
    }


def _geo_cache_file(norm_q: str) -> Path:
    root = rtlsdr_earth._cache_root()
    root.mkdir(parents=True, exist_ok=True)
    h = hashlib.sha256(norm_q.encode("utf-8")).hexdigest()[:16]
    return root / f"geocode_{h}.json"


def _match_presets(query: str) -> list[dict[str, Any]]:
    ql = query.strip().lower()
    if not ql:
        return [dict(p, preset=True) for p in PRESET_LOCATIONS[:6]]
    tokens = [t for t in re.split(r"[\s,]+", ql) if t]
    scored: list[tuple[int, dict[str, Any]]] = []
    for p in PRESET_LOCATIONS:
        hay = f"{p['id']} {p['name']} {p['displayName']} {p['country']}".lower()
        if ql == p["id"] or ql == p["name"].lower():
            scored.append((100, dict(p, preset=True)))
        elif ql in hay:
            scored.append((70, dict(p, preset=True)))
        elif tokens and all(t in hay for t in tokens):
            scored.append((55, dict(p, preset=True)))
    scored.sort(key=lambda pair: -pair[0])
    return [row for _, row in scored]


def geocode_place(query: str, *, allow_network: bool = True, limit: int = 6) -> list[dict[str, Any]]:
    """Resolve a place name or `lat, lon` pair to geocoded candidates with disk & memory caching."""
    q = (query or "").strip()
    if not q:
        return _match_presets("")

    # 1. Direct lat, lon input
    m = _COORD_RE.match(q)
    if m:
        lat = float(m.group(1))
        lon = float(m.group(2))
        if -85.0 <= lat <= 85.0 and -180.0 <= lon <= 180.0:
            label = f"{lat:.4f}°, {lon:.4f}°"
            return [{"name": label, "displayName": f"Coordinates ({label})", "lat": round(lat, 5), "lon": round(lon, 5), "country": ""}]

    presets = _match_presets(q)
    norm_q = re.sub(r"\s+", " ", q.lower())
    now = time.time()

    # Exact preset hit returns immediately without hitting Nominatim
    if presets and (norm_q == presets[0]["name"].lower() or norm_q == str(presets[0].get("id", "")).lower()):
        return presets[:limit]

    mem = _MEM_GEO_CACHE.get(norm_q)
    if mem and (now - mem[0]) < GEOCODE_CACHE_TTL_S:
        return _combine_geo(presets, mem[1], limit)

    cfile = _geo_cache_file(norm_q)
    try:
        if cfile.is_file() and (now - cfile.stat().st_mtime) < GEOCODE_CACHE_TTL_S:
            disk = json.loads(cfile.read_text(encoding="utf-8"))
            if isinstance(disk, list):
                _MEM_GEO_CACHE[norm_q] = (now, disk)
                return _combine_geo(presets, disk, limit)
    except (OSError, json.JSONDecodeError):
        pass

    # Cache a fixed result count, then slice by the caller's limit so concurrent
    # geocodes with different limits still share one Nominatim round-trip.
    cache_limit = max(12, min(24, int(limit) if limit else 6))
    net_results: list[dict[str, Any]] = []
    if allow_network and not os.environ.get("ZOTO_VIZ_RTLSDR_NO_NET"):
        global _LAST_NOMINATIM_TS
        # Rate-limit outside the lock so concurrent waiters don't stack sleeps while holding it.
        with _NOMINATIM_LOCK:
            wait = 1.0 - (time.monotonic() - _LAST_NOMINATIM_TS)
        if 0 < wait <= 1.0:
            time.sleep(wait)
        with _NOMINATIM_LOCK:
            # Re-check after sleep: another waiter may have just issued a request.
            wait2 = 1.0 - (time.monotonic() - _LAST_NOMINATIM_TS)
            if wait2 > 0:
                # Drop through to cache/presets rather than stacking another sleep under load.
                return _combine_geo(presets, [], limit)
            _LAST_NOMINATIM_TS = time.monotonic()
        params = urllib.parse.urlencode(
            {"format": "jsonv2", "limit": str(cache_limit), "q": q, "addressdetails": "1"}
        )
        req = urllib.request.Request(
            f"{NOMINATIM_URL}?{params}",
            headers={"User-Agent": USER_AGENT, "Accept-Language": "en"},
        )
        try:
            with urllib.request.urlopen(req, timeout=WEB_TIMEOUT_S) as resp:
                rows = json.loads(resp.read().decode("utf-8"))
            if isinstance(rows, list):
                for r in rows:
                    if not isinstance(r, dict):
                        continue
                    try:
                        lat = round(float(r["lat"]), 5)
                        lon = round(float(r["lon"]), 5)
                    except (KeyError, TypeError, ValueError):
                        continue
                    disp = str(r.get("display_name") or "").strip()
                    short = str(r.get("name") or (disp.split(",")[0] if disp else q)).strip()
                    addr = r.get("address") if isinstance(r.get("address"), dict) else {}
                    country = str(addr.get("country") or "").strip()
                    net_results.append(
                        {
                            "name": short[:60],
                            "displayName": disp[:120] or short,
                            "lat": lat,
                            "lon": lon,
                            "country": country,
                        }
                    )
        except (OSError, urllib.error.URLError, json.JSONDecodeError, ValueError):
            # Negative-cache empty results briefly so a Nominatim outage does not
            # hammer the event-loop thread pool on every MCP / HUD search.
            _MEM_GEO_CACHE[norm_q] = (now, [])
            net_results = []

        if net_results:
            _MEM_GEO_CACHE[norm_q] = (now, net_results)
            try:
                cfile.write_text(json.dumps(net_results), encoding="utf-8")
            except OSError:
                pass

    return _combine_geo(presets, net_results, limit)


def _combine_geo(presets: list[dict[str, Any]], net: list[dict[str, Any]], limit: int) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for row in list(presets) + list(net):
        dup = False
        for k in out:
            if abs(float(row["lat"]) - float(k["lat"])) < 0.03 and abs(float(row["lon"]) - float(k["lon"])) < 0.03:
                dup = True
                break
        if not dup:
            out.append(row)
        if len(out) >= limit:
            break
    return out


# ---------------------------------------------------------------------------
# Live public web ADS-B fetcher (adsb.lol -> airplanes.live -> OpenSky)
# ---------------------------------------------------------------------------

def _float(v: Any, default: float = 0.0) -> float:
    try:
        return float(v)
    except (TypeError, ValueError):
        return default


def _optional_float(v: Any) -> float | None:
    if v is None:
        return None
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def _parse_adsbx_v2(doc: dict[str, Any], *, max_aircraft: int = 24) -> list[dict[str, Any]]:
    rows = doc.get("ac") or doc.get("aircraft")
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
        alt_raw = row.get("alt_baro")
        on_ground = alt_raw == "ground" or bool(row.get("ground") or row.get("on_ground"))
        if on_ground:
            alt_ft = 0.0
        elif alt_raw is not None:
            alt_ft = _float(alt_raw, _float(row.get("alt_geom"), 0.0))
        else:
            alt_ft = _float(row.get("alt_geom"), 0.0)
        # Skip stationary ground vehicles / parked aircraft with zero speed & altitude
        gs = _float(row.get("gs"), _float(row.get("tas"), 0.0))
        if (on_ground or alt_ft <= 50.0) and gs < 35.0:
            continue
        callsign = str(row.get("flight") or row.get("r") or "").strip()
        # Preserve missing track as absent — never snap to 0° North.
        track = _optional_float(row.get("track"))
        if track is None:
            track = _optional_float(row.get("true_heading"))
        vr = _float(row.get("baro_rate"), _float(row.get("geom_rate"), 0.0))
        rssi_db = _float(row.get("rssi"), -18.0)
        rssi = max(0.35, min(1.0, (rssi_db + 35.0) / 28.0))
        seen_pos = _optional_float(row.get("seen_pos"))
        if seen_pos is None:
            seen_pos = _optional_float(row.get("seen"))
        item: dict[str, Any] = {
            "icao": hex_id,
            "callsign": callsign,
            "lat": lat_f,
            "lon": lon_f,
            "altFt": max(0.0, alt_ft),
            "gsKt": max(0.0, gs),
            "vertRateFpm": vr,
            "rssiDb": rssi_db,
            "rssi": rssi,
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
    # Sort airborne traffic with valid callsigns & strong signal first
    out.sort(key=lambda a: (0 if a["callsign"] else 1, -float(a["rssi"]), -float(a["altFt"])))
    return out[:max_aircraft]


def _parse_opensky(doc: dict[str, Any], *, max_aircraft: int = 24) -> list[dict[str, Any]]:
    states = doc.get("states")
    if not isinstance(states, list):
        return []
    out: list[dict[str, Any]] = []
    for st in states:
        if not isinstance(st, list) or len(st) < 12:
            continue
        hex_id = str(st[0] or "").strip().lower()
        lon = st[5]
        lat = st[6]
        if not hex_id or lat is None or lon is None:
            continue
        on_ground = bool(st[8])
        vel_mps = _float(st[9], 0.0)
        gs_kt = vel_mps * 1.94384
        alt_m = _float(st[13] if len(st) > 13 and st[13] is not None else st[7], 0.0)
        alt_ft = max(0.0, alt_m * 3.28084)
        if on_ground and gs_kt < 35.0:
            continue
        callsign = str(st[1] or "").strip()
        track = _optional_float(st[10])
        vr_fpm = _float(st[11], 0.0) * 196.85
        item: dict[str, Any] = {
            "icao": hex_id,
            "callsign": callsign,
            "lat": float(lat),
            "lon": float(lon),
            "altFt": alt_ft,
            "gsKt": gs_kt,
            "vertRateFpm": vr_fpm,
            "rssiDb": -16.0,
            "rssi": 0.78,
            "onGround": on_ground,
        }
        if track is not None:
            item["track"] = track % 360.0
        if len(st) > 14 and st[14]:
            item["squawk"] = str(st[14]).strip()
        out.append(item)
    out.sort(key=lambda a: (0 if a["callsign"] else 1, -float(a["altFt"])))
    return out[:max_aircraft]


_PROVIDER_FAIL_UNTIL: dict[str, float] = {}
_PROVIDER_FAIL_LOCK = threading.Lock()


def _provider_available(name: str) -> bool:
    with _PROVIDER_FAIL_LOCK:
        until = _PROVIDER_FAIL_UNTIL.get(name, 0.0)
        return time.monotonic() >= until


def _mark_provider_failed(name: str) -> None:
    backoff = PROVIDER_BACKOFF_S.get(name, 15.0)
    with _PROVIDER_FAIL_LOCK:
        _PROVIDER_FAIL_UNTIL[name] = time.monotonic() + backoff


def _http_get_json(url: str, timeout: float = WEB_TIMEOUT_S) -> dict[str, Any] | None:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            if getattr(resp, "status", 200) and int(getattr(resp, "status", 200)) >= 400:
                return None
            doc = json.loads(resp.read().decode("utf-8"))
        return doc if isinstance(doc, dict) else None
    except (OSError, urllib.error.URLError, json.JSONDecodeError, ValueError):
        return None


def fetch_virtual_adsb_sync(lat: float, lon: float, range_nm: float = DEFAULT_RANGE_NM) -> tuple[list[dict[str, Any]], str]:
    """Fetch live real-world ADS-B aircraft from public web APIs with cascading fallbacks."""
    if os.environ.get("ZOTO_VIZ_RTLSDR_NO_NET") or os.environ.get("ZOTO_VIZ_RTLSDR_FORCE_SIM", "").lower() in ("1", "true"):
        return [], "offline"
    nm = int(max(10, min(150, round(range_nm))))

    # 1. Primary: adsb.lol v2
    if _provider_available("adsb.lol"):
        doc = _http_get_json(ADSB_LOL_URL.format(lat=lat, lon=lon, nm=nm), timeout=WEB_TIMEOUT_S)
        if doc:
            ac = _parse_adsbx_v2(doc)
            if ac:
                return ac, "adsb.lol"
        else:
            _mark_provider_failed("adsb.lol")

    # 2. Secondary: airplanes.live v2 (often 403s — backoff aggressively)
    if _provider_available("airplanes.live"):
        doc = _http_get_json(AIRPLANES_LIVE_URL.format(lat=lat, lon=lon, nm=nm), timeout=WEB_TIMEOUT_S)
        if doc:
            ac = _parse_adsbx_v2(doc)
            if ac:
                return ac, "airplanes.live"
        else:
            _mark_provider_failed("airplanes.live")

    # 3. Tertiary: OpenSky Network bounding box (tight timeout — can hang for 12s+)
    if _provider_available("opensky"):
        deg_lat = (nm * 1.852) / 111.32
        deg_lon = deg_lat / max(0.2, math.cos(math.radians(lat)))
        url = OPENSKY_URL.format(
            lamin=max(-85.0, lat - deg_lat),
            lomin=max(-180.0, lon - deg_lon),
            lamax=min(85.0, lat + deg_lat),
            lomax=min(180.0, lon + deg_lon),
        )
        doc = _http_get_json(url, timeout=OPENSKY_TIMEOUT_S)
        if doc:
            ac = _parse_opensky(doc)
            if ac:
                return ac, "opensky"
        else:
            _mark_provider_failed("opensky")

    return [], "unavailable"


# Non-blocking background cache so the 1 Hz monitor loop never stalls on external HTTP calls.
_VIRTUAL_LOCK = threading.Lock()
_VIRTUAL_STATE: dict[str, Any] = {
    "key": "",
    "aircraft": [],
    "provider": "",
    "fetchedAt": 0.0,
    "lastAttemptAt": 0.0,
    "inflight": False,
}


def invalidate_virtual_adsb_cache() -> None:
    with _VIRTUAL_LOCK:
        _VIRTUAL_STATE["key"] = ""
        _VIRTUAL_STATE["aircraft"] = []
        _VIRTUAL_STATE["provider"] = ""
        _VIRTUAL_STATE["fetchedAt"] = 0.0
        _VIRTUAL_STATE["lastAttemptAt"] = 0.0


def _refresh_virtual_worker(key: str, lat: float, lon: float, range_nm: float) -> None:
    try:
        ac, provider = fetch_virtual_adsb_sync(lat, lon, range_nm)
        now = time.monotonic()
        with _VIRTUAL_LOCK:
            if _VIRTUAL_STATE["key"] == key:
                if ac:
                    _VIRTUAL_STATE["aircraft"] = ac
                    _VIRTUAL_STATE["provider"] = provider
                    _VIRTUAL_STATE["fetchedAt"] = now
                elif not _VIRTUAL_STATE["aircraft"]:
                    _VIRTUAL_STATE["provider"] = provider
    finally:
        with _VIRTUAL_LOCK:
            _VIRTUAL_STATE["inflight"] = False


def poll_virtual_adsb(lat: float, lon: float, range_nm: float = DEFAULT_RANGE_NM) -> tuple[list[dict[str, Any]], str]:
    """Return latest cached virtual ADS-B aircraft immediately and schedule background refresh if stale."""
    key = f"{lat:.3f},{lon:.3f},{int(round(range_nm))}"
    now = time.monotonic()
    should_spawn = False
    with _VIRTUAL_LOCK:
        if _VIRTUAL_STATE["key"] != key:
            _VIRTUAL_STATE["key"] = key
            _VIRTUAL_STATE["aircraft"] = []
            _VIRTUAL_STATE["provider"] = ""
            _VIRTUAL_STATE["fetchedAt"] = 0.0
            _VIRTUAL_STATE["lastAttemptAt"] = 0.0
        if not _VIRTUAL_STATE["inflight"] and (now - _VIRTUAL_STATE["lastAttemptAt"]) >= VIRTUAL_POLL_MIN_S:
            _VIRTUAL_STATE["inflight"] = True
            _VIRTUAL_STATE["lastAttemptAt"] = now
            should_spawn = True
        # Serve last-good aircraft during an in-flight refresh even past VIRTUAL_STALE_S
        # so the view never flickers to empty/sim while a provider is still responding.
        age = now - _VIRTUAL_STATE["fetchedAt"]
        inflight = bool(_VIRTUAL_STATE["inflight"])
        cached = list(_VIRTUAL_STATE["aircraft"])
        if age <= VIRTUAL_STALE_S or (inflight and cached):
            ac = cached
        else:
            ac = []
        provider = str(_VIRTUAL_STATE["provider"] or "")
    if should_spawn:
        t = threading.Thread(target=_refresh_virtual_worker, args=(key, lat, lon, range_nm), daemon=True)
        t.start()
    return ac, provider


# ---------------------------------------------------------------------------
# HTTP Endpoints
# ---------------------------------------------------------------------------

async def api_geocode_http(request: web.Request) -> web.Response:
    if request.match_info.get("id") != "rtl-sdr-airspace":
        return web.json_response({"error": "not found"}, status=404)
    q = request.rel_url.query.get("q", "").strip()
    results = await asyncio.to_thread(geocode_place, q)
    return web.json_response({"ok": True, "query": q, "results": results, "presets": list(PRESET_LOCATIONS[:6])})


async def api_location_http(request: web.Request) -> web.Response:
    if request.match_info.get("id") != "rtl-sdr-airspace":
        return web.json_response({"error": "not found"}, status=404)
    if request.method == "GET":
        cfg = read_location_config()
        return web.json_response({"ok": True, **cfg, "presets": list(PRESET_LOCATIONS[:6])})
    try:
        body = await request.json()
    except Exception:
        return web.json_response({"error": "JSON body required"}, status=400)
    if not isinstance(body, dict):
        return web.json_response({"error": "JSON object required"}, status=400)

    patch: dict[str, Any] = {}
    if "source" in body:
        patch["source"] = body["source"]
    if "rangeNm" in body:
        patch["rangeNm"] = body["rangeNm"]
    if "query" in body and str(body["query"]).strip() and ("lat" not in body or "lon" not in body):
        q = str(body["query"]).strip()
        hits = await asyncio.to_thread(geocode_place, q)
        if not hits:
            return web.json_response({"error": f"location not found: {q}"}, status=404)
        top = hits[0]
        patch["lat"] = top["lat"]
        patch["lon"] = top["lon"]
        patch["name"] = top["name"]
        patch.setdefault("source", "virtual")
    else:
        if "lat" in body:
            patch["lat"] = body["lat"]
        if "lon" in body:
            patch["lon"] = body["lon"]
        if "name" in body:
            patch["name"] = body["name"]
        for key in ("airport", "iata", "city", "country"):
            if key in body:
                patch[key] = body[key]

    try:
        saved = write_location_config(patch)
    except (TypeError, ValueError) as e:
        return web.json_response({"error": str(e)}, status=400)
    # Kick off immediate virtual ADS-B prefetch when switching into virtual mode
    if saved["source"] == "virtual":
        poll_virtual_adsb(float(saved["lat"]), float(saved["lon"]), float(saved["rangeNm"]))
    return web.json_response({"ok": True, **saved, "presets": list(PRESET_LOCATIONS[:6])})
