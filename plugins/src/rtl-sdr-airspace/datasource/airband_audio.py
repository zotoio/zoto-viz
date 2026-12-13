"""AM audio from a second RTL-SDR, on loopback only.

Tuner 0 stays with ADS-B. This process refuses device 0 and never retunes
because of a browser request. Start it after the extra dongle is plugged in:

    python plugins/src/rtl-sdr-airspace/datasource/airband_audio.py --device 1 --freq 120.5

Then press Radio 2 and Play in the ADS-B view. The URL is
http://127.0.0.1:8771/stream
"""
from __future__ import annotations

import argparse
import os
import re
import shutil
import signal
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

_CHANNEL = re.compile(r"\d{3}(?:\.\d{1,3})?")
_BUSY = threading.Lock()


def parse_device(raw: str) -> int:
    try:
        device = int(str(raw).strip())
    except ValueError as exc:
        raise ValueError("device must be an integer") from exc
    if device < 1 or device > 31:
        raise ValueError("device must be 1–31 so tuner 0 can stay on ADS-B")
    return device


def parse_channel(raw: str) -> int:
    text = str(raw).strip()
    if not _CHANNEL.fullmatch(text):
        raise ValueError("frequency must be MHz with at most 3 decimal places, such as 120.5")
    mhz = float(text)
    if mhz < 118 or mhz > 137:
        raise ValueError("frequency must stay inside civil VHF airband, 118–137 MHz")
    return int(round(mhz * 1_000_000))


def audio_commands(device: int, hz: int) -> tuple[list[str], list[str]]:
    if device < 1:
        raise ValueError("device must be 1 or higher")
    fm = ["rtl_fm", "-d", str(device), "-M", "am", "-f", str(hz), "-s", "24000", "-"]
    ff = [
        "ffmpeg", "-loglevel", "error", "-f", "s16le", "-ar", "24000", "-ac", "1",
        "-i", "pipe:0", "-f", "mp3", "-b:a", "64k", "pipe:1",
    ]
    return fm, ff


def _stop(proc: subprocess.Popen[bytes] | None) -> None:
    if proc is None or proc.poll() is not None:
        return
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except OSError:
        proc.terminate()
    try:
        proc.wait(timeout=2)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except OSError:
            proc.kill()


def make_handler(device: int, hz: int) -> type[BaseHTTPRequestHandler]:
    fm_cmd, ff_cmd = audio_commands(device, hz)

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_GET(self) -> None:  # noqa: N802
            if self.path.split("?", 1)[0].rstrip("/") != "/stream":
                self.send_error(404)
                return
            if not shutil.which("rtl_fm") or not shutil.which("ffmpeg"):
                self.send_error(503, "rtl_fm and ffmpeg are required")
                return
            if not _BUSY.acquire(blocking=False):
                self.send_error(409, "already playing")
                return
            fm: subprocess.Popen[bytes] | None = None
            ff: subprocess.Popen[bytes] | None = None
            try:
                fm = subprocess.Popen(
                    fm_cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True,
                )
                ff = subprocess.Popen(
                    ff_cmd, stdin=fm.stdout, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                    start_new_session=True,
                )
                if fm.stdout is not None:
                    fm.stdout.close()
                self.send_response(200)
                self.send_header("Content-Type", "audio/mpeg")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Connection", "close")
                self.end_headers()
                assert ff.stdout is not None
                while True:
                    chunk = ff.stdout.read(4096)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, OSError):
                pass
            finally:
                _stop(ff)
                _stop(fm)
                _BUSY.release()

        def log_message(self, fmt: str, *args: object) -> None:
            return

    return Handler


def build_server(device: int, hz: int, port: int = 8771) -> ThreadingHTTPServer:
    if port < 0 or port > 65535:
        raise ValueError("port out of range")
    return ThreadingHTTPServer(("127.0.0.1", port), make_handler(device, hz))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Loopback AM audio from a second RTL-SDR (never device 0).")
    parser.add_argument("--device", required=True)
    parser.add_argument("--freq", required=True, help="Civil VHF MHz, for example 120.5")
    parser.add_argument("--port", type=int, default=8771)
    args = parser.parse_args(argv)
    server = build_server(parse_device(args.device), parse_channel(args.freq), args.port)
    bound = server.server_address[1]
    print(f"Airband helper on http://127.0.0.1:{bound}/stream", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        return 0
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
