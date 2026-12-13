"""Unit tests for rtl-sdr-airspace callsign route enrichment (mocked HTTP only)."""

from __future__ import annotations

import threading
import time
from pathlib import Path

import pytest

from service import rtlsdr_routes as routes


@pytest.fixture(autouse=True)
def _isolated_home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    routes.clear_route_cache()
    yield
    routes.clear_route_cache()


QFA547_DOC = {
    "response": {
        "flightroute": {
            "callsign": "QFA547",
            "origin": {
                "iata_code": "BNE",
                "municipality": "Brisbane",
                "name": "Brisbane International Airport",
            },
            "destination": {
                "iata_code": "SYD",
                "municipality": "Sydney",
                "name": "Sydney Kingsford Smith International Airport",
            },
        }
    }
}


def test_normalise_city_name_strips_airport_suffixes() -> None:
    assert routes.normalise_city_name("Sydney") == "Sydney"
    assert routes.normalise_city_name("  Melbourne  ") == "Melbourne"
    assert routes.normalise_city_name(None, airport_name="Brisbane International Airport") == "Brisbane"
    assert routes.normalise_city_name("HONG KONG") == "Hong Kong"
    assert routes.normalise_city_name("Sydney Airport (SYD)", airport_name=None) == "Sydney"
    # Prefer municipality over a long airport name.
    assert (
        routes.normalise_city_name(
            "Sydney",
            airport_name="Sydney Kingsford Smith International Airport",
        )
        == "Sydney"
    )
    # Multi-word cities must survive airport-name fallback (no first-token truncation).
    assert (
        routes.normalise_city_name(None, airport_name="Salt Lake City International Airport")
        == "Salt Lake City"
    )
    assert (
        routes.normalise_city_name(None, airport_name="Rio de Janeiro International Airport")
        == "Rio de Janeiro"
    )


def test_parse_adsbdb_route_extracts_cities_and_iata() -> None:
    hit = routes.parse_adsbdb_route(QFA547_DOC)
    assert hit == ("Brisbane", "Sydney", "BNE", "SYD")


def test_parse_adsbdb_route_unknown_and_empty() -> None:
    assert routes.parse_adsbdb_route({"response": "unknown callsign"}) is None
    assert routes.parse_adsbdb_route({}) is None
    assert routes.parse_adsbdb_route({"response": {"flightroute": {}}}) is None


def test_parse_adsbdb_route_one_sided() -> None:
    doc = {
        "response": {
            "flightroute": {
                "origin": {"municipality": "Dubai", "iata_code": "DXB", "name": "Dubai International"},
                "destination": {},
            }
        }
    }
    hit = routes.parse_adsbdb_route(doc)
    assert hit == ("Dubai", None, "DXB", None)


def test_demo_routes_cover_regional_callsigns() -> None:
    assert routes.demo_route_for_callsign("QFA547") == ("Brisbane", "Sydney", "BNE", "SYD")
    assert routes.demo_route_for_callsign("voa876") is None  # typo — no fabricate
    hit = routes.demo_route_for_callsign("  voz876 ")
    assert hit is not None
    assert hit[0] == "Melbourne" and hit[1] == "Sydney"
    assert routes.demo_route_for_callsign("ANZ104")[0] == "Auckland"
    assert routes.demo_route_for_callsign("SIA636")[0] == "Singapore"


def test_enrich_simulated_applies_demo_routes_without_http() -> None:
    calls: list[str] = []

    def boom(url: str):
        calls.append(url)
        raise AssertionError("demo enrichment must not hit the network")

    rows = routes.enrich_aircraft_routes(
        [{"icao": "7c6db2", "callsign": "QFA547", "lat": -33.0, "lon": 151.0}],
        simulated=True,
        http_get=boom,
    )
    assert calls == []
    assert rows[0]["originCity"] == "Brisbane"
    assert rows[0]["destinationCity"] == "Sydney"
    assert rows[0]["originIata"] == "BNE"
    assert rows[0]["destinationIata"] == "SYD"


def test_enrich_live_never_fabricates_and_uses_cache(monkeypatch: pytest.MonkeyPatch) -> None:
    fetches: list[str] = []

    def fake_get(url: str):
        fetches.append(url)
        return 200, QFA547_DOC

    # First pass: cache miss → schedule background lookup, omit cities.
    rows = routes.enrich_aircraft_routes(
        [{"icao": "7c6db2", "callsign": "QFA547", "lat": -33.0, "lon": 151.0}],
        simulated=False,
        http_get=fake_get,
    )
    assert "originCity" not in rows[0]
    assert "destinationCity" not in rows[0]

    # Wait for the daemon worker.
    deadline = time.monotonic() + 2.0
    while time.monotonic() < deadline and len(fetches) == 0:
        time.sleep(0.02)
    assert fetches, "expected a background lookup"
    assert "QFA547" in fetches[0]

    deadline = time.monotonic() + 2.0
    while time.monotonic() < deadline:
        found, hit = routes._cache_get("QFA547")
        if found and hit is not None:
            break
        time.sleep(0.02)
    found, hit = routes._cache_get("QFA547")
    assert found and hit == ("Brisbane", "Sydney", "BNE", "SYD")

    # Second pass: cached hit attached synchronously, no fabricate for unknown.
    rows2 = routes.enrich_aircraft_routes(
        [
            {"icao": "7c6db2", "callsign": "QFA547", "lat": -33.0, "lon": 151.0},
            {"icao": "abcdef", "callsign": "", "lat": -33.0, "lon": 151.0},
        ],
        simulated=False,
        http_get=fake_get,
    )
    assert rows2[0]["originCity"] == "Brisbane"
    assert rows2[0]["destinationCity"] == "Sydney"
    assert "originCity" not in rows2[1]


