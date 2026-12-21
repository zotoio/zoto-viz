from __future__ import annotations

import asyncio
from service import capture_idle, display_session


def test_resolve_grace_defaults_and_env(monkeypatch) -> None:
    monkeypatch.delenv(capture_idle.GRACE_ENV, raising=False)
    assert capture_idle.resolve_grace_s(None) == 600.0
    assert capture_idle.resolve_grace_s(0) == 0.0
    monkeypatch.setenv(capture_idle.GRACE_ENV, "120")
    assert capture_idle.resolve_grace_s(None) == 120.0


def test_viewer_grace_pause_and_cancel(monkeypatch) -> None:
    t = [1000.0]

    def clock() -> float:
        return t[0]

    gate = capture_idle.CaptureIdleGate()
    disp = lambda: display_session.DisplaySessionState(available=False, screen_active=True, display_on=True)
    ctrl = capture_idle.CaptureIdleController(gate, 60.0, probe=disp, clock=clock)
    cid = ctrl.register_client()
    assert ctrl.viewer_active() is True
    assert gate.running is True

    ctrl.set_viewer(cid, visible=False, focused=False)
    t[0] += 59
    ctrl.tick()
    assert gate.running is True
    assert ctrl.status.paused is False

    t[0] += 2
    ctrl.tick()
    assert ctrl.status.paused is True
    assert ctrl.status.reason == "viewer"
    assert gate.running is False

    ctrl.set_viewer(cid, visible=True, focused=True)
    ctrl.tick()
    assert ctrl.status.paused is False
    assert gate.running is True


def test_display_idle_blocked_by_active_viewer() -> None:
    t = [0.0]
    gate = capture_idle.CaptureIdleGate()

    def probe():
        return display_session.DisplaySessionState(available=True, screen_active=False, display_on=False)

    ctrl = capture_idle.CaptureIdleController(gate, 10.0, probe=probe, clock=lambda: t[0])
    cid = ctrl.register_client()
    ctrl.set_viewer(cid, visible=True, focused=True)
    t[0] = 100.0
    ctrl.tick()
    assert ctrl.status.paused is False
    assert gate.running is True


def test_display_idle_pauses_without_viewer() -> None:
    t = [0.0]
    gate = capture_idle.CaptureIdleGate()

    def probe():
        return display_session.DisplaySessionState(available=True, screen_active=False, display_on=False)

    ctrl = capture_idle.CaptureIdleController(gate, 5.0, probe=probe, clock=lambda: t[0])
    ctrl.register_client()
    ctrl.unregister_client(1)  # no clients
    t[0] = 10.0
    ctrl.tick()
    assert ctrl.status.paused is True
    assert "display" in ctrl.status.reason or ctrl.status.reason == "viewer"


def test_gate_sleep_returns_when_paused() -> None:
    async def run() -> None:
        gate = capture_idle.CaptureIdleGate()
        gate.pause()
        task = asyncio.create_task(gate.sleep(30.0, step=0.05))
        await asyncio.sleep(0.05)
        gate.resume()
        await asyncio.wait_for(task, timeout=1.0)

    asyncio.run(run())


def test_gate_wait_running_unblocks_on_resume() -> None:
    async def run() -> None:
        gate = capture_idle.CaptureIdleGate()
        gate.pause()
        done = asyncio.Event()

        async def worker() -> None:
            await gate.wait_running()
            done.set()

        task = asyncio.create_task(worker())
        await asyncio.sleep(0.02)
        assert done.is_set() is False
        gate.resume()
        await asyncio.wait_for(done.wait(), timeout=1.0)
        await task

    asyncio.run(run())