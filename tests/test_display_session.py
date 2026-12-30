from __future__ import annotations

import subprocess

from service import display_session


def test_probe_headless_in_pytest() -> None:
    st = display_session.probe_display_session()
    assert st.available is False
    assert st.session_idle is False


def test_probe_gnome_screen_saver(monkeypatch) -> None:
    monkeypatch.setattr(display_session, "_headless", lambda: False)
    monkeypatch.setattr(display_session.shutil, "which", lambda n: "/usr/bin/gdbus" if n == "gdbus" else None)
    calls: list[list[str]] = []

    def run(cmd, **_k):
        calls.append(list(cmd))
        if "ScreenSaver.GetActive" in cmd[-1]:
            return subprocess.CompletedProcess(cmd, 0, stdout="(true,)\n")
        return subprocess.CompletedProcess(cmd, 1)

    st = display_session.probe_display_session(run=run)
    assert st.available is True
    assert st.screen_active is False
    assert st.session_idle is True


def test_probe_mutter_power_save_off(monkeypatch) -> None:
    monkeypatch.setattr(display_session, "_headless", lambda: False)
    monkeypatch.setattr(display_session.shutil, "which", lambda n: "/usr/bin/gdbus" if n == "gdbus" else None)

    def run(cmd, **_k):
        if "ScreenSaver.GetActive" in cmd[-1]:
            return subprocess.CompletedProcess(cmd, 0, stdout="(false,)\n")
        if "GetCurrentState" in cmd[-1]:
            return subprocess.CompletedProcess(cmd, 0, stdout="(1, [], 0, 2, 0, [])\n")
        return subprocess.CompletedProcess(cmd, 1)

    st = display_session.probe_display_session(run=run)
    assert st.available is True
    assert st.display_on is False
    assert st.session_idle is True