def test_negative_cache_for_unknown_callsign() -> None:
    def fake_get(_url: str):
        return 404, {"response": "unknown callsign"}

    routes.enrich_aircraft_routes(
        [{"icao": "x", "callsign": "ZZZ999", "lat": 0, "lon": 0}],
        simulated=False,
        http_get=fake_get,
    )
    deadline = time.monotonic() + 2.0
    while time.monotonic() < deadline:
        found, hit = routes._cache_get("ZZZ999")
        if found:
            assert hit is None
            break
        time.sleep(0.02)
    else:
        pytest.fail("negative cache entry not written")

    fetches = 0

    def count_get(_url: str):
        nonlocal fetches
        fetches += 1
        return 404, {"response": "unknown callsign"}

    # Still within negative TTL — must not schedule another fetch.
    routes.enrich_aircraft_routes(
        [{"icao": "x", "callsign": "ZZZ999", "lat": 0, "lon": 0}],
        simulated=False,
        http_get=count_get,
    )
    time.sleep(0.15)
    assert fetches == 0


def test_rate_limiter_reserves_start_slots_atomically() -> None:
    """Concurrent workers must not share the same outbound start slot."""
    starts: list[float] = []
    lock = threading.Lock()

    def timed_get(_url: str):
        with lock:
            starts.append(time.monotonic())
        time.sleep(0.02)
        return 404, {"response": "unknown callsign"}

    routes.enrich_aircraft_routes(
        [
            {"icao": "a1", "callsign": "GAP001", "lat": 0, "lon": 0},
            {"icao": "a2", "callsign": "GAP002", "lat": 0, "lon": 0},
        ],
        simulated=False,
        http_get=timed_get,
    )
    deadline = time.monotonic() + 3.0
    while time.monotonic() < deadline and len(starts) < 2:
        time.sleep(0.02)
    assert len(starts) == 2
    gap = abs(starts[1] - starts[0])
    assert gap >= routes.ROUTE_MIN_INTERVAL_S * 0.9, f"request start gap {gap:.4f}s too small"
    while routes._INFLIGHT_COUNT > 0 and time.monotonic() < deadline:
        time.sleep(0.02)


def test_concurrency_cap_limits_inflight() -> None:
    gate = threading.Event()
    started = threading.Event()
    active = 0
    max_active = 0
    lock = threading.Lock()

    def slow_get(_url: str):
        nonlocal active, max_active
        with lock:
            active += 1
            max_active = max(max_active, active)
        started.set()
        gate.wait(timeout=2.0)
        with lock:
            active -= 1
        return 404, {"response": "unknown callsign"}

    monkey_rows = [{"icao": f"a{i}", "callsign": f"TST{i:03d}", "lat": 0, "lon": 0} for i in range(6)]
    routes.enrich_aircraft_routes(monkey_rows, simulated=False, http_get=slow_get)
    assert started.wait(timeout=1.0)
    time.sleep(0.05)
    with lock:
        assert max_active <= routes.ROUTE_MAX_INFLIGHT
        assert routes._INFLIGHT_COUNT <= routes.ROUTE_MAX_INFLIGHT
    gate.set()
    deadline = time.monotonic() + 2.0
    while time.monotonic() < deadline and routes._INFLIGHT_COUNT > 0:
        time.sleep(0.02)


def test_build_payload_serialises_demo_route_fields(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import importlib.util
    import sys

    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("ZOTO_VIZ_RTLSDR_FORCE_SIM", "1")
    core_path = Path(__file__).resolve().parents[1] / "plugins" / "src" / "rtl-sdr-airspace" / "datasource" / "rtlsdr_core.py"
    spec = importlib.util.spec_from_file_location("rtlsdr_core_routes_test", core_path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)

    payload = mod.build_payload(
        mode="adsb",
        live=False,
        simulated=True,
        aircraft=[{"icao": "7c6db2", "callsign": "QFA547", "lat": -33.66, "lon": 151.12, "altFt": 10000, "gsKt": 400, "vertRateFpm": 0, "rssi": 0.8}],
    )
    ac = payload["aircraft"][0]
    assert ac["originCity"] == "Brisbane"
    assert ac["destinationCity"] == "Sydney"
    assert ac["originIata"] == "BNE"
    assert ac["destinationIata"] == "SYD"

    # Live without cache: omit cities (do not fabricate).
    routes.clear_route_cache()
    live = mod.build_payload(
        mode="adsb",
        live=True,
        simulated=False,
        aircraft=[{"icao": "deadbeef", "callsign": "UNKN01", "lat": 1.0, "lon": 2.0, "altFt": 1000, "gsKt": 200, "vertRateFpm": 0, "rssi": 0.5}],
    )
    assert "originCity" not in live["aircraft"][0]
    assert "destinationCity" not in live["aircraft"][0]
