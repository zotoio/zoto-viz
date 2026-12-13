"""Callsign → origin/destination city enrichment for rtl-sdr-airspace.

Live ADS-B aircraft with a valid callsign are enriched via the free, no-key
adsbdb.com API. Lookups are in-memory cached (positive + negative TTL), rate
limited, and concurrency-capped so the 1 Hz ADS-B loop never blocks on HTTP.

Demo / simulated aircraft get curated regional routes — never fabricate routes
for live callsigns when the lookup is pending, missing, or failed.
"""

from __future__ import annotations

import json
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable

ADSBD_B_CALLSIGN_URL = "https://api.adsbdb.com/v0/callsign/{callsign}"
USER_AGENT = "zoto-viz/rtl-sdr-airspace (route-enrichment)"
HTTP_TIMEOUT_S = 4.0

# Positive hits are sticky; misses / errors get a shorter negative TTL so we retry.
ROUTE_CACHE_TTL_S = 6 * 3600
ROUTE_NEGATIVE_TTL_S = 15 * 60
ROUTE_MAX_INFLIGHT = 2
ROUTE_MIN_INTERVAL_S = 0.35

_AirportCity = tuple[str | None, str | None]  # (city, iata)
_RouteHit = tuple[str | None, str | None, str | None, str | None]  # originCity, destCity, originIata, destIata

_LOCK = threading.Lock()
_CACHE: dict[str, tuple[float, _RouteHit | None]] = {}  # callsign → (expires_mono, hit|None)
_INFLIGHT: set[str] = set()
_INFLIGHT_COUNT = 0
_LAST_FETCH_AT = 0.0

# Strip common airport / international suffixes so labels show "Sydney" not
# "Sydney Kingsford Smith International Airport".
_AIRPORT_SUFFIX_RE = re.compile(
    r"""
    \s*
    (?:
      international(?:\s+airport)? |
      intl(?:\s+airport)? |
      airport |
      aerodrome |
      airfield |
      a\.?f\.?b\.?
    )
    \s*$
    """,
    re.IGNORECASE | re.VERBOSE,
)

# Demo callsigns used by SimState / idle fixtures → (originCity, destinationCity, originIata, destIata)
DEMO_ROUTES: dict[str, _RouteHit] = {
    # Australia / NZ
    "RXA123": ("Sydney", "Dubbo", "SYD", "DBO"),
    "VOZ876": ("Melbourne", "Sydney", "MEL", "SYD"),
    "ANZ104": ("Auckland", "Sydney", "AKL", "SYD"),
    "JST414": ("Brisbane", "Sydney", "BNE", "SYD"),
    "QFA547": ("Brisbane", "Sydney", "BNE", "SYD"),
    "QFA11": ("Sydney", "Los Angeles", "SYD", "LAX"),
    # Europe
    "BAW117": ("London", "New York", "LHR", "JFK"),
    "VIR45": ("London", "Los Angeles", "LHR", "LAX"),
    "AFR1680": ("Paris", "London", "CDG", "LHR"),
    "UAE007": ("Dubai", "London", "DXB", "LHR"),
    "QTR003": ("Doha", "London", "DOH", "LHR"),
    # North America
    "UAL901": ("San Francisco", "New York", "SFO", "JFK"),
    "DAL412": ("Atlanta", "New York", "ATL", "JFK"),
    "AAL108": ("Los Angeles", "New York", "LAX", "JFK"),
    "SWA882": ("Chicago", "Las Vegas", "MDW", "LAS"),
    # Asia-Pacific / Middle East
    "ANA215": ("Tokyo", "Singapore", "HND", "SIN"),
    "JAL043": ("Tokyo", "Sydney", "NRT", "SYD"),
    "SIA636": ("Singapore", "Sydney", "SIN", "SYD"),
    "CPA504": ("Hong Kong", "Tokyo", "HKG", "NRT"),
    "UAE318": ("Dubai", "Singapore", "DXB", "SIN"),
}


