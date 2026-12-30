"""Esri / Terrarium / optional Google earth tiles for rtl-sdr-airspace.

Provides a strict, SSRF-safe tile proxy with disk + in-memory LRU caching.
Upstream failures return 502/503 so the frontend can fall back to procedural ground.
"""
from __future__ import annotations

import asyncio
import math
import os
import struct
import threading
import urllib.error
import urllib.parse
import urllib.request
import zlib
from collections import OrderedDict
from pathlib import Path
from typing import Literal

from aiohttp import web

TileKind = Literal["imagery", "elevation", "lights"]
TerrainLayer = Literal["satellite", "elevation"]

ESRI_IMAGERY = "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"
TERRARIUM = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png"
VIIRS_LIGHTS = (
    "https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/VIIRS_Night_Lights/"
    "default/2016-01-01/GoogleMapsCompatible_Level8/{z}/{y}/{x}.png"
)
TILE_TIMEOUT_S = 12.0
TERRAIN_Z_MIN = 4
TERRAIN_Z_MAX = 14
LIGHTS_Z_MIN = 0
LIGHTS_Z_MAX = 8
MEM_LRU_MAX = 96
UPSTREAM_CONCURRENCY = 6

_WEATHER_MOD = None
_MEM_LRU: OrderedDict[str, bytes] = OrderedDict()
_MEM_LRU_LOCK = threading.Lock()
_FETCH_SEM = threading.Semaphore(UPSTREAM_CONCURRENCY)


def _load_weather_module():
    """Memoized load of the plugin weather module (avoid re-exec on every tile/cache path)."""
    global _WEATHER_MOD
    if _WEATHER_MOD is not None:
        return _WEATHER_MOD
    import importlib.util
    import sys
    from pathlib import Path

    root = Path(__file__).resolve().parents[1]
    path = root / "plugins" / "src" / "rtl-sdr-airspace" / "datasource" / "weather.py"
    spec = importlib.util.spec_from_file_location("rtl_sdr_weather_svc", path)
    if spec is None or spec.loader is None:
        raise ImportError(path)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    _WEATHER_MOD = mod
    return mod


def _cache_root() -> Path:
    return _load_weather_module().earth_cache_root()


def _tile_cache_path(kind: TileKind, z: int, x: int, y: int) -> Path:
    sub = "viirs-2016" if kind == "lights" else kind
    d = _cache_root() / sub / str(z) / str(x)
    d.mkdir(parents=True, exist_ok=True)
    return d / f"{y}.png"


def _mem_key(kind: TileKind, z: int, x: int, y: int) -> str:
    return f"{kind}:{z}:{x}:{y}"


def _mem_get(kind: TileKind, z: int, x: int, y: int) -> bytes | None:
    key = _mem_key(kind, z, x, y)
    with _MEM_LRU_LOCK:
        data = _MEM_LRU.get(key)
        if data is None:
            return None
        _MEM_LRU.move_to_end(key)
        return data


def _mem_put(kind: TileKind, z: int, x: int, y: int, data: bytes) -> None:
    if not data:
        return
    key = _mem_key(kind, z, x, y)
    with _MEM_LRU_LOCK:
        if key in _MEM_LRU:
            _MEM_LRU.move_to_end(key)
            _MEM_LRU[key] = data
        else:
            _MEM_LRU[key] = data
            while len(_MEM_LRU) > MEM_LRU_MAX:
                _MEM_LRU.popitem(last=False)


def clear_mem_lru() -> None:
    """Test helper: drop the in-process tile LRU."""
    with _MEM_LRU_LOCK:
        _MEM_LRU.clear()


def esri_imagery_url(z: int, x: int, y: int) -> str:
    """Esri World Imagery uses `{z}/{y}/{x}` (row before column)."""
    return ESRI_IMAGERY.format(z=z, y=y, x=x)


def terrarium_url(z: int, x: int, y: int) -> str:
    """Mapzen/AWS Terrarium uses `{z}/{x}/{y}.png`."""
    return TERRARIUM.format(z=z, x=x, y=y)


