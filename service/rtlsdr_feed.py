"""Feed mode persistence for the rtl-sdr-airspace collector."""
from __future__ import annotations

import sys
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from typing import Any, Literal, get_args

FeedMode = Literal[
    "adsb", "spectrum_airband", "spectrum_fm", "spectrum_ism",
    "spectrum_dab", "spectrum_tv", "spectrum_900",
]
FEEDS: tuple[FeedMode, ...] = get_args(FeedMode)

_CORE: Any = None


def _load_core() -> Any:
    global _CORE
    if _CORE is not None:
        return _CORE
    path = (
        Path(__file__).resolve().parents[1]
        / "plugins"
        / "src"
        / "rtl-sdr-airspace"
        / "datasource"
        / "rtlsdr_core.py"
    )
    spec = spec_from_file_location("zoto_rtlsdr_core", path)
    if spec is None or spec.loader is None:
        raise ImportError(f"cannot load {path}")
    mod = module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    _CORE = mod
    return mod


def read_feed_mode() -> FeedMode:
    return _load_core().read_feed_mode()  # type: ignore[no-any-return]


def write_feed_mode(mode: str) -> FeedMode:
    c = _load_core()
    name = mode.strip().lower()
    if name not in c.FEEDS:
        raise ValueError(f"feed must be one of {c.FEEDS}")
    c.write_feed_mode(name)
    return name  # type: ignore[return-value]