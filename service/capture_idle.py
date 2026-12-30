"""Pause packet capture when the UI and/or the GNOME session has been idle.

The HTTP/WebSocket server keeps running; only tshark and discovery work stops.
"""
from __future__ import annotations

import asyncio
import os
import time
from dataclasses import dataclass, field
from typing import Any, Callable

from . import display_session

DEFAULT_GRACE_S = 600.0
GRACE_ENV = "ZOTO_VIZ_CAPTURE_IDLE_GRACE_S"


def resolve_grace_s(raw: Any | None = None, *, env: str | None = None) -> float:
    """Seconds without an active viewer or awake session before capture pauses (0 = disabled)."""
    env_val = (env if env is not None else os.environ.get(GRACE_ENV, "")).strip()
    if env_val:
        try:
            return max(0.0, float(env_val))
        except ValueError:
            pass
    if raw is None:
        return DEFAULT_GRACE_S
    try:
        return max(0.0, float(raw))
    except (TypeError, ValueError):
        return DEFAULT_GRACE_S


@dataclass
class ViewerClient:
    visible: bool = True
    focused: bool = True

    def active(self) -> bool:
        return self.visible and self.focused


@dataclass
class CaptureIdleStatus:
    paused: bool = False
    reason: str = ""
    grace_s: float = DEFAULT_GRACE_S
    enabled: bool = True
    viewer_active: bool = False
    connected_clients: int = 0
    viewer_idle_s: float = 0.0
    display_idle_s: float = 0.0
    display_available: bool = False
    display_session_idle: bool = False

    def public(self) -> dict[str, Any]:
        return {
            "paused": self.paused,
            "reason": self.reason or None,
            "graceSeconds": self.grace_s,
            "enabled": self.enabled,
            "viewerActive": self.viewer_active,
            "connectedClients": self.connected_clients,
            "viewerIdleSeconds": round(self.viewer_idle_s, 1),
            "displayIdleSeconds": round(self.display_idle_s, 1),
            "displaySession": {
                "available": self.display_available,
                "idle": self.display_session_idle,
            },
        }


class CaptureIdleGate:
    """Cooperative pause gate read by capture and discovery loops."""

    def __init__(self) -> None:
        self._running = asyncio.Event()
        self._running.set()
        self._interrupt = asyncio.Event()

    @property
    def running(self) -> bool:
        return self._running.is_set()

    async def wait_running(self) -> None:
        await self._running.wait()

    def pause(self) -> None:
        self._running.clear()
        self._interrupt.set()

    def resume(self) -> None:
        self._interrupt.clear()
        self._running.set()

    def should_interrupt(self) -> bool:
        return self._interrupt.is_set()

    def clear_interrupt(self) -> None:
        self._interrupt.clear()

    async def sleep(self, seconds: float, *, step: float = 1.0) -> None:
        """Sleep up to ``seconds``, returning early when capture pauses."""
        end = time.time() + max(0.0, seconds)
        while time.time() < end:
            if not self.running:
                await self.wait_running()
                return
            wait = min(step, end - time.time())
            if wait <= 0:
                return
            await asyncio.sleep(wait)