def layer_to_kind(layer: str) -> TileKind | None:
    if layer == "satellite":
        return "imagery"
    if layer == "elevation":
        return "elevation"
    if layer in ("imagery", "lights"):
        return layer  # type: ignore[return-value]
    return None


def validate_tile_coords(
    kind: str,
    z: int,
    x: int,
    y: int,
    *,
    z_min: int = TERRAIN_Z_MIN,
    z_max: int = TERRAIN_Z_MAX,
) -> str | None:
    """Return an error message when coords are invalid; otherwise None."""
    if kind == "lights":
        z_min, z_max = LIGHTS_Z_MIN, LIGHTS_Z_MAX
    if not isinstance(z, int) or not isinstance(x, int) or not isinstance(y, int):
        return "tile coords must be integers"
    if z < z_min or z > z_max:
        return f"z must be {z_min}..{z_max}"
    n = 1 << z
    if x < 0 or x >= n or y < 0 or y >= n:
        return "x/y out of range for zoom"
    return None


def _clamp_tile(z: int, x: int, y: int) -> tuple[int, int, int]:
    """Legacy soft clamp used only by procedural offline tiles."""
    z = max(0, min(18, int(z)))
    n = 1 << z
    x = int(x) % n
    y = max(0, min(n - 1, int(y)))
    return z, x, y


def terrarium_height_m(r: int, g: int, b: int) -> float:
    return (r * 256 + g + b / 256.0) - 32768.0


def procedural_tile_png(kind: TileKind, z: int, x: int, y: int) -> bytes:
    """Tasteful dark coastal procedural tile (PNG) for frontend offline fallback / tests."""
    z, x, y = _clamp_tile(z, x, y)
    size = 256
    rows: list[bytes] = []
    seed = (z * 92821 + x * 68917 + y * 45127) & 0xFFFFFFFF
    for j in range(size):
        row = bytearray()
        for i in range(size):
            u = (i + 0.5) / size
            v = (j + 0.5) / size
            n = math.sin((u + x) * 14.3 + seed * 1e-6) * math.cos((v + y) * 11.7 + seed * 2e-6)
            n += 0.5 * math.sin((u - v) * 31.0 + seed * 3e-6)
            n = (n + 1.5) / 3.0
            coast = math.exp(-((v - 0.72 + 0.08 * math.sin(u * 8.0)) ** 2) / 0.018)
            if kind == "imagery":
                land = 0.22 + 0.18 * n + 0.25 * coast
                sea = 0.06 + 0.04 * n
                t = coast
                r = int((sea * (1 - t) + land * t) * 255 * (0.85 + 0.15 * u))
                g = int((sea * (1 - t) + land * t * 1.15) * 255 * (0.8 + 0.12 * v))
                b = int((sea * (1 - t) * 1.35 + land * t * 0.75) * 255)
            else:
                h = max(0.0, (n * 0.45 + coast * 0.35) * 1200.0)
                enc = int(max(0, min(65535, (h + 32768.0) * 256.0 / 256.0)))
                r = (enc >> 8) & 255
                g = enc & 255
                b = int((h * 10) % 256)
            row.extend((min(255, r), min(255, g), min(255, b), 255))
        rows.append(bytes(row))

    def _chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    raw = b"".join(rows)
    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    compressed = zlib.compress(raw, 9)
    out = b"\x89PNG\r\n\x1a\n"
    out += _chunk(b"IHDR", ihdr)
    out += _chunk(b"IDAT", compressed)
    out += _chunk(b"IEND", b"")
    return out


def _fetch_url(url: str) -> bytes | None:
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "zoto-viz/rtl-sdr-airspace"})
        with urllib.request.urlopen(req, timeout=TILE_TIMEOUT_S) as resp:
            data = resp.read()
        if len(data) < 64:
            return None
        return data
    except (OSError, urllib.error.URLError, ValueError):
        return None


