from __future__ import annotations

from service import sysconfig


def test_capture_idle_grace_in_sysconfig(tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.delenv("ZOTO_VIZ_CAPTURE_IDLE_GRACE_S", raising=False)
    path = sysconfig.sys_config_file()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("capture_idle_grace_s: 120\n", encoding="utf-8")
    cfg = sysconfig.load(path)
    assert sysconfig.capture_idle_grace_s(cfg) == 120.0
    assert "capture_idle_grace_s: 120" in sysconfig.dump(cfg)