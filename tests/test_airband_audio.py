from __future__ import annotations

import io
import threading
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import urlopen

import pytest

ROOT = Path(__file__).resolve().parents[1]
AUDIO = ROOT / "plugins" / "src" / "rtl-sdr-airspace" / "datasource" / "airband_audio.py"


def _load():
    import importlib.util
    import sys

    spec = importlib.util.spec_from_file_location("airband_audio_test", AUDIO)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def test_second_radio_refuses_tuner_zero_and_out_of_band():
    mod = _load()
    with pytest.raises(ValueError):
        mod.parse_device("0")
    with pytest.raises(ValueError):
        mod.parse_channel("1090")
    with pytest.raises(ValueError):
        mod.parse_channel("120.5001")
    assert mod.parse_channel("120.5") == 120_500_000
    fm, ff = mod.audio_commands(mod.parse_device("1"), 120_500_000)
    assert fm[:4] == ["rtl_fm", "-d", "1", "-M"]
    assert "1090" not in fm
    assert ff[0] == "ffmpeg"
    assert all(isinstance(part, str) for part in (*fm, *ff))


def test_helper_binds_loopback_and_streams_without_retuning(monkeypatch):
    mod = _load()

    seen: list[list[str]] = []

    class Fake:
        def __init__(self, cmd, **kwargs):
            seen.append(list(cmd))
            self.stdout = io.BytesIO(b"ID3-test" if cmd[0] == "ffmpeg" else b"")
            self.stdin = io.BytesIO()
            self.pid = 880
            self.returncode = None

        def poll(self):
            return None

        def wait(self, timeout=None):
            self.returncode = 0
            return 0

        def terminate(self):
            self.returncode = 0

        def kill(self):
            self.returncode = 0

    monkeypatch.setattr(mod.shutil, "which", lambda name: f"/usr/bin/{name}")
    monkeypatch.setattr(mod.subprocess, "Popen", Fake)
    monkeypatch.setattr(mod.os, "killpg", lambda *_a, **_k: None)
    server = mod.build_server(1, 120_500_000, 0)
    assert server.server_address[0] == "127.0.0.1"
    port = server.server_address[1]
    threading.Thread(target=server.handle_request, daemon=True).start()
    with urlopen(f"http://127.0.0.1:{port}/stream?mhz=1090", timeout=3) as response:
        assert response.headers["Content-Type"] == "audio/mpeg"
        assert response.read() == b"ID3-test"
    assert seen[0][:5] == ["rtl_fm", "-d", "1", "-M", "am"]
    assert "120500000" in seen[0]
    assert "1090" not in seen[0]
    threading.Thread(target=server.handle_request, daemon=True).start()
    with pytest.raises(HTTPError) as err:
        urlopen(f"http://127.0.0.1:{port}/tune", timeout=3)
    assert err.value.code == 404
    server.server_close()