def _google_static_tile(lat: float, lon: float, z: int) -> bytes | None:
    key = os.environ.get("GOOGLE_MAPS_API_KEY", "").strip()
    if not key:
        return None
    size = 640
    params = urllib.parse.urlencode(
        {
            "center": f"{lat:.5f},{lon:.5f}",
            "zoom": str(max(1, min(20, z))),
            "size": f"{size}x{size}",
            "maptype": "satellite",
            "key": key,
        }
    )
    url = f"https://maps.googleapis.com/maps/api/staticmap?{params}"
    return _fetch_url(url)


def fetch_tile_bytes(
    kind: TileKind,
    z: int,
    x: int,
    y: int,
    *,
    lat: float | None = None,
    lon: float | None = None,
    allow_procedural: bool = False,
) -> bytes:
    """Fetch a tile from LRU → disk → upstream. Empty bytes mean upstream miss (unless procedural)."""
    cached = _mem_get(kind, z, x, y)
    if cached is not None:
        return cached

    path = _tile_cache_path(kind, z, x, y)
    if path.is_file():
        try:
            data = path.read_bytes()
            if data:
                _mem_put(kind, z, x, y, data)
                return data
        except OSError:
            pass

    data: bytes | None = None
    acquired = _FETCH_SEM.acquire(timeout=TILE_TIMEOUT_S + 2.0)
    if not acquired:
        if allow_procedural and kind != "lights":
            return procedural_tile_png(kind, z, x, y)
        return b""
    try:
        if kind == "imagery" and lat is not None and lon is not None:
            data = _google_static_tile(lat, lon, z)
        if kind == "lights":
            data = _fetch_url(VIIRS_LIGHTS.format(z=z, x=x, y=y))
            # Unavailable radiance must not light up procedural terrain or poison the cache.
            if not data or not data.startswith(b"\x89PNG\r\n\x1a\n"):
                return b""
        elif data is None:
            if kind == "imagery":
                url = esri_imagery_url(z, x, y)
            else:
                url = terrarium_url(z, x, y)
            data = _fetch_url(url)
    finally:
        _FETCH_SEM.release()

    if data is None:
        if allow_procedural and kind != "lights":
            return procedural_tile_png(kind, z, x, y)
        return b""

    try:
        path.write_bytes(data)
    except OSError:
        pass
    _mem_put(kind, z, x, y, data)
    return data


def sniff_image_content_type(data: bytes) -> str:
    """Detect image MIME type from payload magic bytes (Esri returns JPEG, Terrarium/procedural PNG)."""
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith(b"\x89PNG"):
        return "image/png"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return "image/png"


def _parse_xyz(request: web.Request) -> tuple[int, int, int] | web.Response:
    try:
        z = int(request.match_info.get("z") or "")
        x = int(request.match_info.get("x") or "")
        y = int(request.match_info.get("y") or "")
    except ValueError:
        return web.json_response({"error": "bad tile coords"}, status=400)
    return z, x, y


def _optional_lat_lon(request: web.Request) -> tuple[float | None, float | None]:
    lat = lon = None
    q_lat = request.rel_url.query.get("lat")
    q_lon = request.rel_url.query.get("lon")
    if q_lat and q_lon:
        try:
            lat = float(q_lat)
            lon = float(q_lon)
        except ValueError:
            pass
    return lat, lon


async def api_earth_tile_http(request: web.Request) -> web.Response:
    if request.match_info.get("id") != "rtl-sdr-airspace":
        return web.json_response({"error": "not found"}, status=404)
    kind_raw = str(request.match_info.get("kind") or "")
    if kind_raw not in ("imagery", "elevation", "lights"):
        return web.json_response({"error": "unknown tile layer"}, status=400)
    kind: TileKind = kind_raw  # type: ignore[assignment]
    parsed = _parse_xyz(request)
    if isinstance(parsed, web.Response):
        return parsed
    z, x, y = parsed
    err = validate_tile_coords(kind, z, x, y)
    if err:
        return web.json_response({"error": err}, status=400)
    lat, lon = _optional_lat_lon(request)
    data = await asyncio.to_thread(fetch_tile_bytes, kind, z, x, y, lat=lat, lon=lon, allow_procedural=False)
    if not data:
        if kind == "lights":
            return web.Response(status=204, headers={"Cache-Control": "no-store"})
        return web.json_response({"error": "upstream tile unavailable"}, status=502)
    return web.Response(
        body=data,
        content_type=sniff_image_content_type(data),
        headers={"Cache-Control": "public, max-age=86400"},
    )


