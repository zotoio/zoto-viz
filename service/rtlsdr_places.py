"""Ground town, suburb, city, airport, and landmark resolver for rtl-sdr-airspace.

Dynamically queries OpenStreetMap Overpass around the active receiver coordinates with
on-disk caching under `~/.cache/zoto-viz/rtl-sdr-earth/`, merged with a curated built-in
catalog covering Sydney / Greater NSW and major world aviation hubs so ground labels on
stalks always appear crisply even offline or when Overpass is rate-limited.
"""
from __future__ import annotations

import asyncio
import json
import math
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

from aiohttp import web

from service import rtlsdr_earth

OVERPASS_URL = "https://overpass-api.de/api/interpreter"
USER_AGENT = "zoto-viz/rtl-sdr-airspace (ground-place-labels)"
PLACES_CACHE_TTL_S = 7 * 86400
OVERPASS_TIMEOUT_S = 5.0

# Curated built-in catalog: (name, lat, lon, kind, importance 1..10)
# kinds: "airport" | "city" | "town" | "suburb" | "landmark"
BUILTIN_PLACES: tuple[tuple[str, float, float, str, int], ...] = (
    # --- Sydney & Greater NSW ---
    ("Sydney", -33.8688, 151.2093, "city", 10),
    ("Sydney Airport (SYD)", -33.9461, 151.1772, "airport", 10),
    ("Sydney Harbour", -33.8548, 151.2360, "landmark", 8),
    ("Botany Bay", -33.9890, 151.1960, "landmark", 8),
    ("Parramatta", -33.8150, 151.0011, "city", 9),
    ("Chatswood", -33.7969, 151.1831, "suburb", 7),
    ("North Sydney", -33.8390, 151.2070, "suburb", 7),
    ("Manly", -33.7969, 151.2840, "town", 8),
    ("Bondi", -33.8915, 151.2767, "suburb", 8),
    ("Coogee", -33.9210, 151.2580, "suburb", 6),
    ("Cronulla", -34.0574, 151.1522, "town", 8),
    ("Bankstown Airport", -33.9244, 150.9883, "airport", 8),
    ("Liverpool", -33.9209, 150.9231, "town", 8),
    ("Penrith", -33.7507, 150.6877, "city", 9),
    ("Blacktown", -33.7688, 150.9063, "town", 7),
    ("Campbelltown", -34.0650, 150.8142, "town", 8),
    ("Hornsby", -33.7025, 151.0994, "town", 7),
    ("Dee Why", -33.7514, 151.2873, "suburb", 6),
    ("Palm Beach", -33.6010, 151.3210, "landmark", 7),
    ("Sutherland", -34.0310, 151.0570, "suburb", 6),
    ("Camden", -34.0544, 150.6958, "town", 7),
    ("Richmond", -33.5995, 150.7510, "town", 7),
    ("Katoomba", -33.7124, 150.3119, "town", 9),
    ("Wollongong", -34.4278, 150.8931, "city", 9),
    ("Gosford", -33.4269, 151.3417, "city", 9),
    # --- Melbourne ---
    ("Melbourne", -37.8136, 144.9631, "city", 10),
    ("Melbourne Airport (MEL)", -37.6690, 144.8410, "airport", 10),
    ("Geelong", -38.1499, 144.3617, "city", 9),
    ("St Kilda", -37.8679, 144.9809, "suburb", 7),
    ("Frankston", -38.1414, 145.1228, "town", 8),
    ("Dandenong", -37.9810, 145.2150, "town", 8),
    # --- Brisbane ---
    ("Brisbane", -27.4698, 153.0251, "city", 10),
    ("Brisbane Airport (BNE)", -27.3842, 153.1175, "airport", 10),
    ("Gold Coast", -28.0167, 153.4000, "city", 9),
    ("Ipswich", -27.6144, 152.7608, "town", 8),
    ("Redcliffe", -27.2270, 153.1060, "town", 7),
    # --- London & Heathrow ---
    ("London", 51.5074, -0.1278, "city", 10),
    ("Heathrow Airport (LHR)", 51.4700, -0.4543, "airport", 10),
    ("Gatwick Airport (LGW)", 51.1537, -0.1821, "airport", 9),
    ("London City (LCY)", 51.5048, 0.0495, "airport", 8),
    ("Windsor", 51.4839, -0.6044, "town", 8),
    ("Reading", 51.4543, -0.9781, "city", 8),
    ("Slough", 51.5105, -0.5950, "town", 7),
    ("Guildford", 51.2362, -0.5704, "town", 8),
    ("Richmond", 51.4613, -0.3037, "suburb", 7),
    ("Wimbledon", 51.4214, -0.2064, "suburb", 7),
    ("Croydon", 51.3762, -0.0982, "town", 8),
    ("Watford", 51.6565, -0.3903, "town", 7),
    ("St Albans", 51.7520, -0.3360, "town", 7),
    ("Canary Wharf", 51.5054, -0.0235, "landmark", 8),
    ("Greenwich", 51.4826, 0.0077, "landmark", 7),
    ("Thames Estuary", 51.4900, 0.5200, "landmark", 7),
    # --- New York & JFK ---
    ("New York City", 40.7128, -74.0060, "city", 10),
    ("JFK Airport (JFK)", 40.6413, -73.7781, "airport", 10),
    ("LaGuardia (LGA)", 40.7769, -73.8740, "airport", 9),
    ("Newark Airport (EWR)", 40.6895, -74.1745, "airport", 9),
    ("Manhattan", 40.7831, -73.9712, "landmark", 9),
    ("Brooklyn", 40.6782, -73.9442, "suburb", 8),
    ("Queens", 40.7282, -73.7949, "suburb", 8),
    ("Staten Island", 40.5795, -74.1502, "suburb", 7),
    ("Jersey City", 40.7178, -74.0431, "city", 8),
    ("Yonkers", 40.9312, -73.8987, "town", 7),
    ("Hempstead", 40.7062, -73.6187, "town", 7),
    ("Long Beach", 40.5884, -73.6579, "town", 7),
    ("White Plains", 41.0340, -73.7629, "town", 7),
    ("Stamford", 41.0534, -73.5387, "city", 8),
    # --- Tokyo & Haneda ---
    ("Tokyo", 35.6762, 139.6503, "city", 10),
    ("Haneda Airport (HND)", 35.5494, 139.7798, "airport", 10),
    ("Narita Airport (NRT)", 35.7720, 140.3929, "airport", 9),
    ("Yokohama", 35.4437, 139.6380, "city", 9),
    ("Kawasaki", 35.5308, 139.7030, "city", 8),
    ("Chiba", 35.6074, 140.1065, "city", 8),
    ("Shibuya", 35.6580, 139.7016, "suburb", 7),
    ("Shinjuku", 35.6938, 139.7034, "suburb", 7),
    ("Odaiba", 35.6272, 139.7764, "landmark", 7),
    ("Tokyo Bay", 35.4800, 139.8800, "landmark", 8),
    ("Kamakura", 35.3192, 139.5467, "town", 8),
    ("Saitama", 35.8617, 139.6455, "city", 8),
    ("Funabashi", 35.6947, 139.9826, "town", 7),
    ("Yokosuka", 35.2815, 139.6722, "town", 7),
    # --- Los Angeles & LAX ---
    ("Los Angeles", 34.0522, -118.2437, "city", 10),
    ("LAX Airport (LAX)", 33.9416, -118.4085, "airport", 10),
    ("Santa Monica", 34.0195, -118.4912, "town", 8),
    ("Beverly Hills", 34.0736, -118.4004, "suburb", 7),
    ("Long Beach", 33.7701, -118.1937, "city", 9),
    ("Pasadena", 34.1478, -118.1445, "city", 8),
    ("Malibu", 34.0259, -118.7798, "town", 8),
    ("Torrance", 33.8358, -118.3406, "town", 7),
    ("Inglewood", 33.9617, -118.3531, "suburb", 6),
    ("Burbank (BUR)", 34.2007, -118.3585, "airport", 8),
    ("Anaheim", 33.8366, -117.9143, "city", 8),
    ("Glendale", 34.1425, -118.2551, "town", 7),
    ("Santa Monica Bay", 33.9400, -118.5400, "landmark", 7),
    # --- Paris & CDG / Orly ---
    ("Paris", 48.8566, 2.3522, "city", 10),
    ("Charles de Gaulle (CDG)", 49.0097, 2.5479, "airport", 10),
    ("Paris Orly (ORY)", 48.7262, 2.3652, "airport", 9),
    ("Versailles", 48.8049, 2.1204, "town", 8),
    ("La Défense", 48.8918, 2.2381, "landmark", 8),
    ("Saint-Denis", 48.9362, 2.3574, "town", 7),
    ("Boulogne-Billancourt", 48.8397, 2.2399, "suburb", 7),
    ("Créteil", 48.7904, 2.4556, "town", 7),
    ("Meaux", 48.9603, 2.8883, "town", 7),
    ("Cergy", 49.0365, 2.0630, "town", 7),
    ("Évry", 48.6298, 2.4418, "town", 7),
    # --- Singapore ---
    ("Singapore", 1.3521, 103.8198, "city", 10),
    ("Changi Airport (SIN)", 1.3644, 103.9915, "airport", 10),
    ("Marina Bay", 1.2834, 103.8607, "landmark", 8),
    ("Sentosa", 1.2494, 103.8303, "landmark", 8),
    ("Jurong", 1.3329, 103.7436, "town", 7),
    ("Johor Bahru", 1.4927, 103.7414, "city", 9),
    # --- Auckland ---
    ("Auckland", -36.8485, 174.7633, "city", 10),
    ("Auckland Airport (AKL)", -37.0082, 174.7850, "airport", 10),
    ("North Shore", -36.7900, 174.7700, "suburb", 7),
    ("Manukau", -36.9928, 174.8799, "town", 7),
    ("Waiheke Island", -36.8019, 175.0840, "landmark", 8),
    # --- Dubai ---
    ("Dubai", 25.2048, 55.2708, "city", 10),
    ("Dubai Airport (DXB)", 25.2532, 55.3657, "airport", 10),
    ("Sharjah", 25.3463, 55.4209, "city", 9),
    ("Palm Jumeirah", 25.1124, 55.1390, "landmark", 8),
    ("Dubai Marina", 25.0805, 55.1403, "suburb", 7),
    # --- San Francisco ---
    ("San Francisco", 37.7749, -122.4194, "city", 10),
    ("SFO Airport (SFO)", 37.6213, -122.3790, "airport", 10),
    ("Oakland", 37.8044, -122.2712, "city", 9),
    ("San Jose", 37.3382, -121.8863, "city", 9),
    ("Golden Gate", 37.8199, -122.4783, "landmark", 9),
    ("Palo Alto", 37.4419, -122.1430, "town", 8),
    ("Berkeley", 37.8715, -122.2730, "town", 8),
    # --- Frankfurt ---
    ("Frankfurt", 50.1109, 8.6821, "city", 10),
    ("Frankfurt Airport (FRA)", 50.0379, 8.5622, "airport", 10),
    ("Mainz", 49.9929, 8.2473, "city", 8),
    ("Wiesbaden", 50.0782, 8.2398, "city", 8),
    ("Darmstadt", 49.8728, 8.6512, "city", 8),
    ("Offenbach", 50.0956, 8.7761, "town", 7),
)


