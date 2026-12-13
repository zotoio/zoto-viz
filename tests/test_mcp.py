from __future__ import annotations

import base64
import io
import json
import subprocess
import zipfile
from pathlib import Path

import pytest
from aiohttp import web
from aiohttp.test_utils import AioHTTPTestCase, make_mocked_request

from service import mcp as plugin_mcp
from service import live
from service import paths
from service import plugins


MINIMAL = "id: sample\nname: Sample\nversion: 1\n"


@pytest.fixture(autouse=True)
def _isolate_temper(tmp_path, monkeypatch):
    monkeypatch.setattr(paths, "agent_dir", lambda: tmp_path / "agent")
    (tmp_path / "agent").mkdir()
    live.reset_for_tests()


def _zip(files: dict[str, str | bytes]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        for name, body in files.items():
            data = body.encode("utf-8") if isinstance(body, str) else body
            zf.writestr(name, data)
    return buf.getvalue()


def _repo(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    repo = tmp_path / "checkout"
    (repo / "plugins" / "src").mkdir(parents=True)
    (repo / "plugins" / ".runtime").mkdir(parents=True)
    monkeypatch.setenv("ZOTO_VIZ_REPO_ROOT", str(repo))
    return repo


def _git_init(repo: Path) -> None:
    subprocess.run(["git", "init"], cwd=repo, check=True, capture_output=True)
    subprocess.run(["git", "config", "user.email", "t@t.test"], cwd=repo, check=True, capture_output=True)
    subprocess.run(["git", "config", "user.name", "t"], cwd=repo, check=True, capture_output=True)
    subprocess.run(["git", "config", "commit.gpgsign", "false"], cwd=repo, check=True, capture_output=True)
    (repo / ".gitignore").write_text("plugins/.runtime/\nplugins/*.zip\n", encoding="utf-8")


def _b64(raw: bytes) -> str:
    return base64.b64encode(raw).decode()


def test_install_plugin_zip_writes_catalog(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    repo = _repo(tmp_path, monkeypatch)
    _git_init(repo)
    raw = _zip({"plugin.yml": MINIMAL})
    call = plugin_mcp.handle_rpc({
        "jsonrpc": "2.0", "id": 3, "method": "tools/call",
        "params": {"name": "install_plugin_zip", "arguments": {"zip_b64": _b64(raw)}},
    })
    payload = json.loads(call["result"]["content"][0]["text"])
    assert payload["id"] == "sample"
    assert payload["sha256"]
    dest = repo / "plugins" / "sample.zip"
    assert dest.is_file()
    assert payload["path"] == str(dest)
    assert (repo / "plugins" / ".runtime" / "sample" / "plugin.yml").is_file()
    cached = subprocess.run(
        ["git", "diff", "--cached", "--", "plugins/sample.zip"],
        cwd=repo, capture_output=True, text=True, check=False,
    )
    assert cached.stdout.strip() == ""


def test_mcp_same_sha_install_uses_pipeline_not_verify_only(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from service import plugin_install as pi

    repo = _repo(tmp_path, monkeypatch)
    _git_init(repo)
    raw = _zip({"plugin.yml": MINIMAL})
    calls = 0
    real = pi.install_zip_to_runtime

    def counting(*args: object, **kwargs: object) -> object:
        nonlocal calls
        calls += 1
        return real(*args, **kwargs)

    monkeypatch.setattr("service.plugin_install.install_zip_to_runtime", counting)
    first = plugin_mcp.call_tool("install_plugin_zip", {"zip_b64": _b64(raw), "force": True})
    assert first["isError"] is False
    again = plugin_mcp.call_tool("install_plugin_zip", {"zip_b64": _b64(raw), "force": True})
    assert again["isError"] is False
    assert calls == 2


def test_overwrite_guard_and_same_sha(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    repo = _repo(tmp_path, monkeypatch)
    _git_init(repo)
    raw = _zip({"plugin.yml": MINIMAL})
    first = plugin_mcp.call_tool("install_plugin_zip", {"zip_b64": _b64(raw)})
    assert first["isError"] is False
    again = plugin_mcp.call_tool("install_plugin_zip", {"zip_b64": _b64(raw)})
    assert again["isError"] is False
    assert json.loads(again["content"][0]["text"])["wrote"] is False
    other = _zip({"plugin.yml": "id: sample\nname: Sample\nversion: 2\n"})
    reminted = plugin_mcp.call_tool("install_plugin_zip", {"zip_b64": _b64(other)})
    assert reminted["isError"] is False
    reminted_payload = json.loads(reminted["content"][0]["text"])
    assert reminted_payload["id"] == "sample-2"
    assert reminted_payload["remintedFrom"] == "sample"
    forced = plugin_mcp.call_tool(
        "install_plugin_zip",
        {"zip_b64": _b64(other), "overwrite": True},
    )
    assert forced["isError"] is False
    assert json.loads(forced["content"][0]["text"])["version"] == 2
    assert (repo / "plugins" / "sample.zip").is_file()


def test_consent_required_for_python(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    repo = _repo(tmp_path, monkeypatch)
    _git_init(repo)
    monkeypatch.setattr(plugins, "CONSENT_FILE", tmp_path / "plugin-consent.yml")
    raw = _zip({
        "plugin.yml": MINIMAL + "backend:\n  entry: backend/service.py\n",
        "backend/service.py": "def setup(host):\n    pass\n",
    })
    out = plugin_mcp.call_tool("install_plugin_zip", {"zip_b64": _b64(raw)})
    payload = json.loads(out["content"][0]["text"])
    assert payload["error"] == "consent-required"
    assert payload["consentRequired"] is True
    assert payload["hashes"]["backend"]
    assert (repo / "plugins" / "sample.zip").is_file()
    assert payload.get("pythonReloaded") is True


def test_dirty_tree_git_unavailable_requires_force(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    repo = _repo(tmp_path, monkeypatch)
    raw = _zip({"plugin.yml": MINIMAL})
    blocked = plugin_mcp.call_tool("install_plugin_zip", {"zip_b64": _b64(raw)})
    payload = json.loads(blocked["content"][0]["text"])
    assert payload["error"] == "dirty_tree"
    assert "git:unavailable" in payload["paths"]
    assert not (repo / "plugins" / "sample.zip").is_file()
    forced = plugin_mcp.call_tool(
        "install_plugin_zip",
        {"zip_b64": _b64(raw), "force": True},
    )
    assert forced["isError"] is False
    assert (repo / "plugins" / "sample.zip").is_file()


def test_src_owned_id_remints_even_with_force(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    repo = _repo(tmp_path, monkeypatch)
    _git_init(repo)
    src = repo / "plugins" / "src" / "sample"
    src.mkdir(parents=True)
    (src / "plugin.yml").write_text(MINIMAL, encoding="utf-8")
    raw = _zip({"plugin.yml": MINIMAL})
    reminted = plugin_mcp.call_tool("install_plugin_zip", {"zip_b64": _b64(raw)})
    payload = json.loads(reminted["content"][0]["text"])
    assert reminted["isError"] is False
    assert payload["id"] == "sample-2"
    assert payload["remintedFrom"] == "sample"
    assert (repo / "plugins" / "sample-2.zip").is_file()
    assert not (repo / "plugins" / "sample.zip").is_file()
    forced = plugin_mcp.call_tool(
        "install_plugin_zip",
        {"zip_b64": _b64(raw), "force": True, "overwrite": True},
    )
    payload = json.loads(forced["content"][0]["text"])
    assert forced["isError"] is False
    assert payload["id"] == "sample-3"
    assert payload["remintedFrom"] == "sample"
    assert not (repo / "plugins" / "sample.zip").is_file()
    assert not (repo / "plugins" / ".runtime" / "sample").exists()


def test_mcp_tools_include_live_and_install(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _repo(tmp_path, monkeypatch)
    listed = plugin_mcp.handle_rpc({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
    names = {t["name"] for t in listed["result"]["tools"]}
    assert {
        "list_features", "get_settings", "set_settings",
        "list_plugins", "set_plugin", "set_view", "set_agent",
        "roll_dice", "get_state", "get_traffic", "get_rf_watch", "set_rf_watch",
        "consent_plugin", "draft_plugin", "list_profiles", "apply_profile",
        "list_memories", "add_memory", "delete_memory", "list_sources",
        "list_source_library",
        "set_source", "delete_source",
        "list_plugin_instances", "set_plugin_instance", "delete_plugin_instance",
        "get_sdm", "list_cameras", "set_sdm",
        "get_logs",
        "install_plugin_zip",
        "publish_local_plugin",
    } <= names
    unknown = plugin_mcp.call_tool("list_agent_plugins", {})
    assert unknown["isError"] is True
    feat = json.loads(plugin_mcp.call_tool("list_features", {})["content"][0]["text"])
    assert "temper" in feat["agent"]
    assert "hush" in feat["agent"]["weather"]["values"]
    assert "gravity" in feat["anim"]["number"]
    assert "mosaic" in feat["anim"]["enum"]
    assert "earth" in feat["anim"]["enum"]["backdrop"]
    assert "sources" in feat
    assert "sdm" in feat
    assert "sdm" in feat["settings"]
    assert "roll_dice" in feat["dice"]
    assert feat["dice"]["on"]["type"] == "boolean"
    assert feat["dice"]["periodMin"]["min"] == 1
    assert feat["dice"]["periodMin"]["max"] == 60
    assert "theme" in feat["dice"]["include"]["keys"]
    assert "camera" not in feat["settings"]
    assert "mic" not in feat["settings"]
    assert "sound" in feat["settings"]
    assert feat["sound"]["default"] is False
    assert "camera" not in feat["dice"]["include"]["keys"]
    assert "mic" not in feat["dice"]["include"]["keys"]
    got = json.loads(plugin_mcp.call_tool("get_settings", {})["content"][0]["text"])
    assert got["ok"] is True
    assert "temper" in got["agent"]
    agent_out = json.loads(plugin_mcp.call_tool("set_agent", {"temper": 88, "weather": "storm"})["content"][0]["text"])
    assert agent_out["agent"]["band"] == "feral"
    assert agent_out["agent"]["weather"] == "storm"
    view = json.loads(plugin_mcp.call_tool("set_view", {"mode": "plugin:command"})["content"][0]["text"])
    assert view["mode"] == "plugin:command"
    settings = json.loads(plugin_mcp.call_tool("set_settings", {"theme": "ember", "dream": True})["content"][0]["text"])
    assert settings["applied"]["theme"] == "ember"
    physics = json.loads(plugin_mcp.call_tool("set_settings", {"anim": {"gravity": 1.2, "swirl": 0.5, "mosaic": "4"}})["content"][0]["text"])
    assert physics["applied"]["anim"]["gravity"] == 1.2
    assert physics["applied"]["anim"]["mosaic"] == "4"
    dice = json.loads(plugin_mcp.call_tool("roll_dice", {})["content"][0]["text"])
    assert dice["shuffle"] is True
    missing = json.loads(plugin_mcp.call_tool("get_state", {})["content"][0]["text"])
    assert "unavailable" in missing["error"]
    mem = json.loads(plugin_mcp.call_tool("add_memory", {"text": "nest cam is the doorbell"})["content"][0]["text"])
    assert mem["ok"] is True
    listed_mem = json.loads(plugin_mcp.call_tool("list_memories", {})["content"][0]["text"])
    assert any("doorbell" in str(row.get("text") or "") for row in listed_mem["memories"])
    schema = next(t for t in listed["result"]["tools"] if t["name"] == "set_settings")["inputSchema"]
    assert "gravity" in schema["properties"]["anim"]["properties"]
    assert "mosaic" in schema["properties"]["anim"]["properties"]
    assert schema["properties"]["autoconsent"]["type"] == "boolean"
    auto = json.loads(plugin_mcp.call_tool("set_settings", {"autoconsent": True})["content"][0]["text"])
    assert auto["applied"]["autoconsent"] is True


def test_call_tool_list_features_not_shadowed_by_consent_branch(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Regression: an inner `from . import live` in consent_plugin made `live` local for all of call_tool."""
    _repo(tmp_path, monkeypatch)
    before = json.loads(plugin_mcp.call_tool("list_features", {})["content"][0]["text"])
    assert before["ok"] is True
    denied = plugin_mcp.call_tool("consent_plugin", {"id": "no-such-plugin", "kind": "reviewed"})
    assert denied["isError"] is True
    after = json.loads(plugin_mcp.call_tool("list_features", {})["content"][0]["text"])
    assert after["ok"] is True
    assert "temper" in after["agent"]


def test_list_plugins_includes_prompt_knob(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    repo = _repo(tmp_path, monkeypatch)
    dest = repo / "plugins" / ".runtime" / "sample"
    dest.mkdir(parents=True)
    (dest / "plugin.yml").write_text(MINIMAL, encoding="utf-8")
    (dest / "visualisation.yml").write_text("engine: graph\nbase: topology\n", encoding="utf-8")
    (repo / "plugins" / "sample.zip").write_bytes(_zip({
        "plugin.yml": MINIMAL,
        "visualisation.yml": "engine: graph\nbase: topology\n",
    }))
    listed = json.loads(plugin_mcp.call_tool("list_plugins", {"id": "sample"})["content"][0]["text"])
    keys = {k["key"] for k in listed["plugins"][0]["knobs"]}
    assert "prompt" in keys
    assert "errors" in listed and "blocked" in listed
    setp = json.loads(plugin_mcp.call_tool("set_plugin", {"id": "sample", "values": {"prompt": "harbour dusk"}})["content"][0]["text"])
    assert setp["values"]["prompt"] == "harbour dusk"
    bad = json.loads(plugin_mcp.call_tool("set_plugin", {"id": "sample", "values": {"nope": "1"}})["content"][0]["text"])
    assert "unknown knob" in bad["error"]


def test_initialize_and_loopback_host(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _repo(tmp_path, monkeypatch)
    init = plugin_mcp.handle_rpc({
        "jsonrpc": "2.0", "id": 1, "method": "initialize",
        "params": {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "t", "version": "1"}},
    })
    assert init and init["result"]["serverInfo"]["name"] == "zoto-viz-plugins"
    assert init["result"]["capabilities"]["tools"]["listChanged"] is True
    assert "plugin.yml" in init["result"]["instructions"]
    assert "publish_local_plugin" in init["result"]["instructions"]

    async def _run() -> None:
        req = make_mocked_request("GET", "/mcp", headers={"Host": "127.0.0.1"})
        resp = await plugin_mcp.api_mcp(req)
        body = json.loads(resp.body)
        assert body["ok"] is True
        assert "install_plugin_zip" in body["tools"]
        assert "publish_local_plugin" in body["tools"]
        denied = make_mocked_request("GET", "/mcp", headers={"Host": "example.com"})
        bad = await plugin_mcp.api_mcp(denied)
        assert bad.status == 403

    import asyncio
    asyncio.run(_run())
    ping = plugin_mcp.handle_rpc({"jsonrpc": "2.0", "id": 4, "method": "ping"})
    assert ping["result"] == {}
    note = plugin_mcp.handle_rpc({"jsonrpc": "2.0", "method": "notifications/initialized"})
    assert note is None
    bad = plugin_mcp.handle_rpc({"jsonrpc": "2.0", "id": 5, "method": "nope"})
    assert bad["error"]["code"] == -32601


def test_mcp_description_has_no_plugin_install() -> None:
    blob = json.dumps(plugin_mcp.active_tools())
    assert "plugin install" not in blob
    src = Path(plugin_mcp.__file__).read_text(encoding="utf-8")
    assert "plugin install" not in src


def test_mcp_tool_descriptions_tell_agents_how() -> None:
    tools = plugin_mcp.active_tools()
    by = {t["name"]: t for t in tools}
    assert "get_logs" in by
    for tool in tools:
        desc = tool["description"]
        assert "Use " in desc, tool["name"]
        assert len(desc) >= 140, tool["name"]
        ann = tool["annotations"]
        assert ann["openWorldHint"] is False
        assert ann["readOnlyHint"] is (tool["name"] in plugin_mcp._READ_ONLY)
    assert "list_plugins" in by["set_view"]["description"]
    assert "not the live canvas" in by["get_settings"]["description"]
    assert by["get_state"]["annotations"]["readOnlyHint"] is True
    assert by["delete_source"]["annotations"]["destructiveHint"] is True
    assert by["roll_dice"]["annotations"]["idempotentHint"] is False
    logs = json.loads(plugin_mcp.call_tool("get_logs", {})["content"][0]["text"])
    assert logs["ok"] is True
    assert isinstance(logs["lines"], list)
    feat = json.loads(plugin_mcp.call_tool("list_features", {})["content"][0]["text"])
    assert any("set_view" in line for line in feat["how"])


def test_list_plugins_scans_the_catalog_once(monkeypatch: pytest.MonkeyPatch) -> None:
    calls = {"n": 0}

    def scan() -> dict:
        calls["n"] += 1
        return {"plugins": [{"id": "sample", "name": "Sample"}], "errors": [], "blocked": []}

    monkeypatch.setattr(plugin_mcp.plugins, "scan", scan)
    monkeypatch.setattr(plugin_mcp.profiles, "current_settings", lambda: {})
    listed = json.loads(plugin_mcp.call_tool("list_plugins", {})["content"][0]["text"])
    assert calls["n"] == 1
    assert listed["plugins"][0]["mode"] == "plugin:sample"


def test_get_state_omits_flows(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        "service.monitor.publish_state",
        lambda _state: {"devices": [{"ip": "10.0.0.2"}], "flows": [{"a": "10.0.0.2"}], "stats": {"flows": 1}},
    )
    app = web.Application()
    app["state"] = object()
    got = json.loads(plugin_mcp.call_tool("get_state", {}, app=app)["content"][0]["text"])
    assert got["ok"] is True
    assert "flows" not in got
    assert got["stats"]["flows"] == 1
    assert "get_traffic" in next(t["description"] for t in plugin_mcp.active_tools() if t["name"] == "get_state")


def test_publish_state_reuses_a_fresh_memo(monkeypatch: pytest.MonkeyPatch) -> None:
    import time

    from service import monitor

    sentinel = {"devices": [], "flows": [{"a": "10.0.0.2"}]}
    monkeypatch.setattr(monitor, "_publish_memo", (time.time(), sentinel))

    class Boom:
        def snapshot(self, now: float) -> dict:
            raise AssertionError("rebuilt")

    assert monitor.publish_state(Boom()) is sentinel


def test_publish_state_refresh_rebuilds(monkeypatch: pytest.MonkeyPatch) -> None:
    import time

    from service import monitor

    monkeypatch.setattr(monitor, "_publish_memo", (time.time(), {"old": True}))

    class State:
        def snapshot(self, now: float) -> dict:
            return {"devices": [], "flows": []}

    monkeypatch.setattr(monitor.hooks, "on_snapshot", lambda msg: msg)
    monkeypatch.setattr(monitor.plugin_ds, "apply_snapshot", lambda msg: msg)
    monkeypatch.setattr(monitor.sources, "apply", lambda msg: msg)
    monkeypatch.setattr(monitor.sdm, "apply", lambda msg: msg)
    monkeypatch.setattr(monitor.live, "snapshot", lambda: {"seq": 1})
    monkeypatch.setattr(monitor.repo_sync, "repo_rev", lambda: "")
    out = monitor.publish_state(State(), refresh=True)
    assert out["flows"] == []
    assert out["live"]["seq"] == 1
    assert "old" not in out


class McpHttpTests(AioHTTPTestCase):
    async def get_application(self) -> web.Application:
        app = web.Application()
        app.router.add_get("/mcp", plugin_mcp.api_mcp)
        app.router.add_post("/mcp", plugin_mcp.api_mcp)
        return app

    async def test_get_post_batch_and_notify(self) -> None:
        got = await self.client.get("/mcp")
        assert got.status == 200
        ping = await self.client.post("/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "ping"})
        assert ping.status == 200
        assert (await ping.json())["result"] == {}
        batch = await self.client.post("/mcp", json=[
            {"jsonrpc": "2.0", "id": 2, "method": "ping"},
            {"jsonrpc": "2.0", "method": "notifications/initialized"},
        ])
        assert batch.status == 200
        note = await self.client.post("/mcp", json={"jsonrpc": "2.0", "method": "notifications/initialized"})
        assert note.status == 204
        bad = await self.client.post("/mcp", data=b"not-json", headers={"Content-Type": "application/json"})
        assert bad.status == 400
        nope = await self.client.post("/mcp", json=[1, 2])
        assert nope.status == 200
        empty = await self.client.post("/mcp", json=[])
        assert empty.status == 200
        scalar = await self.client.post("/mcp", json="nope")
        assert scalar.status == 400


def test_mcp_airspace_controls_and_virtual_location(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from service import rtlsdr_earth, rtlsdr_location

    monkeypatch.setattr(paths, "config_dir", lambda: tmp_path / "cfg")
    monkeypatch.setattr(rtlsdr_earth, "_cache_root", lambda: tmp_path / "earth-cache")
    monkeypatch.setattr(rtlsdr_location, "poll_virtual_adsb", lambda *a, **kw: ([], ""))
    rtlsdr_location.invalidate_virtual_adsb_cache()

    # Search places via MCP
    search = json.loads(
        plugin_mcp.call_tool("search_airspace_places", {"query": "London Heathrow"})["content"][0]["text"]
    )
    assert search["ok"] is True
    assert search["results"]
    assert "Heathrow" in search["results"][0]["name"]

    # Switch to virtual ADS-B location via query + activate
    moved = json.loads(
        plugin_mcp.call_tool(
            "set_airspace_location",
            {"source": "virtual", "query": "Tokyo Haneda", "rangeNm": 60, "activate": True},
        )["content"][0]["text"]
    )
    assert moved["ok"] is True
    assert moved["location"]["source"] == "virtual"
    assert "Haneda" in moved["location"]["name"]
    assert moved["live"]["patch"]["mode"] == "plugin:rtl-sdr-airspace"

    # Toggle airspace knobs live via MCP
    ctrl = json.loads(
        plugin_mcp.call_tool(
            "set_airspace_controls",
            {
                "cameraMode": "follow",
                "focusAircraft": "QFA547",
                "showGroundLabels": False,
                "showAircraftLabels": True,
                "weatherOverride": "sunset",
                "rangeKm": 80,
                "dream": False,
                "feed": False,
            },
        )["content"][0]["text"]
    )
    assert ctrl["ok"] is True
    assert ctrl["controls"]["cameraMode"] == "follow"
    assert ctrl["controls"]["focusAircraft"] == "QFA547"
    assert ctrl["controls"]["showGroundLabels"] == "0"
    assert ctrl["controls"]["showAircraftLabels"] == "1"
    assert ctrl["controls"]["weatherOverride"] == "sunset"
    assert ctrl["controls"]["rangeKm"] == "80"
    assert ctrl["applied"]["dream"] is False
    assert ctrl["applied"]["feed"]["on"] is False

    # Read back merged live airspace state
    state = json.loads(plugin_mcp.call_tool("get_airspace_state", {})["content"][0]["text"])
    assert state["ok"] is True
    assert state["location"]["source"] == "virtual"
    # Visual rangeKm must keep the virtual ADS-B fetch radius (rangeNm) in lockstep.
    assert abs(float(state["location"]["rangeNm"]) - 80 / 1.852) < 0.2
    assert state["controls"]["focusAircraft"] == "QFA547"
    assert state["controls"]["showGroundLabels"] == "0"
    assert state["groundPlacesCount"] >= 1

    # Switch back to local RTL-SDR
    back = json.loads(
        plugin_mcp.call_tool("set_airspace_location", {"source": "local"})["content"][0]["text"]
    )
    assert back["ok"] is True
    assert back["location"]["source"] == "local"


def test_mcp_universal_core_and_plugin_view_control(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    fake_scan = {
        "plugins": [
            {
                "id": "topology",
                "name": "Topology",
                "version": 1,
                "visualisation": {"engine": "graph", "base": "topology"},
                "config": [{"key": "spread", "type": "number", "default": "1"}],
            },
            {
                "id": "rtl-sdr-airspace",
                "name": "RTL-SDR Airspace",
                "version": 1,
                "needsReview": True,
                "config": [
                    {"key": "cameraMode", "type": "select", "default": "auto"},
                    {"key": "showGroundLabels", "type": "checkbox", "default": "1"},
                ],
            },
        ],
        "errors": [],
        "blocked": [],
    }
    monkeypatch.setattr(plugin_mcp.plugins, "scan", lambda: fake_scan)
    monkeypatch.setattr(plugin_mcp.profiles, "current_settings", lambda: {"mode": "plugin:topology", "dream": True})

    # List all views (core + plugin)
    listed = json.loads(plugin_mcp.call_tool("list_views", {})["content"][0]["text"])
    assert listed["ok"] is True
    by_id = {v["id"]: v for v in listed["views"]}
    assert by_id["topology"]["kind"] == "core"
    assert by_id["topology"]["active"] is True
    assert by_id["rtl-sdr-airspace"]["kind"] == "plugin"

    # Filter by kind
    core_only = json.loads(plugin_mcp.call_tool("list_views", {"kind": "core"})["content"][0]["text"])
    assert [v["id"] for v in core_only["views"]] == ["topology"]

    # Update settings on a plugin view + activate + assign mosaic pane
    upd = json.loads(
        plugin_mcp.call_tool(
            "set_view_settings",
            {
                "id": "plugin:rtl-sdr-airspace",
                "values": {"showGroundLabels": False, "cameraMode": "overview"},
                "activate": True,
                "pane": 1,
                "theme": "ocean",
            },
        )["content"][0]["text"]
    )
    assert upd["ok"] is True
    assert upd["values"]["showGroundLabels"] == "0"
    assert upd["applied"]["mode"] == "plugin:rtl-sdr-airspace"
    assert upd["applied"]["theme"] == "ocean"
    assert upd["applied"]["viewAction"]["action"] == "set_mosaic_pane"
    assert upd["applied"]["viewAction"]["pane"] == 1

    # get_view_settings reflects live-patched values
    got = json.loads(plugin_mcp.call_tool("get_view_settings", {"id": "rtl-sdr-airspace"})["content"][0]["text"])
    assert got["ok"] is True
    assert got["view"]["liveValues"]["showGroundLabels"] == "0"
    assert got["view"]["effectiveValues"]["cameraMode"] == "overview"
    assert got["global"]["theme"] == "ocean"

    # trigger_view_action supports reset_camera, focus_aircraft, select_device, toggle_dream, roll_dice
    cam = json.loads(plugin_mcp.call_tool("trigger_view_action", {"action": "reset_camera"})["content"][0]["text"])
    assert cam["ok"] is True
    assert cam["applied"]["viewAction"]["action"] == "reset_camera"

    foc = json.loads(
        plugin_mcp.call_tool("trigger_view_action", {"action": "focus_aircraft", "target": "VOZ876"})["content"][0]["text"]
    )
    assert foc["ok"] is True
    assert foc["applied"]["plugins"]["rtl-sdr-airspace"]["focusAircraft"] == "VOZ876"
    assert foc["applied"]["plugins"]["rtl-sdr-airspace"]["cameraMode"] == "follow"

    sel = json.loads(
        plugin_mcp.call_tool("trigger_view_action", {"action": "select_device", "target": "192.168.1.10"})["content"][0]["text"]
    )
    assert sel["ok"] is True
    assert sel["applied"]["viewAction"] == {"action": "select_device", "target": "192.168.1.10"}

    drm = json.loads(
        plugin_mcp.call_tool("trigger_view_action", {"action": "toggle_dream", "enabled": False})["content"][0]["text"]
    )
    assert drm["ok"] is True
    assert drm["applied"]["dream"] is False


def test_set_airspace_controls_translates_feed_harmony_and_validates_camera_mode(tmp_path, monkeypatch):
    from service import rtlsdr_feed

    written_feeds: list[str] = []
    monkeypatch.setattr(rtlsdr_feed, "write_feed_mode", lambda m: written_feeds.append(m) or m)

    # mode="spectrum" translates to plugin knob feed="spectrum_fm" and persists collector mode
    res = json.loads(
        plugin_mcp.call_tool(
            "set_airspace_controls",
            {"mode": "spectrum", "harmony": "V", "cameraMode": "overview"},
        )["content"][0]["text"]
    )
    assert res["ok"] is True
    assert res["controls"]["feed"] == "spectrum_fm"
    assert "mode" not in res["controls"]
    assert res["controls"]["harmony"] == "V"
    assert res["controls"]["cameraMode"] == "overview"
    assert written_feeds == ["spectrum_fm"]

    # Explicit rfFeed="spectrum_ism" and friendly harmony alias translate cleanly
    res2 = json.loads(
        plugin_mcp.call_tool(
            "set_airspace_controls",
            {"rfFeed": "spectrum_ism", "harmony": "triadic"},
        )["content"][0]["text"]
    )
    assert res2["ok"] is True
    assert res2["controls"]["feed"] == "spectrum_ism"
    assert res2["controls"]["harmony"] == "T"
    assert written_feeds == ["spectrum_fm", "spectrum_ism"]

    for feed in ("spectrum_airband", "spectrum_fm", "spectrum_dab", "spectrum_tv", "spectrum_900"):
        res = plugin_mcp.call_tool("set_airspace_controls", {"rfFeed": feed})
        assert json.loads(res["content"][0]["text"])["controls"]["feed"] == feed
        assert written_feeds[-1] == feed
    assert plugin_mcp.call_tool("set_airspace_controls", {"rfFeed": "unknown"})["isError"]

    # Unsupported cameraMode="user" returns an explicit error instead of silently succeeding
    err = plugin_mcp.call_tool("set_airspace_controls", {"cameraMode": "user"})
    assert err["isError"] is True

    # Tight validation: NaN/out-of-range rangeKm, bad weatherOverride, overlong focusAircraft, non-bool flags
    assert plugin_mcp.call_tool("set_airspace_controls", {"rangeKm": float("nan")})["isError"] is True
    assert plugin_mcp.call_tool("set_airspace_controls", {"rangeKm": 10})["isError"] is True
    assert plugin_mcp.call_tool("set_airspace_controls", {"weatherOverride": "foggy"})["isError"] is True
    assert plugin_mcp.call_tool("set_airspace_controls", {"focusAircraft": "X" * 20})["isError"] is True
    assert plugin_mcp.call_tool("set_airspace_controls", {"showGroundLabels": "yes"})["isError"] is True
