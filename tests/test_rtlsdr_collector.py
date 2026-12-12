from __future__ import annotations

import importlib.util
import json
import os
import sys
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