"""Bundled major-airport table for offline title enrichment (no Overpass / network).

Keep in sync with plugins/sdk/rtl-sdr-airspace-airports.ts.
"""

from __future__ import annotations

import math
from typing import Any

EARTH_KM = 6371.0
NEAREST_MAX_KM = 120.0

MAJOR_AIRPORTS: list[dict[str, Any]] = [
    {"iata": "SYD", "airport": "Sydney Kingsford Smith", "city": "Sydney", "country": "Australia", "lat": -33.9461, "lon": 151.1772},
    {"iata": "MEL", "airport": "Melbourne Tullamarine", "city": "Melbourne", "country": "Australia", "lat": -37.669, "lon": 144.841},
    {"iata": "BNE", "airport": "Brisbane", "city": "Brisbane", "country": "Australia", "lat": -27.3842, "lon": 153.1175},
    {"iata": "PER", "airport": "Perth", "city": "Perth", "country": "Australia", "lat": -31.9403, "lon": 115.9669},
    {"iata": "AKL", "airport": "Auckland", "city": "Auckland", "country": "New Zealand", "lat": -37.0082, "lon": 174.785},
    {"iata": "SFO", "airport": "San Francisco International", "city": "San Francisco", "country": "United States", "lat": 37.6213, "lon": -122.379},
    {"iata": "LAX", "airport": "Los Angeles International", "city": "Los Angeles", "country": "United States", "lat": 33.9416, "lon": -118.4085},
    {"iata": "JFK", "airport": "New York JFK", "city": "New York", "country": "United States", "lat": 40.6413, "lon": -73.7781},
    {"iata": "EWR", "airport": "Newark Liberty", "city": "Newark", "country": "United States", "lat": 40.6895, "lon": -74.1745},
    {"iata": "ORD", "airport": "Chicago O'Hare", "city": "Chicago", "country": "United States", "lat": 41.9742, "lon": -87.9073},
    {"iata": "SEA", "airport": "Seattle-Tacoma", "city": "Seattle", "country": "United States", "lat": 47.4502, "lon": -122.3088},
    {"iata": "LHR", "airport": "London Heathrow", "city": "London", "country": "United Kingdom", "lat": 51.47, "lon": -0.4543},
    {"iata": "LGW", "airport": "London Gatwick", "city": "London", "country": "United Kingdom", "lat": 51.1537, "lon": -0.1821},
    {"iata": "CDG", "airport": "Paris Charles de Gaulle", "city": "Paris", "country": "France", "lat": 49.0097, "lon": 2.5479},
    {"iata": "FRA", "airport": "Frankfurt", "city": "Frankfurt", "country": "Germany", "lat": 50.0379, "lon": 8.5622},
    {"iata": "AMS", "airport": "Amsterdam Schiphol", "city": "Amsterdam", "country": "Netherlands", "lat": 52.3105, "lon": 4.7683},
    {"iata": "MAD", "airport": "Madrid Barajas", "city": "Madrid", "country": "Spain", "lat": 40.4983, "lon": -3.5676},
    {"iata": "FCO", "airport": "Rome Fiumicino", "city": "Rome", "country": "Italy", "lat": 41.8003, "lon": 12.2389},
    {"iata": "IST", "airport": "Istanbul", "city": "Istanbul", "country": "Turkey", "lat": 41.2753, "lon": 28.7519},
    {"iata": "DXB", "airport": "Dubai International", "city": "Dubai", "country": "United Arab Emirates", "lat": 25.2532, "lon": 55.3657},
    {"iata": "DOH", "airport": "Hamad International", "city": "Doha", "country": "Qatar", "lat": 25.2731, "lon": 51.6081},
    {"iata": "SIN", "airport": "Singapore Changi", "city": "Singapore", "country": "Singapore", "lat": 1.3644, "lon": 103.9915},
    {"iata": "HKG", "airport": "Hong Kong International", "city": "Hong Kong", "country": "China", "lat": 22.308, "lon": 113.9185},
    {"iata": "HND", "airport": "Tokyo Haneda", "city": "Tokyo", "country": "Japan", "lat": 35.5494, "lon": 139.7798},
    {"iata": "NRT", "airport": "Tokyo Narita", "city": "Tokyo", "country": "Japan", "lat": 35.772, "lon": 140.3929},
    {"iata": "ICN", "airport": "Seoul Incheon", "city": "Seoul", "country": "South Korea", "lat": 37.4602, "lon": 126.4407},
    {"iata": "PEK", "airport": "Beijing Capital", "city": "Beijing", "country": "China", "lat": 40.0799, "lon": 116.6031},
    {"iata": "PVG", "airport": "Shanghai Pudong", "city": "Shanghai", "country": "China", "lat": 31.1443, "lon": 121.8083},
    {"iata": "BKK", "airport": "Bangkok Suvarnabhumi", "city": "Bangkok", "country": "Thailand", "lat": 13.69, "lon": 100.7501},
    {"iata": "SGN", "airport": "Tan Son Nhat International", "city": "Ho Chi Minh City", "country": "Vietnam", "lat": 10.8188, "lon": 106.6519},
    {"iata": "HAN", "airport": "Noi Bai International", "city": "Hanoi", "country": "Vietnam", "lat": 21.2212, "lon": 105.8072},
    {"iata": "KUL", "airport": "Kuala Lumpur International", "city": "Kuala Lumpur", "country": "Malaysia", "lat": 2.7456, "lon": 101.7072},
    {"iata": "CGK", "airport": "Jakarta Soekarno-Hatta", "city": "Jakarta", "country": "Indonesia", "lat": -6.1256, "lon": 106.6558},
    {"iata": "DEL", "airport": "Indira Gandhi International", "city": "Delhi", "country": "India", "lat": 28.5562, "lon": 77.1},
    {"iata": "BOM", "airport": "Chhatrapati Shivaji Maharaj", "city": "Mumbai", "country": "India", "lat": 19.0896, "lon": 72.8656},
    {"iata": "JNB", "airport": "O. R. Tambo", "city": "Johannesburg", "country": "South Africa", "lat": -26.1392, "lon": 28.246},
    {"iata": "CAI", "airport": "Cairo International", "city": "Cairo", "country": "Egypt", "lat": 30.1219, "lon": 31.4056},
    {"iata": "GRU", "airport": "São Paulo Guarulhos", "city": "São Paulo", "country": "Brazil", "lat": -23.4356, "lon": -46.4731},
    {"iata": "EZE", "airport": "Buenos Aires Ezeiza", "city": "Buenos Aires", "country": "Argentina", "lat": -34.8222, "lon": -58.5358},
    {"iata": "YYZ", "airport": "Toronto Pearson", "city": "Toronto", "country": "Canada", "lat": 43.6777, "lon": -79.6248},
    {"iata": "YVR", "airport": "Vancouver International", "city": "Vancouver", "country": "Canada", "lat": 49.1967, "lon": -123.1815},
    {"iata": "MEX", "airport": "Mexico City International", "city": "Mexico City", "country": "Mexico", "lat": 19.4361, "lon": -99.0719},
]


