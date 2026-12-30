"""RTL-SDR collector — readsb ADS-B or rtl_power spectrum into the rtlsdr snapshot stream."""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path
from typing import Any

_CORE: Any = None


def _core():
    global _CORE
    if _CORE is not None:
        return _CORE
    path = Path(__file__).with_name("rtlsdr_core.py")
    spec = importlib.util.spec_from_file_location("rtl_sdr_airspace_core", path)
    if spec is None or spec.loader is None:
        raise ImportError(f"cannot load {path}")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    _CORE = mod
    return mod


_SERVICE = None


def start(host) -> None:
    global _SERVICE
    core = _core()
    dongle = core.usb_rtlsdr_present() or core.dongle_available()
    _SERVICE = core.RtlSdrService()
    mode = core.read_feed_mode()
    # Only claim the local RTL-SDR when not in Virtual ADS-B Location mode.
    from service import rtlsdr_location as _loc_mod

    loc = _loc_mod.read_location_config()
    source = str(loc.get("source") or "local")
    if source != "virtual":
        _SERVICE.set_mode(mode)
    host.log(f"rtl-sdr-airspace collector started (feed={mode}, dongle={dongle}, source={source})")


def stop(host) -> None:
    global _SERVICE
    if _SERVICE is not None:
        _SERVICE.stop()
        _SERVICE = None
    host.log("rtl-sdr-airspace collector stopped")


def emit(host) -> dict[str, Any] | None:
    core = _core()
    svc = _SERVICE
    if svc is None:
        svc = core.RtlSdrService()
    payload = svc.tick(core.read_feed_mode())
    return {"rtlsdr": payload}