def normalise_city_name(raw: str | None, *, airport_name: str | None = None) -> str | None:
    """Prefer municipality; fall back to a cleaned airport name. Never invent cities."""
    for candidate in (raw, airport_name):
        if not isinstance(candidate, str):
            continue
        text = candidate.strip()
        if not text:
            continue
        # Drop trailing parenthetical IATA codes: "Sydney Airport (SYD)" → "Sydney Airport"
        text = re.sub(r"\s*\([^)]*\)\s*$", "", text).strip()
        text = _AIRPORT_SUFFIX_RE.sub("", text).strip(" ,.-")
        # Collapse ALL-CAPS municipality strings to title case (keep short tokens like "LA")
        if text.isupper() and len(text) > 3:
            text = text.title()
        # Prefer the leading city token when the cleaned name still looks like
        # "Sydney Kingsford Smith" (multi-word airport without municipality).
        if candidate is airport_name and raw:
            # Already tried municipality; this is fallback only.
            pass
        if text:
            # If still multi-token airport prose after stripping suffixes, take first token
            # only when it looks like "CityName Something Something" (>2 tokens) and the
            # municipality was empty — keep 1–2 token names intact ("Hong Kong", "New York").
            parts = text.split()
            if candidate is airport_name and not (raw and str(raw).strip()) and len(parts) > 2:
                # e.g. "Sydney Kingsford Smith" → "Sydney"
                text = parts[0]
            return text
    return None


def _extract_airport(node: Any) -> _AirportCity:
    if not isinstance(node, dict):
        return None, None
    muni = node.get("municipality")
    name = node.get("name")
    city = normalise_city_name(
        str(muni).strip() if muni is not None else None,
        airport_name=str(name).strip() if name is not None else None,
    )
    iata_raw = node.get("iata_code")
    iata = str(iata_raw).strip().upper() if iata_raw else None
    if iata == "":
        iata = None
    return city, iata


def parse_adsbdb_route(doc: Any) -> _RouteHit | None:
    """Parse adsbdb callsign JSON into (originCity, destCity, originIata, destIata).

    Returns None when the payload has no usable flightroute (unknown callsign /
    error envelope). A hit with only one side populated is still a valid hit.
    """
    if not isinstance(doc, dict):
        return None
    response = doc.get("response")
    if isinstance(response, str):
        # {"response": "unknown callsign"}
        return None
    if not isinstance(response, dict):
        return None
    route = response.get("flightroute")
    if not isinstance(route, dict):
        return None
    o_city, o_iata = _extract_airport(route.get("origin"))
    d_city, d_iata = _extract_airport(route.get("destination"))
    if not o_city and not d_city:
        return None
    return o_city, d_city, o_iata, d_iata


def _norm_callsign(callsign: str) -> str:
    return callsign.strip().upper().replace(" ", "")


def demo_route_for_callsign(callsign: str) -> _RouteHit | None:
    key = _norm_callsign(callsign)
    return DEMO_ROUTES.get(key)


def _cache_get(key: str) -> tuple[bool, _RouteHit | None]:
    """Return (found, hit). found=True means a cache entry exists (hit may be None = negative)."""
    now = time.monotonic()
    with _LOCK:
        entry = _CACHE.get(key)
        if entry is None:
            return False, None
        expires, hit = entry
        if now >= expires:
            del _CACHE[key]
            return False, None
        return True, hit


def _cache_put(key: str, hit: _RouteHit | None) -> None:
    ttl = ROUTE_CACHE_TTL_S if hit is not None else ROUTE_NEGATIVE_TTL_S
    with _LOCK:
        _CACHE[key] = (time.monotonic() + ttl, hit)


def clear_route_cache() -> None:
    """Test helper — wipe in-memory cache / inflight state."""
    global _INFLIGHT_COUNT, _LAST_FETCH_AT
    with _LOCK:
        _CACHE.clear()
        _INFLIGHT.clear()
        _INFLIGHT_COUNT = 0
        _LAST_FETCH_AT = 0.0