class CaptureIdleController:
    def __init__(
        self,
        gate: CaptureIdleGate,
        grace_s: float,
        *,
        probe: Callable[[], display_session.DisplaySessionState] | None = None,
        clock: Callable[[], float] | None = None,
    ) -> None:
        self.gate = gate
        self.grace_s = grace_s
        self.enabled = grace_s > 0
        self._probe = probe or display_session.probe_display_session
        self._clock = clock or time.time
        self._clients: dict[int, ViewerClient] = {}
        self._next_id = 1
        self._viewer_idle_since: float | None = None
        self._display_idle_since: float | None = None
        self.status = CaptureIdleStatus(grace_s=grace_s, enabled=self.enabled)
        self._on_change: list[Callable[[CaptureIdleStatus], None]] = []

    def add_change_listener(self, fn: Callable[[CaptureIdleStatus], None]) -> None:
        self._on_change.append(fn)

    def register_client(self) -> int:
        cid = self._next_id
        self._next_id += 1
        self._clients[cid] = ViewerClient()
        self._note_viewer()
        return cid

    def unregister_client(self, cid: int) -> None:
        self._clients.pop(cid, None)
        self._note_viewer()

    def set_viewer(self, cid: int, *, visible: bool | None = None, focused: bool | None = None) -> None:
        row = self._clients.get(cid)
        if row is None:
            return
        if visible is not None:
            row.visible = bool(visible)
        if focused is not None:
            row.focused = bool(focused)
        self._note_viewer()

    def viewer_active(self) -> bool:
        return any(c.active() for c in self._clients.values())

    def _note_viewer(self) -> None:
        now = self._clock()
        if self.viewer_active():
            self._viewer_idle_since = None
        elif self._viewer_idle_since is None:
            self._viewer_idle_since = now

    def viewer_idle_elapsed(self, now: float) -> float:
        if self._viewer_idle_since is None:
            return 0.0
        return max(0.0, now - self._viewer_idle_since)

    def display_idle_elapsed(self, now: float) -> float:
        if self._display_idle_since is None:
            return 0.0
        return max(0.0, now - self._display_idle_since)

    def _update_display_idle(self, disp: display_session.DisplaySessionState, now: float) -> None:
        if not disp.available:
            self._display_idle_since = None
            return
        if disp.session_idle:
            if self._display_idle_since is None:
                self._display_idle_since = now
        else:
            self._display_idle_since = None

    def should_pause_capture(self, now: float, disp: display_session.DisplaySessionState) -> tuple[bool, str]:
        if not self.enabled:
            return False, ""
        active = self.viewer_active()
        viewer_need = not active
        viewer_elapsed = self.viewer_idle_elapsed(now) if viewer_need else 0.0
        viewer_trip = viewer_need and viewer_elapsed >= self.grace_s

        display_trip = False
        display_elapsed = 0.0
        if disp.available and disp.session_idle:
            display_elapsed = self.display_idle_elapsed(now)
            display_trip = display_elapsed >= self.grace_s and not active

        if viewer_trip and display_trip:
            return True, "viewer,display"
        if viewer_trip:
            return True, "viewer"
        if display_trip:
            return True, "display"
        return False, ""

    def tick(self) -> CaptureIdleStatus:
        now = self._clock()
        self._note_viewer()
        disp = self._probe()
        self._update_display_idle(disp, now)
        pause, reason = self.should_pause_capture(now, disp)
        prev = self.status.paused
        self.status = CaptureIdleStatus(
            paused=pause if self.enabled else False,
            reason=reason if pause else ("" if not self.status.paused else self.status.reason),
            grace_s=self.grace_s,
            enabled=self.enabled,
            viewer_active=self.viewer_active(),
            connected_clients=len(self._clients),
            viewer_idle_s=self.viewer_idle_elapsed(now),
            display_idle_s=self.display_idle_elapsed(now) if disp.available else 0.0,
            display_available=disp.available,
            display_session_idle=disp.session_idle if disp.available else False,
        )
        if self.enabled:
            if pause:
                if not prev:
                    self.gate.pause()
            elif prev or not self.gate.running:
                self.gate.resume()
        elif not self.gate.running:
            self.gate.resume()
        if self.status.paused != prev:
            for fn in self._on_change:
                fn(self.status)
        return self.status

    async def loop(self, interval_s: float = 1.0) -> None:
        while True:
            try:
                st = self.tick()
                from . import signals

                signals.set_gauge("capture_idle_paused", 1.0 if st.paused else 0.0)
                if st.paused and st.reason:
                    signals.set_gauge("capture_idle_viewer_idle_seconds", st.viewer_idle_s)
                    signals.set_gauge("capture_idle_display_idle_seconds", st.display_idle_s)
            except asyncio.CancelledError:
                raise
            except Exception as e:  # noqa: BLE001
                from .monitor import log

                log(f"capture idle: {e}")
            await asyncio.sleep(interval_s)


def log_transition(status: CaptureIdleStatus, *, log: Callable[[str], None]) -> None:
    if not status.enabled:
        return
    if status.paused:
        log(
            "capture idle: paused"
            + (f" ({status.reason})" if status.reason else "")
            + f" · viewer_idle={status.viewer_idle_s:.0f}s display_idle={status.display_idle_s:.0f}s"
            + f" · clients={status.connected_clients}"
        )
    else:
        log("capture idle: resumed")