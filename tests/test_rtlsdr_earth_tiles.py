"""Strict terrain/earth tile proxy: validation, URL order, cache, offline errors."""
from __future__ import annotations

import asyncio
from pathlib import Path

import pytest

from service import rtlsdr_earth as earth


class _DummyReq:
    def __init__(self, match_info, query=None):
        self.match_info = match_info
        self.rel_url = type("U", (), {"query": query or {}})()


@pytest.fixture(autouse=True)
def _isolate_tile_cache(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(earth, "_cache_root", lambda: tmp_path / "earth-cache")
    earth.clear_mem_lru()
    yield
    earth.clear_mem_lru()


def test_esri_and_terrarium_url_axis_order() -> None:
    # Esri World Imagery: z/y/x (row before column)
    assert earth.esri_imagery_url(12, 3456, 1580).endswith("/12/1580/3456")
    # Terrarium: z/x/y.png
    assert earth.terrarium_url(12, 3456, 1580).endswith("/terrarium/12/3456/1580.png")


def test_validate_tile_coords_rejects_bad_layer_zoom_and_xy() -> None:
    assert earth.validate_tile_coords("elevation", 3, 0, 0) is not None  # z too low
    assert earth.validate_tile_coords("elevation", 15, 0, 0) is not None  # z too high
    assert earth.validate_tile_coords("elevation", 10, -1, 0) is not None
    assert earth.validate_tile_coords("elevation", 10, 0, 1024) is not None  # y >= 2**10
    assert earth.validate_tile_coords("elevation", 10, 512, 512) is None
    assert earth.validate_tile_coords("lights", 9, 0, 0) is not None
    assert earth.validate_tile_coords("lights", 8, 0, 0) is None


def test_terrain_tile_http_rejects_bad_layer_and_coords() -> None:
    bad_layer = asyncio.run(
        earth.api_terrain_tile_http(
            _DummyReq({"id": "rtl-sdr-airspace", "layer": "osm", "z": "10", "x": "1", "y": "1"})
        )
    )
    assert bad_layer.status == 400

    bad_z = asyncio.run(
        earth.api_terrain_tile_http(
            _DummyReq({"id": "rtl-sdr-airspace", "layer": "satellite", "z": "2", "x": "0", "y": "0"})
        )
    )
    assert bad_z.status == 400

    bad_xy = asyncio.run(
        earth.api_terrain_tile_http(
            _DummyReq({"id": "rtl-sdr-airspace", "layer": "elevation", "z": "8", "x": "9999", "y": "0"})
        )
    )
    assert bad_xy.status == 400

    other_plugin = asyncio.run(
        earth.api_terrain_tile_http(
            _DummyReq({"id": "aquarium", "layer": "satellite", "z": "10", "x": "1", "y": "1"})
        )
    )
    assert other_plugin.status == 404


def test_terrain_tile_returns_502_when_upstream_fails(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(earth, "_fetch_url", lambda _url: None)
    monkeypatch.setattr(earth, "_google_static_tile", lambda *_a, **_k: None)
    resp = asyncio.run(
        earth.api_terrain_tile_http(
            _DummyReq({"id": "rtl-sdr-airspace", "layer": "satellite", "z": "10", "x": "942", "y": "614"})
        )
    )
    assert resp.status == 502


def test_disk_and_memory_lru_cache_hit(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    png = b"\x89PNG\r\n\x1a\n" + b"\x00" * 128
    calls: list[str] = []

    def fake_fetch(url: str) -> bytes | None:
        calls.append(url)
        return png

    monkeypatch.setattr(earth, "_fetch_url", fake_fetch)
    monkeypatch.setattr(earth, "_google_static_tile", lambda *_a, **_k: None)

    first = earth.fetch_tile_bytes("elevation", 10, 942, 614)
    assert first == png
    assert len(calls) == 1
    disk = earth._tile_cache_path("elevation", 10, 942, 614)
    assert disk.is_file()

    # Memory LRU hit — no second upstream call
    second = earth.fetch_tile_bytes("elevation", 10, 942, 614)
    assert second == png
    assert len(calls) == 1

    # Drop mem LRU; disk cache still serves without upstream
    earth.clear_mem_lru()
    third = earth.fetch_tile_bytes("elevation", 10, 942, 614)
    assert third == png
    assert len(calls) == 1
    assert disk.read_bytes() == png


def test_earth_tile_imagery_also_validates_and_returns_502(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(earth, "_fetch_url", lambda _url: None)
    monkeypatch.setattr(earth, "_google_static_tile", lambda *_a, **_k: None)
    bad = asyncio.run(
        earth.api_earth_tile_http(
            _DummyReq({"id": "rtl-sdr-airspace", "kind": "imagery", "z": "20", "x": "0", "y": "0"}, {})
        )
    )
    assert bad.status == 400
    miss = asyncio.run(
        earth.api_earth_tile_http(
            _DummyReq({"id": "rtl-sdr-airspace", "kind": "imagery", "z": "10", "x": "942", "y": "614"}, {})
        )
    )
    assert miss.status == 502


def test_terrain_tile_serves_cached_jpeg_with_correct_content_type(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    jpeg = b"\xff\xd8\xff\xe0" + b"\x00" * 128
    monkeypatch.setattr(earth, "fetch_tile_bytes", lambda *_a, **_k: jpeg)
    resp = asyncio.run(
        earth.api_terrain_tile_http(
            _DummyReq({"id": "rtl-sdr-airspace", "layer": "satellite", "z": "11", "x": "1884", "y": "1228"})
        )
    )
    assert resp.status == 200
    assert resp.content_type == "image/jpeg"
    assert resp.headers.get("Cache-Control") == "public, max-age=86400"


def test_layer_to_kind_maps_satellite_to_imagery() -> None:
    assert earth.layer_to_kind("satellite") == "imagery"
    assert earth.layer_to_kind("elevation") == "elevation"
    assert earth.layer_to_kind("bogus") is None


def test_cache_root_never_touches_plugin_consent(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # Ensure tile cache never touches plugin-consent.yml — only the earth cache tree.
    consent = tmp_path / ".zoto-viz" / "plugin-consent.yml"
    consent.parent.mkdir(parents=True)
    consent.write_text("ok\n", encoding="utf-8")
    monkeypatch.setattr(earth, "_cache_root", lambda: tmp_path / "safe-earth-cache")

    path = earth._tile_cache_path("imagery", 10, 1, 2)
    path.write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x00" * 64)
    assert path.is_relative_to(tmp_path / "safe-earth-cache")
    assert consent.read_text(encoding="utf-8") == "ok\n"
    assert not any(p.name == "plugin-consent.yml" for p in (tmp_path / "safe-earth-cache").rglob("*"))