def _http_get_json(url: str, *, timeout: float = HTTP_TIMEOUT_S) -> tuple[int, Any]:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            status = int(getattr(resp, "status", 200) or 200)
            raw = resp.read()
    except urllib.error.HTTPError as exc:
        status = int(exc.code)
        try:
            raw = exc.read()
        except Exception:
            return status, None
    except (OSError, urllib.error.URLError, TimeoutError, ValueError):
        return 0, None
    try:
        return status, json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError, ValueError):
        return status, None


def fetch_route_for_callsign(
    callsign: str,
    *,
    http_get: Callable[[str], tuple[int, Any]] | None = None,
) -> _RouteHit | None:
    """Synchronous lookup (used by worker threads / tests). Never raises."""
    key = _norm_callsign(callsign)
    if not key or len(key) < 2:
        return None
    getter = http_get or (lambda url: _http_get_json(url))
    url = ADSBD_B_CALLSIGN_URL.format(callsign=urllib.parse.quote(key, safe=""))
    status, doc = getter(url)
    if status == 404:
        return None
    if status != 200 or doc is None:
        return None
    return parse_adsbdb_route(doc)


def _worker(callsign: str, http_get: Callable[[str], tuple[int, Any]] | None) -> None:
    global _INFLIGHT_COUNT, _LAST_FETCH_AT
    key = _norm_callsign(callsign)
    try:
        with _LOCK:
            # Polite spacing between outbound requests.
            gap = ROUTE_MIN_INTERVAL_S - (time.monotonic() - _LAST_FETCH_AT)
        if gap > 0:
            time.sleep(gap)
        hit = fetch_route_for_callsign(callsign, http_get=http_get)
        _cache_put(key, hit)
        with _LOCK:
            _LAST_FETCH_AT = time.monotonic()
    finally:
        with _LOCK:
            _INFLIGHT.discard(key)
            _INFLIGHT_COUNT = max(0, _INFLIGHT_COUNT - 1)


def _schedule_lookup(callsign: str, http_get: Callable[[str], tuple[int, Any]] | None = None) -> None:
    global _INFLIGHT_COUNT
    key = _norm_callsign(callsign)
    if not key:
        return
    with _LOCK:
        if key in _INFLIGHT or _INFLIGHT_COUNT >= ROUTE_MAX_INFLIGHT:
            return
        if key in _CACHE:
            expires, _ = _CACHE[key]
            if time.monotonic() < expires:
                return
        _INFLIGHT.add(key)
        _INFLIGHT_COUNT += 1
    t = threading.Thread(target=_worker, args=(callsign, http_get), daemon=True, name=f"adsb-route-{key}")
    t.start()


def apply_route_fields(aircraft: dict[str, Any], hit: _RouteHit | None) -> None:
    """Mutate an aircraft dict with optional origin/destination city fields."""
    if not hit:
        return
    o_city, d_city, o_iata, d_iata = hit
    if o_city:
        aircraft["originCity"] = o_city
    if d_city:
        aircraft["destinationCity"] = d_city
    if o_iata:
        aircraft["originIata"] = o_iata
    if d_iata:
        aircraft["destinationIata"] = d_iata


def enrich_aircraft_routes(
    rows: list[dict[str, Any]],
    *,
    simulated: bool,
    http_get: Callable[[str], tuple[int, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Attach route cities onto aircraft rows without blocking.

    - simulated: use curated DEMO_ROUTES (always complete for known demo callsigns).
    - live: only attach cached hits; schedule background lookups for misses.
      Never invent routes for live traffic.
    """
    out: list[dict[str, Any]] = []
    for row in rows:
        item = dict(row)
        callsign = str(item.get("callsign") or "").strip()
        if not callsign:
            out.append(item)
            continue
        if simulated:
            apply_route_fields(item, demo_route_for_callsign(callsign))
            out.append(item)
            continue
        key = _norm_callsign(callsign)
        found, hit = _cache_get(key)
        if found:
            apply_route_fields(item, hit)
        else:
            _schedule_lookup(callsign, http_get=http_get)
        out.append(item)
    return out