def _haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r1 = math.radians(lat1)
    r2 = math.radians(lat2)
    d_lat = math.radians(lat2 - lat1)
    d_lon = math.radians(lon2 - lon1)
    a = math.sin(d_lat / 2) ** 2 + math.cos(r1) * math.cos(r2) * math.sin(d_lon / 2) ** 2
    return 2 * EARTH_KM * math.asin(min(1.0, math.sqrt(a)))


def nearest_major_airport(
    lat: float, lon: float, max_km: float = NEAREST_MAX_KM
) -> dict[str, Any] | None:
    best: dict[str, Any] | None = None
    best_km = float("inf")
    for ap in MAJOR_AIRPORTS:
        d = _haversine_km(lat, lon, float(ap["lat"]), float(ap["lon"]))
        if d < best_km:
            best_km = d
            best = ap
    if best is None or best_km > max_km:
        return None
    return best


def format_airspace_location_title(
    *,
    airport: str = "",
    iata: str = "",
    city: str = "",
    country: str = "",
    name: str = "",
) -> str:
    airport = (airport or "").strip()
    iata = (iata or "").strip().upper()
    city = (city or "").strip()
    country = (country or "").strip()
    name = (name or "").strip()
    left = f"{airport} ({iata})" if airport and iata else (airport or iata or "")
    right = f"{city}, {country}" if city and country else (city or country or "")
    if left and right:
        return f"{left} · {right}"
    if left:
        return left
    if right:
        return right
    return name or "Airspace"


def enrich_location_place_meta(
    lat: float,
    lon: float,
    *,
    airport: str = "",
    iata: str = "",
    city: str = "",
    country: str = "",
    name: str = "",
) -> dict[str, str]:
    airport = (airport or "").strip()
    iata = (iata or "").strip().upper()
    city = (city or "").strip()
    country = (country or "").strip()
    name = (name or "").strip()
    if not airport or not iata or not city or not country:
        near = nearest_major_airport(lat, lon)
        if near:
            if not airport:
                airport = str(near["airport"])
            if not iata:
                iata = str(near["iata"])
            if not city:
                city = str(near["city"])
            if not country:
                country = str(near["country"])
    if not name:
        if city and country:
            name = f"{city}, {country}"
        else:
            name = city or country or airport or f"{lat:.4f}, {lon:.4f}"
    return {
        "airport": airport[:80],
        "iata": iata[:8],
        "city": city[:60],
        "country": country[:60],
        "name": name[:80],
    }
