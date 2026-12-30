"""GNOME / freedesktop session cues for display off, dim, and screen lock.

Uses ``gdbus`` on the session bus when available. Degrades to ``available=False``
in CI, headless hosts, or when D-Bus/GNOME is absent.
"""
from __future__ import annotations

import os
import re
import shutil
import subprocess
from dataclasses import dataclass
from typing import Callable


Run = Callable[..., subprocess.CompletedProcess]


@dataclass(frozen=True)
class DisplaySessionState:
    available: bool
    screen_active: bool
    """False when the screensaver is active or the session is locked."""
    display_on: bool
    """False when Mutter reports power-save off (blanked) or power-save is unavailable and screen is inactive."""

    @property
    def session_idle(self) -> bool:
        if not self.available:
            return False
        return (not self.screen_active) or (not self.display_on)


def _headless() -> bool:
    for key in ("ZOTO_VIZ_HEADLESS", "ZOTO_VIZ_NO_DISPLAY_SESSION"):
        if os.environ.get(key, "").strip().lower() in {"1", "true", "yes", "on"}:
            return True
    if os.environ.get("CI", "").strip().lower() in {"1", "true", "yes"}:
        return True
    if os.environ.get("PYTEST_CURRENT_TEST"):
        return True
    return False


def _gdbus(run: Run, dest: str, path: str, method: str) -> str | None:
    gdbus = shutil.which("gdbus")
    if not gdbus:
        return None
    try:
        proc = run(
            [
                gdbus,
                "call",
                "--session",
                "--dest",
                dest,
                "--object-path",
                path,
                "--method",
                method,
            ],
            capture_output=True,
            text=True,
            timeout=4,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if proc.returncode != 0:
        return None
    return (proc.stdout or "").strip()


def _parse_bool_reply(text: str | None) -> bool | None:
    if not text:
        return None
    low = text.lower()
    if low in {"true", "(true,)", "(true)"}:
        return True
    if low in {"false", "(false,)", "(false)"}:
        return False
    if "(true" in low:
        return True
    if "(false" in low:
        return False
    return None


def _screen_saver_active(run: Run) -> bool | None:
    for dest, path, method in (
        ("org.gnome.ScreenSaver", "/org/gnome/ScreenSaver", "org.gnome.ScreenSaver.GetActive"),
        ("org.freedesktop.ScreenSaver", "/org/freedesktop/ScreenSaver", "org.freedesktop.ScreenSaver.GetActive"),
    ):
        active = _parse_bool_reply(_gdbus(run, dest, path, method))
        if active is not None:
            return active
    return None


def _mutter_display_on(run: Run) -> bool | None:
    """Best-effort: Mutter power-save mode 0 = on, nonzero = dim/off."""
    raw = _gdbus(
        run,
        "org.gnome.Mutter.DisplayConfig",
        "/org/gnome/Mutter/DisplayConfig",
        "org.gnome.Mutter.DisplayConfig.GetCurrentState",
    )
    if not raw:
        return None
    # (serial, crtcs[], current_mode, power_save_mode, …) — 0 on, 1 dim, 2 off
    m = re.match(r"\(\s*\d+\s*,\s*\[[^\]]*\]\s*,\s*\d+\s*,\s*(\d+)\s*,", raw)
    if m:
        return int(m.group(1)) == 0
    return None


def probe_display_session(*, run: Run | None = None) -> DisplaySessionState:
    run = run or subprocess.run
    if _headless():
        return DisplaySessionState(available=False, screen_active=True, display_on=True)
    saver = _screen_saver_active(run)
    display_on = _mutter_display_on(run)
    if saver is None and display_on is None:
        return DisplaySessionState(available=False, screen_active=True, display_on=True)
    screen_active = True if saver is None else not saver
    disp_on = True if display_on is None else display_on
    if saver is not None and saver and display_on is None:
        disp_on = False
    return DisplaySessionState(available=True, screen_active=screen_active, display_on=disp_on)