async def api_terrain_tile_http(request: web.Request) -> web.Response:
    """Strict satellite/elevation proxy: `/terrain-tile/{layer}/{z}/{x}/{y}`."""
    if request.match_info.get("id") != "rtl-sdr-airspace":
        return web.json_response({"error": "not found"}, status=404)
    layer = str(request.match_info.get("layer") or "")
    if layer not in ("satellite", "elevation"):
        return web.json_response({"error": "layer must be satellite or elevation"}, status=400)
    kind = layer_to_kind(layer)
    if kind is None:
        return web.json_response({"error": "layer must be satellite or elevation"}, status=400)
    parsed = _parse_xyz(request)
    if isinstance(parsed, web.Response):
        return parsed
    z, x, y = parsed
    err = validate_tile_coords(kind, z, x, y)
    if err:
        return web.json_response({"error": err}, status=400)
    lat, lon = _optional_lat_lon(request)
    try:
        data = await asyncio.to_thread(fetch_tile_bytes, kind, z, x, y, lat=lat, lon=lon, allow_procedural=False)
    except Exception:
        return web.json_response({"error": "tile fetch failed"}, status=503)
    if not data:
        return web.json_response({"error": "upstream tile unavailable"}, status=502)
    return web.Response(
        body=data,
        content_type=sniff_image_content_type(data),
        headers={"Cache-Control": "public, max-age=86400"},
    )


async def api_weather_http(request: web.Request) -> web.Response:
    if request.match_info.get("id") != "rtl-sdr-airspace":
        return web.json_response({"error": "not found"}, status=404)
    mod = _load_weather_module()
    try:
        lat = float(request.rel_url.query.get("lat", "-33.874"))
        lon = float(request.rel_url.query.get("lon", "151.206"))
    except ValueError:
        return web.json_response({"error": "lat/lon required"}, status=400)
    w = await asyncio.to_thread(mod.fetch_weather, lat, lon)
    return web.json_response({"weather": mod.serialise_weather(w), "receiver": {"lat": lat, "lon": lon}})


async def api_ground_imagery_http(request: web.Request) -> web.Response:
    """Single-tile convenience: returns one cached imagery tile at best zoom for span."""
    if request.match_info.get("id") != "rtl-sdr-airspace":
        return web.json_response({"error": "not found"}, status=404)
    try:
        lat = float(request.rel_url.query.get("lat", "-33.874"))
        lon = float(request.rel_url.query.get("lon", "151.206"))
        span_m = float(request.rel_url.query.get("spanM", "100000"))
    except ValueError:
        return web.json_response({"error": "bad query"}, status=400)
    mpp = max(1.0, span_m / 256.0)
    cos_lat = max(0.05, math.cos(math.radians(lat)))
    z = max(TERRAIN_Z_MIN, min(TERRAIN_Z_MAX, int(round(math.log2(max(1.0, 156543.03392 * cos_lat / mpp))))))
    n = 1 << z
    lat_r = math.radians(lat)
    x = int((lon + 180.0) / 360.0 * n) % n
    y = int((1.0 - math.log(math.tan(lat_r) + 1.0 / math.cos(lat_r)) / math.pi) / 2.0 * n)
    y = max(0, min(n - 1, y))
    data = await asyncio.to_thread(fetch_tile_bytes, "imagery", z, x, y, lat=lat, lon=lon, allow_procedural=False)
    if not data:
        return web.json_response({"error": "upstream tile unavailable"}, status=502)
    return web.Response(
        body=data,
        content_type=sniff_image_content_type(data),
        headers={"Cache-Control": "public, max-age=3600"},
    )