def _haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371.0
    p1 = math.radians(lat1)
    p2 = math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp * 0.5) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl * 0.5) ** 2
    return 2 * r * math.asin(min(1.0, math.sqrt(max(0.0, a))))


def _cache_path(lat: float, lon: float, radius_km: float) -> Path:
    root = rtlsdr_earth._cache_root()
    root.mkdir(parents=True, exist_ok=True)
    return root / f"places_{lat:.2f}_{lon:.2f}_{int(round(radius_km))}.json"


def builtin_places_near(lat: float, lon: float, radius_km: float = 80.0) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for name, plat, plon, kind, importance in BUILTIN_PLACES:
        dist = _haversine_km(lat, lon, plat, plon)
        if dist <= radius_km:
            out.append(
                {
                    "name": name,
                    "lat": round(plat, 5),
                    "lon": round(plon, 5),
                    "kind": kind,
                    "importance": importance,
                    "distanceKm": round(dist, 1),
                    "source": "builtin",
                }
            )
    return out


def _fetch_overpass_places(lat: float, lon: float, radius_km: float) -> list[dict[str, Any]]:
    rad_m = int(max(10_000, min(90_000, radius_km * 1000)))
    query = (
        f"[out:json][timeout:4];"
        f"("
        f'node["place"~"^(city|town|suburb)$"]["name"](around:{rad_m},{lat:.4f},{lon:.4f});'
        f'node["aeroway"="aerodrome"]["iata"]["name"](around:{rad_m},{lat:.4f},{lon:.4f});'
        f");"
        f"out body 80;"
    )
    body = urllib.parse.urlencode({"data": query}).encode("utf-8")
    req = urllib.request.Request(
        OVERPASS_URL,
        data=body,
        headers={
            "User-Agent": USER_AGENT,
            "Content-Type": "application/x-www-form-urlencoded",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=OVERPASS_TIMEOUT_S) as resp:
            doc = json.loads(resp.read().decode("utf-8"))
    except (OSError, urllib.error.URLError, json.JSONDecodeError, ValueError):
        return []

    elements = doc.get("elements") if isinstance(doc, dict) else None
    if not isinstance(elements, list):
        return []

    out: list[dict[str, Any]] = []
    for el in elements:
        if not isinstance(el, dict):
            continue
        tags = el.get("tags")
        if not isinstance(tags, dict):
            continue
        name = str(tags.get("name:en") or tags.get("name") or "").strip()
        if not name or len(name) > 40:
            continue
        plat = el.get("lat")
        plon = el.get("lon")
        if not isinstance(plat, (int, float)) or not isinstance(plon, (int, float)):
            continue
        aeroway = str(tags.get("aeroway") or "")
        iata = str(tags.get("iata") or "").strip().upper()
        place = str(tags.get("place") or "")
        if aeroway == "aerodrome" and iata:
            kind = "airport"
            imp = 10
            if iata not in name:
                name = f"{name} ({iata})"
        elif place == "city":
            kind = "city"
            imp = 9
        elif place == "town":
            kind = "town"
            imp = 7
        else:
            kind = "suburb"
            imp = 5
        pop_raw = tags.get("population")
        try:
            pop = int(str(pop_raw).replace(",", "").strip()) if pop_raw else 0
        except ValueError:
            pop = 0
        if pop >= 500_000:
            imp = min(10, imp + 1)
        elif pop >= 80_000:
            imp = min(9, imp + 1)
        dist = _haversine_km(lat, lon, float(plat), float(plon))
        out.append(
            {
                "name": name,
                "lat": round(float(plat), 5),
                "lon": round(float(plon), 5),
                "kind": kind,
                "importance": imp,
                "distanceKm": round(dist, 1),
                "source": "osm",
            }
        )
    return out


def _merge_and_dedupe(primary: list[dict[str, Any]], secondary: list[dict[str, Any]], limit: int = 44) -> list[dict[str, Any]]:
    combined = list(primary) + list(secondary)
    combined.sort(key=lambda p: (-int(p.get("importance", 5)), float(p.get("distanceKm", 999.0)), str(p.get("name", ""))))
    out: list[dict[str, Any]] = []
    seen_names: set[str] = set()
    for p in combined:
        norm = str(p.get("name") or "").strip().lower()
        if not norm or norm in seen_names:
            continue
        # Drop near-duplicate places within 1.8 km with similar/same importance
        too_close = False
        for kept in out:
            if _haversine_km(float(p["lat"]), float(p["lon"]), float(kept["lat"]), float(kept["lon"])) < 1.8:
                if kept["kind"] == p["kind"] or norm in str(kept["name"]).lower() or str(kept["name"]).lower() in norm:
                    too_close = True
                    break
        if too_close:
            continue
        seen_names.add(norm)
        out.append(p)
        if len(out) >= limit:
            break
    return out


def fetch_places_around(
    lat: float,
    lon: float,
    *,
    radius_km: float = 80.0,
    allow_network: bool = True,
) -> list[dict[str, Any]]:
    """Return prioritized ground towns, suburbs, cities, airports, and landmarks near `(lat, lon)`."""
    radius_km = max(15.0, min(140.0, float(radius_km)))
    cpath = _cache_path(lat, lon, radius_km)
    now = time.time()
    try:
        if cpath.is_file() and (now - cpath.stat().st_mtime) < PLACES_CACHE_TTL_S:
            cached = json.loads(cpath.read_text(encoding="utf-8"))
            if isinstance(cached, list) and cached:
                return cached
    except (OSError, json.JSONDecodeError):
        pass

    builtin = builtin_places_near(lat, lon, radius_km)
    osm = _fetch_overpass_places(lat, lon, radius_km) if allow_network else []
    merged = _merge_and_dedupe(builtin, osm, limit=48)

    if merged and (osm or not allow_network):
        try:
            cpath.write_text(json.dumps(merged), encoding="utf-8")
        except OSError:
            pass
    return merged


async def api_places_http(request: web.Request) -> web.Response:
    if request.match_info.get("id") != "rtl-sdr-airspace":
        return web.json_response({"error": "not found"}, status=404)
    try:
        lat = float(request.rel_url.query.get("lat", "-33.874"))
        lon = float(request.rel_url.query.get("lon", "151.206"))
        radius_km = float(request.rel_url.query.get("radiusKm", "80"))
    except ValueError:
        return web.json_response({"error": "invalid lat/lon/radiusKm"}, status=400)
    places = await asyncio.to_thread(fetch_places_around, lat, lon, radius_km=radius_km)
    return web.json_response(
        {"ok": True, "receiver": {"lat": lat, "lon": lon}, "places": places},
        headers={"Cache-Control": "public, max-age=3600"},
    )
