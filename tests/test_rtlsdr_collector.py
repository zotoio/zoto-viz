from __future__ import annotations

import importlib.util
import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
CORE = ROOT / "plugins" / "src" / "rtl-sdr-airspace" / "datasource" / "rtlsdr_core.py"


def _load_core():
    import importlib.util

    spec = importlib.util.spec_from_file_location("rtlsdr_core_test", CORE)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture()
def core(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("ZOTO_VIZ_RTLSDR_FORCE_SIM", "1")
    monkeypatch.delenv("ZOTO_VIZ_RTLSDR_FEED", raising=False)
    mod = _load_core()
    mod._FEED_FILE = tmp_path / ".config" / "zoto-viz" / "rtl-sdr-airspace-feed"
    return mod


def test_parse_aircraft_json(core) -> None:
    payload = {
        "now": 123.0,
        "aircraft": [
            {
                "hex": "7c6db2",
                "flight": "QFA547  ",
                "lat": -33.66,
                "lon": 151.125,
                "alt_baro": 8300,
                "gs": 287,
                "track": 170.4,
                "baro_rate": -896,
                "rssi": -21.4,
            }
        ],
    }
    rows = core.parse_aircraft_json(json.dumps(payload))
    assert len(rows) == 1
    assert rows[0]["icao"] == "7c6db2"
    assert rows[0]["callsign"] == "QFA547"
    assert rows[0]["altFt"] == 8300.0
    assert rows[0]["track"] == 170.4
    assert rows[0]["onGround"] is False


def test_parse_aircraft_json_preserves_missing_track_and_ground(core) -> None:
    payload = {
        "now": 123.0,
        "aircraft": [
            {
                "hex": "7cabc1",
                "flight": "TAXI1",
                "lat": -33.95,
                "lon": 151.18,
                "alt_baro": "ground",
                "gs": 0,
                "rssi": -18.0,
                "seen_pos": 1.2,
            },
            {
                "hex": "7cabc2",
                "flight": "AIR1",
                "lat": -33.7,
                "lon": 151.1,
                "alt_baro": 12000,
                "gs": 310,
                "rssi": -20.0,
                "seen_pos": 0.4,
                # track intentionally omitted
            },
        ],
    }
    rows = core.parse_aircraft_json(json.dumps(payload))
    by_icao = {r["icao"]: r for r in rows}
    assert by_icao["7cabc1"]["onGround"] is True
    assert by_icao["7cabc1"]["altFt"] == 0.0
    assert by_icao["7cabc1"]["seenPos"] == 1.2
    assert "track" not in by_icao["7cabc1"]
    assert "track" not in by_icao["7cabc2"]
    assert by_icao["7cabc2"]["onGround"] is False

    serialised = core._serialise_aircraft(rows)
    s_by = {r["icao"]: r for r in serialised}
    assert "track" not in s_by["7cabc1"]
    assert "track" not in s_by["7cabc2"]
    assert s_by["7cabc1"]["onGround"] is True
    assert s_by["7cabc1"]["seenPos"] == 1.2


def test_filter_stale_aircraft_positions(core) -> None:
    last: dict = {}
    first = [
        {"icao": "aa11", "lat": -33.87, "lon": 151.20, "seenPos": 0.5, "altFt": 8000, "gsKt": 300},
    ]
    out1 = core.filter_stale_aircraft_positions(first, last)
    assert len(out1) == 1
    assert "aa11" in last

    # Near-identical lat/lon must not advance (regardless of seenPos age).
    dup = [
        {"icao": "aa11", "lat": -33.87 + 1e-7, "lon": 151.20, "seenPos": 0.5, "altFt": 8000, "gsKt": 300},
    ]
    out2 = core.filter_stale_aircraft_positions(dup, last)
    assert abs(out2[0]["lat"] - (-33.87)) < 1e-9

    # Equal seenPos age on a DISTINCT position is a legitimate fresh fix — must advance.
    # (seenPos is age-since-fix, not a fix identifier.)
    same_age_moved = [
        {"icao": "aa11", "lat": -33.875, "lon": 151.205, "seenPos": 0.5, "altFt": 8050, "gsKt": 302},
    ]
    out_age = core.filter_stale_aircraft_positions(same_age_moved, last)
    assert abs(out_age[0]["lat"] - (-33.875)) < 1e-9
    assert last["aa11"][0] == -33.875

    stale = [
        {"icao": "aa11", "lat": -33.88, "lon": 151.21, "seenPos": 22.0, "altFt": 8000, "gsKt": 300},
    ]
    out3 = core.filter_stale_aircraft_positions(stale, last)
    assert abs(out3[0]["lat"] - (-33.875)) < 1e-9

    moved = [
        {"icao": "aa11", "lat": -33.90, "lon": 151.25, "seenPos": 0.3, "altFt": 8100, "gsKt": 305},
    ]
    out4 = core.filter_stale_aircraft_positions(moved, last)
    assert abs(out4[0]["lat"] - (-33.90)) < 1e-9
    assert last["aa11"][0] == -33.90


def test_parse_rtl_power_csv(core) -> None:
    sample = "date,time,Hz low,Hz low,Hz step,Hz step,samples,dB,dB,dB\n"
    sample += "2025-12-12,08:00:00,87500000,87500000,200000,200000,0,-40.0,-20.0,-38.0\n"
    bins = core.parse_rtl_power_csv(sample, max_bins=8)
    assert len(bins) >= 2
    assert all(0.0 <= b <= 1.0 for b in bins)


def test_feed_mode_file_isolated(core, tmp_path: Path) -> None:
    path = tmp_path / ".config" / "zoto-viz" / "rtl-sdr-airspace-feed"
    core._FEED_FILE = path
    assert core.read_feed_mode() == "adsb"
    core.write_feed_mode("spectrum_fm")
    assert path.read_text(encoding="utf-8").strip() == "spectrum_fm"
    assert core.read_feed_mode() == "spectrum_fm"


@pytest.mark.parametrize(("feed", "band", "sweep"), [
    ("spectrum_airband", "airband", "118M:137M:25k"),
    ("spectrum_fm", "fm", "87.5M:108M:25k"),
    ("spectrum_dab", "dab", "174M:230M:100k"),
    ("spectrum_tv", "tv", "470M:694M:250k"),
    ("spectrum_900", "cell900", "935M:960M:50k"),
])
def test_spectrum_views(core, monkeypatch, feed, band, sweep):
    core.write_feed_mode(feed)
    svc = core.RtlSdrService()
    demo = svc.tick()
    assert demo["feed"] == feed and demo["band"] == band
    assert demo["simulated"] and not demo["live"] and not demo["aircraft"]
    assert len(demo["spectrum"]) == 63 and max(demo["spectrum"]) > 0.5
    svc._sim.step(2)
    assert svc.tick()["spectrum"] != demo["spectrum"]
    svc.stop()

    monkeypatch.setattr(core, "dongle_available", lambda: True)
    monkeypatch.setattr(core, "_tool", lambda name: name)
    low, high, _ = core.SWEEPS[band]

    class Shot:
        returncode = None

        def __init__(self, cmd, **kwargs):
            assert cmd[:-1] == ["rtl_power", "-1", "-i", "1", "-f", sweep]
            self.file = Path(cmd[-1])

        def poll(self):
            return self.returncode

    monkeypatch.setattr(core.subprocess, "Popen", Shot)
    pending = svc.tick()
    assert pending["simulated"] and pending["stats"]["warmup"]
    # Out-of-order hops, missing values and a peak at the very top of the range.
    svc._proc.file.write_text(
        f"d,t,{high * 1e6 - 1000},0,100,1,-20,nan,invalid\n"
        f"d,t,{low * 1e6},0,100,1,-65,-inf,-65\n"
    )
    svc._proc.returncode = 0
    live = svc.tick()
    assert live["live"] and not live["simulated"]
    assert live["spectrum"] == [0.0] * 62 + [1.0]
    assert live["stats"]["peakMHz"] == pytest.approx(high - 0.001, abs=1e-6)
    assert svc.tick()["ts"] == live["ts"]  # same sweep, not another row of history
    svc._proc.file.write_text(f"d,t,{low * 1e6},0,100,1,-65,-65\n")
    svc._proc.returncode = 0
    quiet = svc.tick()
    assert quiet["live"] and quiet["spectrum"] == [0.0] * 63
    assert "peakMHz" not in quiet["stats"]
    svc._proc.returncode = 1
    assert svc.tick()["simulated"]
    svc._proc.returncode = 0
    svc.stop()


def test_simulation_tick_always_returns_payload(core) -> None:
    svc = core.RtlSdrService()
    out = svc.tick("adsb")
    assert out["simulated"] is True
    assert out["mode"] == "adsb"
    assert len(out["aircraft"]) >= 2
    svc.stop()


def test_readsb_cmd_has_no_net_flags(core, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(core.shutil, "which", lambda name: "/usr/bin/readsb" if name == "readsb" else None)
    cmd = core.RtlSdrService()._readsb_cmd(Path("/tmp/out"))
    joined = " ".join(cmd)
    assert "--write-json=/tmp/out" in joined
    assert "--net" not in joined
    assert "--write-json-every" in joined


def test_collector_dynamic_import_without_sys_modules_prime(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """exec_module must see the module in sys.modules before @dataclass runs (Python 3.14+)."""
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("ZOTO_VIZ_RTLSDR_FORCE_SIM", "1")
    for name in list(sys.modules):
        if name in ("rtl_sdr_airspace_core", "zoto_rtlsdr_core") or name.endswith("collector"):
            sys.modules.pop(name, None)
    collector_path = ROOT / "plugins" / "src" / "rtl-sdr-airspace" / "datasource" / "collector.py"
    spec = importlib.util.spec_from_file_location("rtl_sdr_airspace_collector_test", collector_path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    host = type("H", (), {"log": staticmethod(lambda *_a, **_k: None)})()
    mod.start(host)
    out = mod.emit(host)
    assert out and "rtlsdr" in out
    mod.stop(host)


def test_rtlsdr_feed_loads_core(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("ZOTO_VIZ_RTLSDR_FORCE_SIM", "1")
    from service import rtlsdr_feed

    rtlsdr_feed._CORE = None  # noqa: SLF001 — reset dynamic loader
    for name in list(sys.modules):
        if name == "zoto_rtlsdr_core":
            sys.modules.pop(name, None)
    assert rtlsdr_feed.read_feed_mode() == "adsb"


def test_dongle_available_true_when_usb_present_without_rtl_test(core, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("ZOTO_VIZ_RTLSDR_FORCE_SIM", raising=False)
    monkeypatch.setattr(core, "usb_rtlsdr_present", lambda: True)
    monkeypatch.setattr(core.shutil, "which", lambda _name: None)
    assert core.dongle_available() is True


def test_collector_logs_dongle_before_readsb_claim(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("ZOTO_VIZ_RTLSDR_FORCE_SIM", "1")
    for name in list(sys.modules):
        if name.startswith("rtl_collector_dongle_log") or name == "rtl_sdr_airspace_core":
            sys.modules.pop(name, None)
    collector_path = ROOT / "plugins" / "src" / "rtl-sdr-airspace" / "datasource" / "collector.py"
    spec = importlib.util.spec_from_file_location("rtl_collector_dongle_log", collector_path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    loaded = mod._core()
    monkeypatch.setattr(loaded, "usb_rtlsdr_present", lambda: True)
    monkeypatch.setattr(loaded, "dongle_available", lambda: False)
    logs: list[str] = []
    host = type("H", (), {"log": staticmethod(lambda msg: logs.append(str(msg)))})()
    mod._SERVICE = None
    mod.start(host)
    assert any("dongle=True" in line for line in logs)
    mod.stop(host)


def test_build_payload_includes_weather(core) -> None:
    out = core.build_payload(mode="adsb", live=False, simulated=True, aircraft=[])
    assert "weather" in out
    w = out["weather"]
    assert isinstance(w, dict)
    assert "weatherCode" in w
    assert "solarElevationDeg" in w


def test_weather_fallback_offline(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("HOME", str(tmp_path))
    wpath = ROOT / "plugins" / "src" / "rtl-sdr-airspace" / "datasource" / "weather.py"
    spec = importlib.util.spec_from_file_location("rtl_weather_test", wpath)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    def boom(*_a, **_k):
        raise OSError("offline")

    monkeypatch.setattr(mod.urllib.request, "urlopen", boom)
    cache = mod._weather_cache_path(-12.3456, 178.9012)
    cache.unlink(missing_ok=True)
    w = mod.fetch_weather(-12.3456, 178.9012)
    assert w["source"] == "fallback"
    assert "weatherCode" in w


def test_weather_cache_hit_recomputes_solar_elevation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Cached Open-Meteo payload must not freeze daytime solarElevationDeg into the night."""
    monkeypatch.setenv("HOME", str(tmp_path))
    wpath = ROOT / "plugins" / "src" / "rtl-sdr-airspace" / "datasource" / "weather.py"
    spec = importlib.util.spec_from_file_location("rtl_weather_cache_solar", wpath)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    mod._MEM_WEATHER.clear()
    mod._MEM_NEG.clear()
    mod._WEATHER_INFLIGHT.clear()

    lat, lon = -33.874, 151.206
    # Sydney summer: 12:00 AEDT (UTC+11) and 20:37 AEDT (past civil twilight)
    day_ts = datetime(2026, 12, 13, 1, 0, tzinfo=timezone.utc).timestamp()
    night_ts = datetime(2026, 12, 13, 9, 37, tzinfo=timezone.utc).timestamp()
    day_el = mod.solar_elevation_deg(lat, lon, day_ts)
    night_el = mod.solar_elevation_deg(lat, lon, night_ts)
    assert day_el > 0
    assert night_el < 0

    cached = {
        "weatherCode": 0,
        "cloudCover": 10.0,
        "isDay": True,
        "precipMm": 0.0,
        "visibilityM": 20_000.0,
        "windSpeedKmh": 12.0,
        "solarElevationDeg": day_el,
        "description": "Clear",
        "source": "open-meteo",
        "ts": day_ts,
    }
    with mod._WEATHER_LOCK:
        mod._MEM_WEATHER[mod._weather_key(lat, lon)] = (night_ts - 60.0, cached)

    def boom(*_a, **_k):
        raise OSError("offline")

    monkeypatch.setattr(mod.urllib.request, "urlopen", boom)
    out = mod.fetch_weather(lat, lon, now=night_ts)
    assert out["source"] == "open-meteo"
    assert out["solarElevationDeg"] == pytest.approx(night_el, abs=0.05)
    assert out["isDay"] is False
    assert out["solarElevationDeg"] != pytest.approx(day_el, abs=1.0)


def test_weather_stale_cache_falls_back(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("HOME", str(tmp_path))
    wpath = ROOT / "plugins" / "src" / "rtl-sdr-airspace" / "datasource" / "weather.py"
    spec = importlib.util.spec_from_file_location("rtl_weather_stale", wpath)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    mod._MEM_WEATHER.clear()
    mod._MEM_NEG.clear()
    mod._WEATHER_INFLIGHT.clear()

    lat, lon = -33.874, 151.206
    now = 2_000_000_000.0
    stale_at = now - (mod.WEATHER_MAX_STALE_SEC + 120.0)
    with mod._WEATHER_LOCK:
        mod._MEM_WEATHER[mod._weather_key(lat, lon)] = (
            stale_at,
            {
                "weatherCode": 0,
                "cloudCover": 10.0,
                "isDay": True,
                "precipMm": 0.0,
                "visibilityM": 20_000.0,
                "windSpeedKmh": 12.0,
                "solarElevationDeg": 44.0,
                "description": "Clear",
                "source": "open-meteo",
                "ts": stale_at,
            },
        )

    def boom(*_a, **_k):
        raise OSError("offline")

    monkeypatch.setattr(mod.urllib.request, "urlopen", boom)
    # Also poison negative cache so we don't spawn a pointless worker race in assertions
    with mod._WEATHER_LOCK:
        mod._MEM_NEG[mod._weather_key(lat, lon)] = now

    out = mod.fetch_weather(lat, lon, now=now)
    assert out["source"] == "fallback"
    expect_el = mod.solar_elevation_deg(lat, lon, now)
    assert out["solarElevationDeg"] == pytest.approx(expect_el, abs=0.05)


def test_procedural_tile_png(core) -> None:
    from service import rtlsdr_earth

    data = rtlsdr_earth.procedural_tile_png("imagery", 12, 3456, 1580)
    assert data[:8] == b"\x89PNG\r\n\x1a\n"
    assert len(data) > 500


def test_mutual_exclusion_adsb_then_spectrum(core, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(core, "dongle_available", lambda: False)
    svc = core.RtlSdrService()
    svc.set_mode("adsb")
    svc.set_mode("spectrum_fm")
    assert svc._mode == "spectrum_fm"
    assert svc._proc is None
    svc.stop()


def test_sim_aircraft_track_aligns_with_flight_path_tangent(core) -> None:
    import math

    sim = core.SimState()
    sim.step(100.0)
    a0 = sim.aircraft()
    sim.step(0.25)
    a1 = sim.aircraft()
    for r0, r1 in zip(a0, a1):
        dlat = r1["lat"] - r0["lat"]
        dlon = r1["lon"] - r0["lon"]
        v_north = dlat * 111_320.0
        v_east = dlon * 111_320.0 * math.cos(math.radians(core.DEFAULT_RECEIVER_LAT))
        bearing = math.degrees(math.atan2(v_east, v_north)) % 360.0
        diff = abs(((r0["track"] - bearing + 180.0) % 360.0) - 180.0)
        assert diff < 5.0, f"{r0['callsign']} track={r0['track']:.1f} vs tangent={bearing:.1f}"


def test_earth_tile_content_type_sniffs_jpeg_and_png(monkeypatch: pytest.MonkeyPatch) -> None:
    import asyncio
    from service import rtlsdr_earth

    jpeg_bytes = b"\xff\xd8\xff\xe0" + b"\x00" * 128
    png_bytes = b"\x89PNG\r\n\x1a\n" + b"\x00" * 128
    webp_bytes = b"RIFF\x00\x00\x00\x00WEBP" + b"\x00" * 64

    assert rtlsdr_earth.sniff_image_content_type(jpeg_bytes) == "image/jpeg"
    assert rtlsdr_earth.sniff_image_content_type(png_bytes) == "image/png"
    assert rtlsdr_earth.sniff_image_content_type(webp_bytes) == "image/webp"

    class _DummyReq:
        def __init__(self, match_info, query):
            self.match_info = match_info
            self.rel_url = type("U", (), {"query": query})()

    monkeypatch.setattr(rtlsdr_earth, "fetch_tile_bytes", lambda *_a, **_k: jpeg_bytes)
    resp_tile = asyncio.run(
        rtlsdr_earth.api_earth_tile_http(
            _DummyReq({"id": "rtl-sdr-airspace", "kind": "imagery", "z": "10", "x": "942", "y": "614"}, {})
        )
    )
    assert resp_tile.content_type == "image/jpeg"

    resp_ground = asyncio.run(
        rtlsdr_earth.api_ground_imagery_http(
            _DummyReq({"id": "rtl-sdr-airspace"}, {"lat": "-33.874", "lon": "151.206", "spanM": "100000"})
        )
    )
    assert resp_ground.content_type == "image/jpeg"

    monkeypatch.setattr(rtlsdr_earth, "fetch_tile_bytes", lambda *_a, **_k: png_bytes)
    resp_elev = asyncio.run(
        rtlsdr_earth.api_earth_tile_http(
            _DummyReq({"id": "rtl-sdr-airspace", "kind": "elevation", "z": "10", "x": "942", "y": "614"}, {})
        )
    )
    assert resp_elev.content_type == "image/png"


def test_viirs_tiles_are_separate_and_never_cache_an_outage(tmp_path, monkeypatch):
    from service import rtlsdr_earth as earth

    monkeypatch.setattr(earth, "_cache_root", lambda: tmp_path)
    url = earth.VIIRS_LIGHTS.format(z=8, x=235, y=153)
    calls = []
    png = b"\x89PNG\r\n\x1a\n" + b"\x00" * 128
    results = iter([None, b"not a tile", png])
    monkeypatch.setattr(earth, "_fetch_url", lambda u: calls.append(u) or next(results))
    assert earth.fetch_tile_bytes("lights", 8, 235, 153) == b""
    assert earth.fetch_tile_bytes("lights", 8, 235, 153) == b""
    assert earth.fetch_tile_bytes("lights", 8, 235, 153) == png
    assert earth.fetch_tile_bytes("lights", 8, 235, 153) == png
    assert calls == [url] * 3
    assert url.endswith("/8/153/235.png")
    assert not earth._tile_cache_path("elevation", 8, 235, 153).exists()


def test_virtual_location_config_and_geocoding_isolated(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from service import paths, rtlsdr_earth, rtlsdr_location

    monkeypatch.setattr(paths, "config_dir", lambda: tmp_path / "cfg")
    monkeypatch.setattr(rtlsdr_earth, "_cache_root", lambda: tmp_path / "cache")
    rtlsdr_location.invalidate_virtual_adsb_cache()

    # Default is local Sydney
    cfg = rtlsdr_location.read_location_config()
    assert cfg["source"] == "local"
    assert abs(cfg["lat"] - (-33.874)) < 0.01

    # Direct lat, lon geocoding works offline without network
    hits = rtlsdr_location.geocode_place("51.4700, -0.4543", allow_network=False)
    assert len(hits) == 1
    assert abs(hits[0]["lat"] - 51.47) < 0.001
    assert abs(hits[0]["lon"] - (-0.4543)) < 0.001

    # Quick preset matching works offline
    lhr = rtlsdr_location.geocode_place("London Heathrow", allow_network=False)
    assert lhr and "Heathrow" in lhr[0]["name"]

    # Mocked Nominatim query caches cleanly on disk under isolated EARTH_CACHE_DIR
    calls = {"n": 0}

    class _FakeResp:
        def __init__(self, payload: bytes) -> None:
            self._payload = payload

        def __enter__(self):
            return self

        def __exit__(self, *args: object) -> None:
            return None

        def read(self, _n: int = -1) -> bytes:
            return self._payload

    def fake_urlopen(req: object, timeout: float = 5.0) -> _FakeResp:
        calls["n"] += 1
        return _FakeResp(json.dumps([
            {"lat": "-37.8136", "lon": "144.9631", "name": "Melbourne", "display_name": "Melbourne, Victoria, Australia", "address": {"country": "Australia"}}
        ]).encode("utf-8"))

    monkeypatch.setattr(rtlsdr_location.urllib.request, "urlopen", fake_urlopen)
    mel1 = rtlsdr_location.geocode_place("Melbourne Victoria", allow_network=True)
    mel2 = rtlsdr_location.geocode_place("Melbourne Victoria", allow_network=True)
    assert mel1 and mel1[0]["name"] == "Melbourne"
    assert mel2 == mel1
    assert calls["n"] == 1  # served from cache on second call

    # Persist virtual mode and verify reload
    updated = rtlsdr_location.write_location_config({
        "source": "virtual",
        "lat": 51.47,
        "lon": -0.4543,
        "name": "London Heathrow",
        "rangeNm": 50,
    })
    assert updated["source"] == "virtual"
    assert updated["name"] == "London Heathrow"
    assert (tmp_path / "cfg" / "rtl-sdr-airspace-location.json").is_file()

    # Non-finite rangeNm is rejected (NaN would otherwise clamp oddly via min/max)
    import math as _math
    import pytest as _pytest

    with _pytest.raises(ValueError, match="finite"):
        rtlsdr_location.write_location_config({"rangeNm": float("nan")})
    with _pytest.raises(ValueError, match="finite"):
        rtlsdr_location.write_location_config({"rangeNm": float("inf")})
    assert _math.isfinite(rtlsdr_location.read_location_config()["rangeNm"])

    # Atomic write leaves no .tmp sibling and never half-written JSON
    cfg_path = tmp_path / "cfg" / "rtl-sdr-airspace-location.json"
    assert cfg_path.is_file()
    assert not cfg_path.with_suffix(cfg_path.suffix + ".tmp").exists()
    raw = cfg_path.read_text(encoding="utf-8")
    assert json.loads(raw)["name"] == "London Heathrow"


def test_plugin_location_config_maps_presets_without_clobbering_unset(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """plugin.yml location knobs write the same backend file; unset location is a no-op."""
    from service import paths, rtlsdr_earth, rtlsdr_location

    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setattr(paths, "config_dir", lambda: tmp_path / "cfg")
    monkeypatch.setattr(rtlsdr_earth, "_cache_root", lambda: tmp_path / "cache")
    rtlsdr_location.invalidate_virtual_adsb_cache()

    assert rtlsdr_location.location_patch_from_plugin_config(None) is None
    assert rtlsdr_location.location_patch_from_plugin_config({}) is None
    assert rtlsdr_location.apply_plugin_location_config({"feed": "adsb"}) is None

    # Seed a HUD-chosen virtual city, then confirm missing location key leaves it alone.
    rtlsdr_location.write_location_config({
        "source": "virtual",
        "lat": 51.47,
        "lon": -0.4543,
        "name": "London Heathrow",
    })
    assert rtlsdr_location.apply_plugin_location_config({"cameraMode": "follow"}) is None
    assert rtlsdr_location.read_location_config()["name"] == "London Heathrow"

    mel = rtlsdr_location.apply_plugin_location_config({"location": "melbourne"})
    assert mel is not None
    assert mel["source"] == "virtual"
    assert abs(float(mel["lat"]) - (-37.669)) < 0.001
    assert mel["name"] == "Melbourne"

    sf = rtlsdr_location.location_patch_from_plugin_config({"location": "san-francisco"})
    assert sf is not None
    assert abs(float(sf["lat"]) - 37.7749) < 1e-6
    assert abs(float(sf["lon"]) - (-122.4194)) < 1e-6

    saigon = rtlsdr_location.location_patch_from_plugin_config({"location": "saigon"})
    assert saigon is not None
    assert abs(float(saigon["lat"]) - 10.8231) < 1e-6
    assert abs(float(saigon["lon"]) - 106.6297) < 1e-6
    assert "Saigon" in str(saigon["name"])
    assert saigon["iata"] == "SGN"
    assert saigon["airport"] == "Tan Son Nhat International"

    london = rtlsdr_location.location_patch_from_plugin_config({"location": "london"})
    assert london is not None
    assert london["iata"] == "LHR"
    assert abs(float(london["lat"]) - 51.47) < 1e-6

    for preset_id, iata in (
        ("new-york", "JFK"),
        ("tokyo", "HND"),
        ("dubai", "DXB"),
        ("singapore", "SIN"),
    ):
        patch = rtlsdr_location.location_patch_from_plugin_config({"location": preset_id})
        assert patch is not None
        assert patch["iata"] == iata

    custom = rtlsdr_location.apply_plugin_location_config({
        "location": "custom",
        "locationLat": "40.6413",
        "locationLon": "-73.7781",
        "locationName": "New York JFK",
    })
    assert custom is not None
    assert custom["source"] == "virtual"
    assert custom["name"] == "New York JFK"
    assert custom["iata"] == "JFK"
    assert custom["title"].startswith("New York JFK (JFK)")
    assert abs(float(custom["lat"]) - 40.6413) < 1e-4

    # Explicit custom place fields win over nearest-airport enrichment.
    custom_named = rtlsdr_location.apply_plugin_location_config({
        "location": "custom",
        "locationLat": "0",
        "locationLon": "0",
        "locationName": "Null Island",
        "locationAirport": "Research Station",
        "locationCity": "Null Island",
        "locationCountry": "International Waters",
    })
    assert custom_named is not None
    assert custom_named["airport"] == "Research Station"
    assert custom_named["city"] == "Null Island"
    assert "Research Station" in custom_named["title"]

    local = rtlsdr_location.apply_plugin_location_config({"location": "local"})
    assert local is not None
    assert local["source"] == "local"
    assert abs(float(local["lat"]) - (-33.874)) < 0.01
    assert local["iata"] == "SYD"
    assert local["title"] == "Sydney Kingsford Smith (SYD) · Sydney, Australia"

    knobs = rtlsdr_location.plugin_config_from_location(mel)
    assert knobs["location"] == "melbourne"
    assert knobs["locationAirport"] == "Melbourne Tullamarine"

    # Nearby-but-not-exact SF coords must stay custom (do not snap to preset).
    near = rtlsdr_location.plugin_config_from_location({
        "source": "virtual",
        "lat": 37.785,
        "lon": -122.41,
        "name": "Near SF",
    })
    assert near["location"] == "custom"
    assert near["locationName"] == "Near SF"

    import pytest as _pytest

    with _pytest.raises(ValueError, match="invalid location"):
        rtlsdr_location.location_patch_from_plugin_config({"location": "atlantis"})


def test_airspace_location_title_and_nearest_airport(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from service import paths, rtlsdr_airports, rtlsdr_earth, rtlsdr_location

    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setattr(paths, "config_dir", lambda: tmp_path / "cfg")
    monkeypatch.setattr(rtlsdr_earth, "_cache_root", lambda: tmp_path / "cache")

    assert rtlsdr_airports.nearest_major_airport(37.7749, -122.4194)["iata"] == "SFO"
    assert rtlsdr_airports.nearest_major_airport(0.0, 0.0) is None
    assert (
        rtlsdr_airports.format_airspace_location_title(
            airport="San Francisco International",
            iata="SFO",
            city="San Francisco",
            country="United States",
        )
        == "San Francisco International (SFO) · San Francisco, United States"
    )

    saved = rtlsdr_location.write_location_config({
        "source": "virtual",
        "lat": 37.7749,
        "lon": -122.4194,
        "name": "San Francisco",
    })
    assert saved["iata"] == "SFO"
    assert saved["title"] == "San Francisco International (SFO) · San Francisco, United States"
    got = rtlsdr_location.read_location_config()
    assert got["airport"] == "San Francisco International"
    assert got["city"] == "San Francisco"


def test_virtual_adsb_parsing_and_graceful_fallback(core, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from service import paths, rtlsdr_earth, rtlsdr_location

    monkeypatch.setattr(paths, "config_dir", lambda: tmp_path / "cfg")
    monkeypatch.setattr(rtlsdr_earth, "_cache_root", lambda: tmp_path / "cache")
    monkeypatch.delenv("ZOTO_VIZ_RTLSDR_FORCE_SIM", raising=False)
    rtlsdr_location.invalidate_virtual_adsb_cache()

    # 1. Parses adsb.lol response cleanly
    sample_adsb = {
        "ac": [
            {
                "hex": "40093b",
                "flight": "BAW117 ",
                "lat": 51.48,
                "lon": -0.44,
                "alt_baro": 14200,
                "track": 272.0,
                "gs": 345.0,
                "baro_rate": 1100.0,
                "rssi": -8.5,
                "squawk": "1420",
                "t": "A35K",
                "r": "G-XWBA",
            }
        ]
    }
    monkeypatch.setattr(rtlsdr_location, "_http_get_json", lambda url, timeout=4.0: sample_adsb)
    ac_list, provider = rtlsdr_location.fetch_virtual_adsb_sync(51.47, -0.4543, 45.0)
    assert provider == "adsb.lol"
    assert len(ac_list) == 1
    assert ac_list[0]["callsign"] == "BAW117"
    assert ac_list[0]["squawk"] == "1420"
    assert ac_list[0]["aircraftType"] == "A35K"

    # 2. When all web APIs fail, RtlSdrService falls back gracefully to localized virtual sim
    monkeypatch.setattr(rtlsdr_location, "_http_get_json", lambda url, timeout=4.0: None)
    monkeypatch.setattr(rtlsdr_location, "poll_virtual_adsb", lambda *a, **kw: ([], ""))
    rtlsdr_location.write_location_config({"source": "virtual", "lat": 51.47, "lon": -0.4543, "name": "London Heathrow"})
    svc = core.RtlSdrService()
    payload = svc.tick()
    assert payload["source"] == "virtual"
    assert payload["locationName"] == "London Heathrow"
    assert payload["locationIata"] == "LHR"
    assert payload["locationAirport"] == "London Heathrow"
    assert payload["locationTitle"].startswith("London Heathrow (LHR)")
    assert abs(payload["receiver"]["lat"] - 51.47) < 0.01
    assert len(payload["aircraft"]) >= 4
    # Distinct vertical flight levels in fallback sim too
    alts = sorted(a["altFt"] for a in payload["aircraft"])
    assert alts[-1] - alts[0] > 20_000


def test_ground_places_resolver_cache_and_http(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from aiohttp.test_utils import make_mocked_request
    from service import rtlsdr_earth, rtlsdr_places

    monkeypatch.setattr(rtlsdr_earth, "_cache_root", lambda: tmp_path / "places-cache")

    # Offline fallback around Sydney includes Sydney, Sydney Airport, Parramatta, Manly
    syd = rtlsdr_places.fetch_places_around(-33.874, 151.206, radius_km=75.0, allow_network=False)
    names = {p["name"] for p in syd}
    assert "Sydney" in names
    assert any("Airport" in n for n in names)

    # Mocked Overpass query merges + writes disk cache
    monkeypatch.setattr(
        rtlsdr_places,
        "_fetch_overpass_places",
        lambda lat, lon, radius_km: [
            {"name": "Paris", "lat": 48.8566, "lon": 2.3522, "kind": "city", "importance": 10},
            {"name": "Charles de Gaulle (CDG)", "lat": 49.0097, "lon": 2.5479, "kind": "airport", "importance": 10},
            {"name": "Versailles", "lat": 48.8049, "lon": 2.1204, "kind": "town", "importance": 8},
        ],
    )
    paris = rtlsdr_places.fetch_places_around(48.9, 2.4, radius_km=60.0, allow_network=True)
    assert any(p["name"] == "Paris" for p in paris)
    assert any("CDG" in p["name"] for p in paris)
    assert list((tmp_path / "places-cache").glob("places_*.json"))

    import asyncio

    monkeypatch.setattr(rtlsdr_places, "_fetch_overpass_places", lambda *a, **kw: [])
    req = make_mocked_request(
        "GET",
        "/api/plugins/rtl-sdr-airspace/places?lat=-33.874&lon=151.206",
        match_info={"id": "rtl-sdr-airspace"},
    )
    resp = asyncio.run(rtlsdr_places.api_places_http(req))
    assert resp.status == 200
    body = json.loads(resp.text)
    assert body["ok"] is True
    assert len(body["places"]) >= 5