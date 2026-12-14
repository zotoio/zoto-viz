"""Loopback MCP (Streamable HTTP JSON) for zoto-viz.

POST /mcp — JSON-RPC initialize / tools/list / tools/call.
GET  /mcp — short discovery payload.
CSRF is skipped on loopback. A non-loopback Host (insecure_lan) must send
Authorization: Bearer with the operator token. The token is not on GET responses.

Live tools (list_features, get_settings, set_settings, list_plugins, set_plugin,
set_view, set_agent, roll_dice) patch the open UI over the 1 Hz WebSocket ``live``
field. Also exposes LAN state, RF watch, plugin consent/draft, profiles,
memories, host data sources (RSS / HTTPS / local files / journal / kmsg), and Nest Device Access
cameras (OAuth / Pub/Sub / WebRTC). ``install_plugin_zip`` writes ``plugins/<id>.zip`` and unpacks into
``plugins/.runtime/<id>/``. ``publish_local_plugin`` writes
``~/.zoto-viz/plugins/local/<id>.zip`` and activates when the zip is safe.
Colliding ids remint. Neither tool ``git add`` / ``git commit``.
"""
from __future__ import annotations

import asyncio
import base64
import json
import math
import os
import shutil
import tempfile
import time
from pathlib import Path
from typing import Any

from aiohttp import web

from . import access
from . import agent
from . import live
from . import memory
from . import paths
from . import plugin_migration as pmg
from . import plugin_zip as pz
from . import plugin_local
from . import plugins
from . import profiles
from . import rtlsdr_feed

PROTOCOL = "2025-03-26"
SERVER_NAME = "zoto-viz-plugins"
SERVER_VERSION = "4"

# Read-only tools. Everything else writes or queues a live patch.
_READ_ONLY = frozenset({
    "list_features", "get_settings", "list_plugins", "get_state", "get_pack_perf",
    "get_traffic", "get_rf_watch", "list_profiles", "list_memories", "list_sources",
    "list_source_library",
    "list_plugin_instances", "get_sdm", "list_cameras", "get_logs",
    "get_airspace_state", "search_airspace_places", "list_views", "get_view_settings",
})
_DESTRUCTIVE = frozenset({
    "delete_memory", "delete_source", "delete_plugin_instance",
})
_NON_IDEMPOTENT = frozenset({"roll_dice", "add_memory"})


def _with_annotations(tool: dict[str, Any]) -> dict[str, Any]:
    name = str(tool.get("name") or "")
    return {
        **tool,
        "annotations": {
            "readOnlyHint": name in _READ_ONLY,
            "destructiveHint": name in _DESTRUCTIVE,
            "idempotentHint": name not in _NON_IDEMPOTENT,
            "openWorldHint": False,
        },
    }

PUBLISH_LOCAL_TOOL: dict[str, Any] = {
    "name": "publish_local_plugin",
    "description": (
        "Write a plugin that is not part of the git checkout. Use when experimenting "
        "without touching plugins/src. Pass exactly one of zip_b64, files "
        "(path → text, plugin.yml required), or description. Optional id, name, engine, "
        "base, overwrite, activate (default true). Writes ~/.zoto-viz/plugins/local/<id>.zip, "
        "unpacks it, and switches the open view when the zip is YAML-only or already consented. "
        "Code-bearing zips return consent-required — then consent_plugin and set_view. "
        "A taken id is reminted to <id>-2 unless overwrite updates that same local zip. "
        "Do not use this for a shipped tree (draft_plugin) or a contrib zip in the repo "
        "(install_plugin_zip). Does not git-add."
    ),
    "inputSchema": {
        "type": "object",
        "additionalProperties": False,
        "properties": {
            "zip_b64": {"type": "string", "description": "Base64-encoded plugin zip"},
            "files": {
                "type": "object",
                "additionalProperties": {"type": "string"},
                "description": "Plugin tree (plugin.yml required; optional visualisation.yml, frontend/, …)",
            },
            "description": {
                "type": "string",
                "description": "Natural-language brief, or a plugin.yml body starting with id:",
            },
            "yaml": {"type": "string", "description": "Lone plugin.yml body"},
            "id": {
                "type": "string",
                "description": (
                    "Preferred plugin id when minting from description. Slugged, then reminted "
                    "if that id is already in the catalog (unless overwrite updates that zip)."
                ),
            },
            "name": {"type": "string"},
            "engine": {
                "type": "string",
                "enum": [
                    "graph", "netpong", "invaders", "command", "frogger", "cpupong", "doom",
                    "waves", "orbits", "helix", "skyline", "pacman", "tetris", "portal", "carousel",
                ],
            },
            "base": {"type": "string", "description": "Graph wrap target when engine is graph"},
            "overwrite": {
                "type": "boolean",
                "default": False,
                "description": "Replace ~/.zoto-viz/plugins/local/<id>.zip when the sha256 differs",
            },
            "activate": {
                "type": "boolean",
                "default": True,
                "description": "Switch the open UI to plugin:<id> when the zip is safe",
            },
        },
    },
}

INSTALL_TOOL: dict[str, Any] = {
    "name": "install_plugin_zip",
    "description": (
        "Drop a contrib plugin zip into the checkout. Use when the operator wants "
        "plugins/<id>.zip (gitignored), not a shipped src tree and not a home-dir experiment. "
        "Pass {zip_b64}. overwrite replaces that same contrib zip when the sha256 differs. "
        "force writes even if plugins/src/<id>/ has uncommitted edits; it still will not "
        "replace a shipped src tree (the id is reminted to <id>-2). Returns path, id, and "
        "consent-required when TypeScript, Python, or GLSL needs consent_plugin before it runs. "
        "Do not git-add. For ~/.zoto-viz/plugins/local use publish_local_plugin."
    ),
    "inputSchema": {
        "type": "object",
        "additionalProperties": False,
        "required": ["zip_b64"],
        "properties": {
            "zip_b64": {"type": "string", "description": "Base64-encoded plugin zip"},
            "overwrite": {
                "type": "boolean",
                "default": False,
                "description": "Replace plugins/<id>.zip when the incoming sha256 differs",
            },
            "force": {
                "type": "boolean",
                "default": False,
                "description": (
                    "Write even when plugins/src/<id>/ has uncommitted changes. "
                    "Does not override a shipped src tree."
                ),
            },
            "mirror": {
                "type": "boolean",
                "default": False,
                "description": "Ignored. Catalog install does not copy into a home-dir plugin tree.",
            },
        },
    },
}

LIST_FEATURES_TOOL: dict[str, Any] = {
    "name": "list_features",
    "description": (
        "Map of every settable key and which tool writes it. Use when you do not yet know "
        "whether to call set_settings, set_view, set_plugin, or something else. No arguments. "
        "Returns theme/chrome/feed/anim enums (including graphFabric, graphSpace, graphLayout, "
        "backdrop), dice, and a how-to that names the tool for views, knobs, consent, sources, "
        "and LAN. Call this before inventing a settings key. Camera and microphone are absent on purpose."
    ),
    "inputSchema": {"type": "object", "additionalProperties": False, "properties": {}},
}

GET_SETTINGS_TOOL: dict[str, Any] = {
    "name": "get_settings",
    "description": (
        "Read the startup profile plus the queued live patch. Use when you need the last "
        "settings this server was asked to apply (theme, mode, anim, plugins, temper). "
        "No arguments. Returns profile, agent, live, settings, aiControl. This is not the "
        "live canvas: a queued mode can differ from the picture on screen until the open tab "
        "applies the patch. Do not treat it as proof a sky or view rendered."
    ),
    "inputSchema": {"type": "object", "additionalProperties": False, "properties": {}},
}

def _settings_schema() -> dict[str, Any]:
    anim_props: dict[str, Any] = {
        **{k: {"type": "boolean"} for k in live.ANIM_BOOL},
        **{k: {"type": "number", "minimum": b["min"], "maximum": b["max"]} for k, b in live.ANIM_NUM.items()},
        **{k: {"type": "string", "enum": list(v)} for k, v in live.ANIM_ENUM.items()},
        **{k: {"type": "string"} for k in live.ANIM_STR},
    }
    return {
        "type": "object",
        "additionalProperties": True,
        "properties": {
            "theme": {"type": "string", "enum": list(live.THEMES)},
            "dream": {"type": "boolean"},
            "mode": {"type": "string", "description": "Catalog view id, e.g. plugin:command"},
            "chrome": {"type": "string", "enum": list(live.CHROME)},
            "redact": {"type": "boolean"},
            "merge": {"type": "boolean"},
            "autoconsent": {
                "type": "boolean",
                "description": "Auto-grant source-review consent for shipped plugins/src and ~/.zoto-viz/plugins/local zips (not contrib zips).",
            },
            "sound": {
                "type": "boolean",
                "description": "Speaker output (plugin SFX, arcade, spoken replies). Starts off.",
            },
            "temper": {"type": "integer", "minimum": live.TEMPER_MIN, "maximum": live.TEMPER_MAX},
            "weather": {"type": "string", "enum": list(live.WEATHERS)},
            "control": {"type": "boolean", "description": "Server AI Control"},
            "model": {"type": "string", "description": "Ollama tag or Cursor SDK model id"},
            "shuffle": {"type": "boolean", "description": "One-shot dice roll (same as Settings → Dice roll now). Repeat uses dice.on + dice.periodMin."},
            "dice": {
                "type": "object",
                "additionalProperties": False,
                "properties": {
                    "on": {"type": "boolean", "description": "Header dice repeat switch"},
                    "periodMin": {"type": "integer", "minimum": 1, "maximum": 60, "description": "Minutes between automatic rolls while on"},
                    "include": {
                        "type": "object",
                        "additionalProperties": False,
                        "properties": {k: {"type": "boolean"} for k in live.DICE_INCLUDE},
                    },
                    "handoff": {"type": "boolean"},
                    "cycle": {"type": "boolean"},
                    "labelsMax": {"type": "number", "minimum": 8, "maximum": 120},
                    "sparksMax": {"type": "number", "minimum": 20, "maximum": 3000},
                    "sparkPeak": {"type": "number", "minimum": 1, "maximum": 80},
                    "mosaicMax": {"type": "string", "enum": list(live.DICE_MOSAIC_MAX)},
                    "feedDensityMax": {"type": "number", "minimum": 12, "maximum": 80},
                    "nodeTop": {"type": "number", "minimum": 8, "maximum": 80},
                },
            },
            "feed": {
                "type": "object",
                "additionalProperties": False,
                "properties": {
                    "on": {"type": "boolean"},
                    "source": {"type": "string", "enum": list(live.FEED_SRC)},
                    "layout": {"type": "string", "enum": list(live.FEED_LAY)},
                    "scope": {"type": "string", "enum": list(live.FEED_SCOPE)},
                    "modulate": {"type": "boolean"},
                    "includeSources": {"type": "boolean"},
                    "density": {"type": "number", "minimum": 12, "maximum": 80},
                    "textSize": {"type": "number", "minimum": 10, "maximum": 20},
                },
            },
            "show": {
                "type": "object",
                "additionalProperties": False,
                "properties": {k: {"type": "boolean"} for k in live.SHOW_KEYS},
            },
            "filters": {
                "type": "object",
                "additionalProperties": False,
                "properties": {k: {"type": "string"} for k in ("allowNames", "blockNames", "allowNets", "blockNets")},
            },
            "anim": {"type": "object", "additionalProperties": True, "properties": anim_props},
            "modeOptions": {"type": "object", "additionalProperties": {"type": "object"}},
            "arcade": {"type": "object", "additionalProperties": {"type": "string"}},
            "plugins": {"type": "object", "additionalProperties": {"type": "object"}},
            "agent": {
                "type": "object",
                "additionalProperties": False,
                "properties": {
                    "clear": {"type": "boolean"},
                    "shader": {"type": "string"},
                    "shaderPhoto": {"type": "string"},
                    "decos": {"type": "array"},
                },
            },
        },
    }


SET_SETTINGS_TOOL: dict[str, Any] = {
    "name": "set_settings",
    "description": (
        "Patch the open monitor. Use for theme, motion, mosaic, sky, feed, dice repeat, sound, "
        "and agent look — not for switching a view (set_view) or one plugin's knobs (set_plugin). "
        "Pass only whitelist keys from list_features: theme, dream, mode, chrome, redact, merge, "
        "autoconsent, sound (speakers; starts off), feed, show, filters, anim, modeOptions, arcade, "
        "plugins, agent {clear, shader, shaderPhoto, decos}, dice {on, periodMin, include}, shuffle, "
        "temper, weather, control, model. anim.audioNodes true follows the mic beat; false keeps "
        "graph motion eased. anim.skyAudio false unless a pulse fade is intended. Do not write "
        "uBright. Camera and microphone are operator-only and are rejected. Queues a live patch; "
        "wait about a second, then look at the open UI."
    ),
    "inputSchema": _settings_schema(),
}

LIST_PLUGINS_TOOL: dict[str, Any] = {
    "name": "list_plugins",
    "description": (
        "List views the header menu can show. Use before set_view or set_plugin, and whenever "
        "the view dropdown is empty. Omit id for every row; pass a bare id (topology, not "
        "plugin:topology) for one. Each row has mode (pass that string to set_view), knobs "
        "(keys for set_plugin), and saved values. Also returns errors and blocked. plugins:[] "
        "plus an errors entry means the catalog scan refused the menu (often two plugin "
        "directories whose names slug to the same id). Values are the startup profile, not "
        "unsaved live knob edits."
    ),
    "inputSchema": {
        "type": "object",
        "additionalProperties": False,
        "properties": {
            "id": {"type": "string", "description": "Optional plugin id to return only that row"},
        },
    },
}

SET_PLUGIN_TOOL: dict[str, Any] = {
    "name": "set_plugin",
    "description": (
        "Set one view's knobs. Use after list_plugins shows that id's knob keys. "
        "Pass {id, values}. id is bare (cypher-cic, not plugin:cypher-cic). values is an object "
        "of knob key → string; booleans are \"1\" or \"0\". Unknown keys error. The reserved "
        "prompt key is the AI Dynamic brief for that view. Also queues modeOptions for "
        "plugin:<id>. Does not switch the view — call set_view for that. Does not consent code."
    ),
    "inputSchema": {
        "type": "object",
        "additionalProperties": False,
        "required": ["id", "values"],
        "properties": {
            "id": {"type": "string", "description": "Plugin id (not plugin: prefix)"},
            "values": {
                "type": "object",
                "additionalProperties": {"type": "string"},
                "description": "Knob key → string value (booleans as 0/1)",
            },
        },
    },
}

SET_VIEW_TOOL: dict[str, Any] = {
    "name": "set_view",
    "description": (
        "Switch the open monitor's VIEW. Use when the user wants a different picture. "
        "Pass {mode} copied from list_plugins (the mode field), e.g. plugin:topology or "
        "plugin:fluid-dyn. Do not invent ids and do not strip or add plugin: yourself if "
        "list_plugins already returned mode. Queues a live patch the open tab applies within "
        "about a second; a tab that loaded while the catalog was empty must be reloaded. "
        "get_settings showing the mode is not proof the canvas changed. Sky stays near-black "
        "(about 5,10,22) until consent_plugin if the pack has TypeScript or GLSL."
    ),
    "inputSchema": {
        "type": "object",
        "additionalProperties": False,
        "required": ["mode"],
        "properties": {"mode": {"type": "string"}},
    },
}

SET_AGENT_TOOL: dict[str, Any] = {
    "name": "set_agent",
    "description": (
        "Set the in-monitor agent's temper, weather, or AI Control. Use for the chat agent "
        "inside zoto-viz, not for theme or view. Pass any of temper (integer 0–100), "
        "weather (hush, drift, pulse, or storm), control (boolean). temper also scales "
        "Ollama temperature. weather is how often AI Dynamic rebuilds. control must be on "
        "before draft_plugin can write plugins/src. Empty arguments error."
    ),
    "inputSchema": {
        "type": "object",
        "additionalProperties": False,
        "properties": {
            "temper": {"type": "integer", "minimum": 0, "maximum": 100},
            "weather": {"type": "string", "enum": ["hush", "drift", "pulse", "storm"]},
            "control": {"type": "boolean"},
        },
    },
}

ROLL_DICE_TOOL: dict[str, Any] = {
    "name": "roll_dice",
    "description": (
        "Roll the dice once. Use for a single reshuffle of the groups left on in Settings → Dice "
        "(theme, view, mosaic, feed, motion, physics, knobs by default). No arguments. "
        "Does not flip the header repeat switch — that is set_settings {dice:{on, periodMin}}. "
        "Chrome, camera, and microphone stay. Filters and prompts stay. Does not start a chat turn."
    ),
    "inputSchema": {"type": "object", "additionalProperties": False, "properties": {}},
}

GET_STATE_TOOL: dict[str, Any] = {
    "name": "get_state",
    "description": (
        "Read the live LAN snapshot. Use when you need devices, services, or radio "
        "as the monitor sees them now. Flow rows are left out; use get_traffic for "
        "packets on one address or a group. No arguments. Device and radio fields "
        "match GET /api/state, reused from the 1 Hz snapshot. Fails if this MCP call "
        "has no monitor process attached. Not a settings read — use get_settings for theme and view."
    ),
    "inputSchema": {"type": "object", "additionalProperties": False, "properties": {}},
}

GET_PACK_PERF_TOOL: dict[str, Any] = {
    "name": "get_pack_perf",
    "description": (
        "Read the latest pack frame timings the browser posted. Use when a view is slow "
        "or you need pack-level frame numbers, not the HUD fps. No arguments. The page "
        "must have been loaded with ?packPerf=1 or localStorage zoto-viz.packPerf=1 (set before "
        "load or from another tab) or the buffer stays empty. Does not change settings."
    ),
    "inputSchema": {"type": "object", "additionalProperties": False, "properties": {}},
}

GET_TRAFFIC_TOOL: dict[str, Any] = {
    "name": "get_traffic",
    "description": (
        "Read recent packets. Use after get_state when you need flows for one address or a group. "
        "Pass ip: a host address, @lan, @internet, @any, or a comma list. Optional peer and "
        "since (unix seconds). Unknown ip returns an error. Does not change capture."
    ),
    "inputSchema": {
        "type": "object",
        "additionalProperties": False,
        "required": ["ip"],
        "properties": {
            "ip": {"type": "string"},
            "peer": {"type": "string"},
            "since": {"type": "number"},
        },
    },
}

GET_RF_WATCH_TOOL: dict[str, Any] = {
    "name": "get_rf_watch",
    "description": (
        "Read the Wi-Fi watch list. Use before set_rf_watch, or to see the channel plan and "
        "current tune. No arguments. Returns ssids, dwell, rotate, and what the radio is doing."
    ),
    "inputSchema": {"type": "object", "additionalProperties": False, "properties": {}},
}

SET_RF_WATCH_TOOL: dict[str, Any] = {
    "name": "set_rf_watch",
    "description": (
        "Replace the Wi-Fi SSID watch list. Use when Air SSIDs should follow specific names. "
        "Pass ssids (string list or comma-separated), and optionally other (boolean), dwell "
        "(seconds), rotate (boolean). At least one of those keys is required. Persists and "
        "rewrites the hopper plan. Read first with get_rf_watch."
    ),
    "inputSchema": {
        "type": "object",
        "additionalProperties": False,
        "properties": {
            "ssids": {"description": "String list or comma-separated names"},
            "other": {"type": "boolean"},
            "dwell": {"type": "number"},
            "rotate": {"type": "boolean"},
        },
    },
}

CONSENT_PLUGIN_TOOL: dict[str, Any] = {
    "name": "consent_plugin",
    "description": (
        "Allow one plugin's TypeScript, Python, or GLSL to run. Use after you change "
        "frontend/, backend/, datasource/, or sky/, or when a plugin sky stays near-black "
        "(about 5,10,22). Pass {id, kind}. id is bare. kind authored means you wrote it; "
        "reviewed means you only read the source. Then set_view. YAML-only plugins return "
        "needed:false. A hash change invalidates the old stamp — consent again. "
        "autoconsent via set_settings covers shipped src and local zips only, not contrib zips."
    ),
    "inputSchema": {
        "type": "object",
        "additionalProperties": False,
        "required": ["id", "kind"],
        "properties": {
            "id": {"type": "string"},
            "kind": {"type": "string", "enum": ["reviewed", "authored"]},
        },
    },
}

DRAFT_PLUGIN_TOOL: dict[str, Any] = {
    "name": "draft_plugin",
    "description": (
        "Validate a shipped plugin tree, and optionally write it. Use when the plugin belongs "
        "in plugins/src/<id>/ (the git catalog). Pass files (relative path → text, plugin.yml "
        "required) or legacy yaml. install true writes the tree only when AI Control is already "
        "on (set_agent {control:true}); otherwise it validates and does not write. Never packs "
        "a zip and does not git-add. For a home-dir experiment use publish_local_plugin."
    ),
    "inputSchema": {
        "type": "object",
        "additionalProperties": False,
        "properties": {
            "files": {"type": "object", "additionalProperties": {"type": "string"}},
            "yaml": {"type": "string", "description": "Legacy lone plugin.yml body"},
            "install": {"type": "boolean", "default": False},
        },
    },
}

LIST_PROFILES_TOOL: dict[str, Any] = {
    "name": "list_profiles",
    "description": (
        "List saved UI profiles. Use before apply_profile. No arguments. "
        "Each row has id, label, shipped, and whether it is the default. "
        "Does not change the open view."
    ),
    "inputSchema": {"type": "object", "additionalProperties": False, "properties": {}},
}

APPLY_PROFILE_TOOL: dict[str, Any] = {
    "name": "apply_profile",
    "description": (
        "Load a saved profile onto the open UI. Use when the user names a profile from "
        "list_profiles. Pass {id}. Same whitelist as set_settings, so camera and microphone "
        "in a profile are dropped. Unknown id errors. Queues a live patch; wait, then look "
        "at the canvas. Does not set the profile as the startup default."
    ),
    "inputSchema": {
        "type": "object",
        "additionalProperties": False,
        "required": ["id"],
        "properties": {"id": {"type": "string"}},
    },
}

LIST_MEMORIES_TOOL: dict[str, Any] = {
    "name": "list_memories",
    "description": (
        "List curated memories the in-monitor chat agent sees on later turns. "
        "Use before add_memory or delete_memory. No arguments. Returns memories "
        "with id and text. Not LAN state and not the view prompt (that is set_plugin prompt)."
    ),
    "inputSchema": {"type": "object", "additionalProperties": False, "properties": {}},
}

ADD_MEMORY_TOOL: dict[str, Any] = {
    "name": "add_memory",
    "description": (
        "Store one memory for later in-monitor chat turns. Use when the user asks to remember "
        "a fact. Pass {text}. Empty text errors. Returns the new row and the full list. "
        "Each call adds another row; it does not update by id."
    ),
    "inputSchema": {
        "type": "object",
        "additionalProperties": False,
        "required": ["text"],
        "properties": {"text": {"type": "string"}},
    },
}

LIST_SOURCE_LIBRARY_TOOL: dict[str, Any] = {
    "name": "list_source_library",
    "description": (
        "List third-party datasource recipes that are not polled yet. Use when a plugin or "
        "view should consume a public feed (weather, quakes, news, prices) instead of inventing "
        "a URL. No arguments. Returns id, label, vendor, type, hint, and extends. "
        "Then set_source {library: id} or {library: [id, id], feed: true} to combine and enable. "
        "Plugins name the same ids under visualisation.yml datasource.library."
    ),
    "inputSchema": {"type": "object", "additionalProperties": False, "properties": {}},
}

LIST_SOURCES_TOOL: dict[str, Any] = {
    "name": "list_sources",
    "description": (
        "List host headline sources. Use before set_source or delete_source. No arguments. "
        "Returns the registry in ~/.zoto-viz/sources.yml plus the last poll. Kinds: rss, http, "
        "file, journal, kmsg. Headlines also appear on GET /api/state. feed:true on a source "
        "is what puts it on the on-screen ticker (set_settings feed.on still has to be true)."
    ),
    "inputSchema": {"type": "object", "additionalProperties": False, "properties": {}},
}

SET_SOURCE_TOOL: dict[str, Any] = {
    "name": "set_source",
    "description": (
        "Create or update headline sources. Use after list_sources, or pass library from "
        "list_source_library to add a third-party feed. library is one id or a list to combine "
        "(usgs-quakes, bbc-news). interval, feed, url, and fields overlay every chosen recipe. "
        "Otherwise pass type rss, http, file, journal, or kmsg. rss/http need a public https url. "
        "file needs a path under the home directory. journal is journalctl --user. "
        "kmsg reads /dev/kmsg. Same id updates that row. Library rows stay off the ticker "
        "until feed is true."
    ),
    "inputSchema": {
        "type": "object",
        "additionalProperties": False,
        "properties": {
            "id": {"type": "string"},
            "library": {
                "description": "Source-library id, or a list of ids to combine. See list_source_library.",
                "oneOf": [
                    {"type": "string"},
                    {"type": "array", "items": {"type": "string"}},
                ],
            },
            "type": {"type": "string", "enum": ["rss", "http", "file", "journal", "kmsg"]},
            "label": {"type": "string"},
            "url": {"type": "string", "description": "Public HTTPS URL for rss / http"},
            "path": {"type": "string", "description": "Local file under $HOME or ~/.zoto-viz"},
            "unit": {"type": "string", "description": "Optional systemd user unit for type=journal"},
            "interval": {"type": "number", "minimum": 15, "maximum": 86400},
            "enabled": {"type": "boolean"},
            "feed": {"type": "boolean", "description": "Show headlines on the live feed ticker"},
            "fields": {
                "type": "object",
                "additionalProperties": {"type": ["string", "number"]},
                "description": "JSON field map for type=http (list, title, caption, image, link, filter, expand)",
            },
        },
    },
}

LIST_PLUGIN_INSTANCES_TOOL: dict[str, Any] = {
    "name": "list_plugin_instances",
    "description": (
        "List extra catalog rows that reuse a shipped plugin. Use before set_plugin_instance. "
        "No arguments. Each row is plugin + instance id with a source and field picks "
        "(~/.zoto-viz/plugin-instances.yml). The view id on screen is plugin:<plugin>:<id>. "
        "Does not copy the plugin tree."
    ),
    "inputSchema": {"type": "object", "additionalProperties": False, "properties": {}},
}

SET_PLUGIN_INSTANCE_TOOL: dict[str, Any] = {
    "name": "set_plugin_instance",
    "description": (
        "Add or update an extra row on a shipped plugin. Use when one pack should appear twice "
        "with a different source (carousel, hn-rain, hn-term), not when you need a new plugin. "
        "Pass plugin (bare catalog id) and id (instance slug). Optional name, hint, source, "
        "title, caption, image, link, filter become that row's defaults. Open it with set_view "
        "{mode:\"plugin:<plugin>:<id>\"}. Does not duplicate files. Shipped rows stay if you "
        "only meant to change knobs — that is set_plugin."
    ),
    "inputSchema": {
        "type": "object",
        "additionalProperties": False,
        "required": ["plugin", "id"],
        "properties": {
            "plugin": {"type": "string"},
            "id": {"type": "string"},
            "name": {"type": "string"},
            "hint": {"type": "string"},
            "source": {"type": "string"},
            "title": {"type": "string"},
            "caption": {"type": "string"},
            "image": {"type": "string"},
            "link": {"type": "string"},
            "filter": {"type": "string"},
        },
    },
}

DELETE_PLUGIN_INSTANCE_TOOL: dict[str, Any] = {
    "name": "delete_plugin_instance",
    "description": (
        "Remove one operator-added plugin instance. Use after list_plugin_instances. "
        "Pass {plugin, id}. Shipped instances that came with the pack stay. "
        "Does not delete the plugin tree or a headline source."
    ),
    "inputSchema": {
        "type": "object",
        "additionalProperties": False,
        "required": ["plugin", "id"],
        "properties": {
            "plugin": {"type": "string"},
            "id": {"type": "string"},
        },
    },
}

DELETE_SOURCE_TOOL: dict[str, Any] = {
    "name": "delete_source",
    "description": (
        "Remove one headline source from ~/.zoto-viz/sources.yml. Use after list_sources, "
        "when that feed should stop polling. Pass {id}. Unknown id errors. Does not delete "
        "a plugin, a plugin instance, or the on-screen feed toggle (that is set_settings)."
    ),
    "inputSchema": {
        "type": "object",
        "additionalProperties": False,
        "required": ["id"],
        "properties": {"id": {"type": "string"}},
    },
}

GET_SDM_TOOL: dict[str, Any] = {
    "name": "get_sdm",
    "description": (
        "Read Nest Device Access status without secrets. Use before set_sdm or list_cameras. "
        "No arguments. Returns the PCM URL, linked flag, devices, and recent Pub/Sub events. "
        "Config file is ~/.zoto-viz/sdm.yml. linked false means set_sdm still needs a code."
    ),
    "inputSchema": {"type": "object", "additionalProperties": False, "properties": {}},
}

LIST_CAMERAS_TOOL: dict[str, Any] = {
    "name": "list_cameras",
    "description": (
        "List Nest cameras and doorbells from the last devices poll. Use when the user asks "
        "what cameras are linked. No arguments. Empty devices with linked false means OAuth "
        "is not finished — get_sdm then set_sdm. Does not start a live stream."
    ),
    "inputSchema": {"type": "object", "additionalProperties": False, "properties": {}},
}

SET_SDM_TOOL: dict[str, Any] = {
    "name": "set_sdm",
    "description": (
        "Save Nest Device Access config and/or queue an OAuth code. Use after get_sdm shows "
        "what is missing. Pass any of enterprise_id (Device Access project UUID, not the GCP "
        "project id), gcp_project, client_id, client_secret, redirect_uri, topic, subscription, "
        "code. client_id and client_secret must be a Web OAuth client whose redirect is "
        "https://www.google.com. Pass code only after the PCM page redirects to "
        "google.com?code=... Secrets stay in ~/.zoto-viz/sdm.yml and are not echoed back."
    ),
    "inputSchema": {
        "type": "object",
        "additionalProperties": False,
        "properties": {
            "enterprise_id": {"type": "string", "description": "Device Access project UUID"},
            "gcp_project": {"type": "string"},
            "client_id": {"type": "string"},
            "client_secret": {"type": "string"},
            "redirect_uri": {"type": "string"},
            "topic": {"type": "string"},
            "subscription": {"type": "string"},
            "code": {"type": "string", "description": "PCM OAuth authorization code"},
        },
    },
}

GET_LOGS_TOOL: dict[str, Any] = {
    "name": "get_logs",
    "description": (
        "Read the monitor's in-process log ring. Use when a view is black, a plugin failed "
        "to load, or the catalog looks wrong and list_plugins errors are not enough. "
        "Pass {after: seq} to fetch lines newer than that seq, or omit after for the buffer. "
        "Returns {seq, lines:[{seq, t, text}]}. Same data as GET /api/logs. "
        "Does not include packet payloads."
    ),
    "inputSchema": {
        "type": "object",
        "additionalProperties": False,
        "properties": {
            "after": {
                "type": "integer",
                "minimum": 0,
                "description": "Return lines with seq greater than this. Omit for the whole ring.",
            },
        },
    },
}

DELETE_MEMORY_TOOL: dict[str, Any] = {
    "name": "delete_memory",
    "description": (
        "Delete curated chat memories. Use after list_memories, when the user wants one "
        "fact or the whole list gone. Pass {id} to remove that row. Omit id to clear every "
        "memory. Returns the list that remains. Does not touch the view prompt or LAN state."
    ),
    "inputSchema": {
        "type": "object",
        "additionalProperties": False,
        "properties": {"id": {"type": "string"}},
    },
}

GET_AIRSPACE_STATE_TOOL: dict[str, Any] = {
    "name": "get_airspace_state",
    "description": (
        "Read live RTL-SDR Airspace state, active receiver source (local RTL-SDR vs virtual web ADS-B), "
        "coordinates, place name, tracked aircraft, quick presets, and current knob settings. "
        "Use before set_airspace_location or set_airspace_controls to inspect active traffic, "
        "camera mode, focused aircraft, label toggles, weather override, and radar range."
    ),
    "inputSchema": {"type": "object", "additionalProperties": False, "properties": {}},
}

SEARCH_AIRSPACE_PLACES_TOOL: dict[str, Any] = {
    "name": "search_airspace_places",
    "description": (
        "Geocode a city, airport, landmark, or 'lat, lon' coordinate pair for RTL-SDR Airspace "
        "virtual ADS-B location selection. Use when the user asks to fly over or monitor aircraft "
        "near a named place before calling set_airspace_location. Backed by cached Nominatim search "
        "plus built-in world aviation presets so it works smoothly even offline."
    ),
    "inputSchema": {
        "type": "object",
        "additionalProperties": False,
        "required": ["query"],
        "properties": {
            "query": {"type": "string", "description": "Place name, airport code, or 'lat, lon'"},
            "limit": {"type": "integer", "minimum": 1, "maximum": 12, "default": 6},
        },
    },
}

SET_AIRSPACE_LOCATION_TOOL: dict[str, Any] = {
    "name": "set_airspace_location",
    "description": (
        "Switch RTL-SDR Airspace between local RTL-SDR dongle mode and Virtual ADS-B Location mode "
        "with live public web ADS-B traffic (adsb.lol / airplanes.live / OpenSky with localized fallback). "
        "Use with source ('local' or 'virtual') plus either query (geocoded place name or 'lat, lon') "
        "or explicit lat and lon. Automatically updates satellite Earth tiles, terrain elevation, "
        "Open-Meteo weather sky lighting, and ground town labels on stalks."
    ),
    "inputSchema": {
        "type": "object",
        "additionalProperties": False,
        "properties": {
            "source": {"type": "string", "enum": ["local", "virtual"]},
            "query": {"type": "string", "description": "Place name or 'lat, lon' to resolve and activate"},
            "lat": {"type": "number", "minimum": -85, "maximum": 85},
            "lon": {"type": "number", "minimum": -180, "maximum": 180},
            "name": {"type": "string", "description": "Display name for the virtual location"},
            "rangeNm": {"type": "number", "minimum": 10, "maximum": 150},
            "activate": {"type": "boolean", "default": False, "description": "Also switch the open view to plugin:rtl-sdr-airspace"},
        },
    },
}

SET_AIRSPACE_CONTROLS_TOOL: dict[str, Any] = {
    "name": "set_airspace_controls",
    "description": (
        "Configure RTL-SDR Airspace view controls live over the monitor WebSocket patch stream. "
        "Use to change rfFeed / mode (ADS-B, Voice Ribbon/airband, Carrier Skyline/FM, ISM, Prism Choir/Band III, Afterglow Range/TV, Pulse Loom/900), "
        "cameraMode (auto, overview, follow), "
        "focusAircraft (callsign or ICAO, empty string to clear), showGroundLabels (town names on stalks), "
        "showAircraftLabels (per-aircraft live telemetry tags), weatherOverride, rangeKm (25-150), "
        "reducedMotion, harmony (Matsuda palette X, V, Y, T, L), dream camera drift, feed ticker overlay, "
        "or optionally switch virtual location."
    ),
    "inputSchema": {
        "type": "object",
        "additionalProperties": False,
        "properties": {
            "mode": {
                "type": "string",
                "enum": [*rtlsdr_feed.FEEDS, "spectrum"],
                "description": "RF display mode ('adsb' or spectrum sweep; 'spectrum' selects 'spectrum_fm')",
            },
            "rfFeed": {
                "type": "string",
                "enum": list(rtlsdr_feed.FEEDS),
                "description": "Explicit plugin RF feed. Spectrum modes use local rtl_power or a labeled demo.",
            },
            "cameraMode": {"type": "string", "enum": ["auto", "overview", "follow"]},
            "focusAircraft": {"type": "string", "description": "Callsign or ICAO to follow; empty string clears focus"},
            "showGroundLabels": {"type": "boolean", "description": "Show or hide ground town names on stalks"},
            "showAircraftLabels": {"type": "boolean", "description": "Show or hide per-aircraft live telemetry callout cards"},
            "weatherOverride": {
                "type": "string",
                "enum": ["live", "clear-day", "sunset", "overcast", "storm", "night"],
            },
            "rangeKm": {"type": "number", "minimum": 25, "maximum": 150},
            "reducedMotion": {"type": "boolean"},
            "harmony": {
                "type": "string",
                "enum": ["X", "V", "Y", "T", "L"],
                "description": "Matsuda colour harmony template (X, V, Y, T, or L)",
            },
            "dream": {"type": "boolean", "description": "Enable or disable Dream camera drift"},
            "feed": {"type": "boolean", "description": "Show or hide the ticker/feed overlay"},
            "activate": {"type": "boolean", "default": False, "description": "Switch the active monitor view to plugin:rtl-sdr-airspace"},
            "source": {"type": "string", "enum": ["local", "virtual"]},
            "query": {"type": "string", "description": "Optional place search query to move virtual ADS-B location"},
            "lat": {"type": "number", "minimum": -85, "maximum": 85},
            "lon": {"type": "number", "minimum": -180, "maximum": 180},
            "name": {"type": "string"},
        },
    },
}

LIST_VIEWS_TOOL: dict[str, Any] = {
    "name": "list_views",
    "description": (
        "List all available core and plugin views in zoto-viz along with active mode, mosaic layout "
        "panes, engine classification (core vs plugin), consent state, full typed settings knob schemas, "
        "and both saved and live-patched effective values. Use to discover any view id, mode string, "
        "or editable setting before calling get_view_settings, set_view_settings, or trigger_view_action."
    ),
    "inputSchema": {
        "type": "object",
        "additionalProperties": False,
        "properties": {
            "id": {"type": "string", "description": "Optional view id or plugin:<id> mode to return a single row"},
            "kind": {"type": "string", "enum": ["all", "core", "plugin"], "default": "all"},
            "engine": {"type": "string", "description": "Optional engine filter (e.g. graph, doom, netpong)"},
        },
    },
}

GET_VIEW_SETTINGS_TOOL: dict[str, Any] = {
    "name": "get_view_settings",
    "description": (
        "Read the complete settings schema, saved profile values, live-patched overrides, and global "
        "host view parameters (theme, dream, show filters, feed, mosaic tiles) for any core or plugin view. "
        "Use with an id or mode (e.g. 'topology', 'plugin:topology', 'rtl-sdr-airspace', 'koi-pond'), "
        "or omit both to inspect the currently active view."
    ),
    "inputSchema": {
        "type": "object",
        "additionalProperties": False,
        "properties": {
            "id": {"type": "string", "description": "Bare view id (e.g. topology, rtl-sdr-airspace)"},
            "mode": {"type": "string", "description": "Full view mode string (e.g. plugin:topology)"},
        },
    },
}

SET_VIEW_SETTINGS_TOOL: dict[str, Any] = {
    "name": "set_view_settings",
    "description": (
        "Update live settings and view-specific knobs for any core or plugin view in zoto-viz. "
        "Use with id or mode (defaults to the active view) and values (knob key -> string, boolean, "
        "or number, auto-coerced to knob strings). Optionally pass activate:true to switch the main "
        "view, pane (0-15) to place the view into a specific mosaic tile, or global theme, dream, "
        "show, anim, feed, mosaic, and mosaicTiles overrides."
    ),
    "inputSchema": {
        "type": "object",
        "additionalProperties": False,
        "properties": {
            "id": {"type": "string", "description": "Bare view id (e.g. topology, rtl-sdr-airspace, koi-pond)"},
            "mode": {"type": "string", "description": "Full view mode string (e.g. plugin:topology)"},
            "values": {
                "type": "object",
                "description": "View knob key -> string, boolean, or number value",
            },
            "activate": {"type": "boolean", "default": False, "description": "Switch the active monitor view to this view"},
            "pane": {"type": "integer", "minimum": 0, "maximum": 15, "description": "Optional mosaic tile index to assign this view"},
            "theme": {"type": "string"},
            "dream": {"type": "boolean"},
            "show": {"type": "object"},
            "anim": {"type": "object"},
            "feed": {"type": "object"},
            "arcade": {"type": "object"},
            "mosaic": {"type": "string", "enum": ["off", "4", "6", "8", "16"]},
            "mosaicTiles": {"type": "array", "items": {"type": "string"}},
        },
    },
}

TRIGGER_VIEW_ACTION_TOOL: dict[str, Any] = {
    "name": "trigger_view_action",
    "description": (
        "Trigger a live interactive action on the open monitor's active view, mosaic layout, or "
        "RTL-SDR Airspace camera. Use for reset_camera (restore overview/default framing), "
        "focus_aircraft (target a callsign/ICAO in rtl-sdr-airspace), select_device (focus an IP in "
        "graph views), set_mosaic_pane (swap one tile by index), toggle_dream, roll_dice, or reload_plugins."
    ),
    "inputSchema": {
        "type": "object",
        "additionalProperties": False,
        "required": ["action"],
        "properties": {
            "action": {
                "type": "string",
                "enum": [
                    "reset_camera",
                    "focus_aircraft",
                    "select_device",
                    "set_mosaic_pane",
                    "toggle_dream",
                    "roll_dice",
                    "reload_plugins",
                ],
            },
            "target": {"type": "string", "description": "Callsign/ICAO for focus_aircraft or IP for select_device (empty clears)"},
            "pane": {"type": "integer", "minimum": 0, "maximum": 15, "description": "Mosaic tile index for set_mosaic_pane"},
            "mode": {"type": "string", "description": "View mode or bare id for set_mosaic_pane"},
            "enabled": {"type": "boolean", "description": "Explicit boolean state for toggle_dream"},
        },
    },
}


def active_tools() -> list[dict[str, Any]]:
    return [_with_annotations(tool) for tool in (
        LIST_FEATURES_TOOL,
        GET_SETTINGS_TOOL,
        SET_SETTINGS_TOOL,
        LIST_PLUGINS_TOOL,
        SET_PLUGIN_TOOL,
        SET_VIEW_TOOL,
        LIST_VIEWS_TOOL,
        GET_VIEW_SETTINGS_TOOL,
        SET_VIEW_SETTINGS_TOOL,
        TRIGGER_VIEW_ACTION_TOOL,
        GET_AIRSPACE_STATE_TOOL,
        SEARCH_AIRSPACE_PLACES_TOOL,
        SET_AIRSPACE_LOCATION_TOOL,
        SET_AIRSPACE_CONTROLS_TOOL,
        SET_AGENT_TOOL,
        ROLL_DICE_TOOL,
        GET_STATE_TOOL,
        GET_PACK_PERF_TOOL,
        GET_TRAFFIC_TOOL,
        GET_RF_WATCH_TOOL,
        SET_RF_WATCH_TOOL,
        CONSENT_PLUGIN_TOOL,
        DRAFT_PLUGIN_TOOL,
        LIST_PROFILES_TOOL,
        APPLY_PROFILE_TOOL,
        LIST_MEMORIES_TOOL,
        ADD_MEMORY_TOOL,
        DELETE_MEMORY_TOOL,
        LIST_SOURCES_TOOL,
        LIST_SOURCE_LIBRARY_TOOL,
        SET_SOURCE_TOOL,
        DELETE_SOURCE_TOOL,
        LIST_PLUGIN_INSTANCES_TOOL,
        SET_PLUGIN_INSTANCE_TOOL,
        DELETE_PLUGIN_INSTANCE_TOOL,
        GET_SDM_TOOL,
        LIST_CAMERAS_TOOL,
        SET_SDM_TOOL,
        GET_LOGS_TOOL,
        INSTALL_TOOL,
        PUBLISH_LOCAL_TOOL,
    )]


# tests and GET /mcp historically imported TOOLS
TOOLS: list[dict[str, Any]] = active_tools()


def _ok(rid: Any, result: Any) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": rid, "result": result}


def _err(rid: Any, code: int, message: str) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": rid, "error": {"code": code, "message": message}}


def _tool_text(payload: dict[str, Any], *, is_error: bool = False) -> dict[str, Any]:
    return {
        "content": [{"type": "text", "text": json.dumps(payload, ensure_ascii=False)}],
        "structuredContent": payload,
        "isError": is_error,
    }


def decode_zip_b64(blob: str) -> bytes:
    s = "".join(str(blob or "").split())
    if s.lower().startswith("data:") and "," in s:
        s = s.split(",", 1)[1]
    try:
        return base64.b64decode(s, validate=True)
    except Exception as e:
        raise ValueError("zip_b64 is not valid base64") from e


def install_catalog_zip(
    raw: bytes,
    *,
    overwrite: bool = False,
    force: bool = False,
    zip_display_name: str | None = None,
) -> dict[str, Any]:
    """Validate, write ``plugins/<id>.zip``, unpack. Never git-add or git-commit."""
    tmp_path: Path | None = None
    fd, tmp_name = tempfile.mkstemp(prefix="zoto-plugin.", suffix=".zip")
    os.close(fd)
    tmp_path = Path(tmp_name)
    try:
        tmp_path.write_bytes(raw)
        from . import pack_safe_zip as psz

        try:
            pack_read = psz.read_pack_zip(tmp_path)
        except ValueError as e:
            return plugin_local._zip_blocked_result(e, zip_display_name=zip_display_name, zip_path=tmp_path)
        doc = plugins.validate_doc(pack_read.manifest)
        pid = str(doc["id"])
        dest = paths.plugin_zips_dir() / f"{pid}.zip"
        pack_read, doc, dest, reminted_from = plugin_local.remint_pack_read(
            pack_read,
            dest,
            overwrite=overwrite,
            incoming_sha=pz.plugin_sha256(tmp_path),
        )
        pid = str(doc["id"])
        if reminted_from:
            tmp_path.write_bytes(plugin_local.zip_bytes_from_staged(pack_read))
        runtime = paths.plugin_runtime_dir() / pid
        incoming = pz.plugin_sha256(tmp_path)
        if dest.is_file() and pz.plugin_sha256(dest) == incoming and not force:
            unpacked = pz.unpack_zip(dest, runtime)
            info = _install_result(doc, dest, unpacked, wrote=False)
            if reminted_from:
                info["remintedFrom"] = reminted_from
            _refresh_plugin_python(info)
            return info
        dirty = pmg.dirty_tree_paths(pid)
        if dirty and not force:
            raise pmg.DirtyTreeError(dirty, pid)
        if dest.is_file() and not overwrite:
            raise ValueError(f"plugin {pid!r} already exists (pass overwrite: true)")
        dest.parent.mkdir(parents=True, exist_ok=True)
        from .plugin_install import install_zip_to_runtime

        upgrade = dest.is_file() and runtime.is_dir()
        unpacked = install_zip_to_runtime(
            tmp_path,
            dest,
            runtime,
            doc,
            rel=str(dest),
            sha256=incoming,
            upgrade=upgrade,
            force=force,
            pack_read=pack_read,
        )
        info = _install_result(doc, dest, unpacked, wrote=True)
        if reminted_from:
            info["remintedFrom"] = reminted_from
        _refresh_plugin_python(info)
        return info
    finally:
        if tmp_path is not None:
            tmp_path.unlink(missing_ok=True)


def _install_result(
    doc: dict[str, Any],
    dest: Path,
    unpacked: pz.UnpackResult,
    *,
    wrote: bool,
) -> dict[str, Any]:
    review, hashes, needed = pmg.consent_payload(unpacked.dest, doc)
    info: dict[str, Any] = {
        "ok": True,
        "id": doc["id"],
        "version": doc.get("version"),
        "sha256": unpacked.sha256,
        "path": str(dest),
        "dir": str(unpacked.dest),
        "parts": list(unpacked.parts),
        "wrote": wrote,
    }
    if hashes:
        info["hashes"] = hashes
    if needed:
        info["ok"] = False
        info["error"] = "consent-required"
        info["consentRequired"] = True
        info["needsReview"] = True
        info["preview"] = {"id": review.get("id"), "version": review.get("version")}
    return info


def _refresh_plugin_python(info: dict[str, Any]) -> None:
    """Load / reload in-process backends after a catalog zip lands (no process bounce)."""
    parts = {str(p) for p in (info.get("parts") or [])}
    if not (parts & {"backend", "datasource"}):
        return
    try:
        from . import hooks
        hooks.sync(plugins.scan().get("plugins") or [], allow=plugins.python_allow)
        info["pythonReloaded"] = True
    except Exception as e:  # noqa: BLE001
        info["pythonReloadError"] = str(e)


def _knobs_for(row: dict[str, Any]) -> list[dict[str, Any]]:
    viz = row.get("visualisation") if isinstance(row.get("visualisation"), dict) else {}
    options = viz.get("options") if isinstance(viz.get("options"), list) else row.get("options")
    config = viz.get("config") if isinstance(viz.get("config"), list) else row.get("config")
    knobs: list[dict[str, Any]] = []
    seen: set[str] = set()
    for src in (options, config):
        if not isinstance(src, list):
            continue
        for item in src:
            if not isinstance(item, dict):
                continue
            key = str(item.get("key") or "")
            if not key or key in seen:
                continue
            seen.add(key)
            knobs.append({k: item[k] for k in ("key", "label", "type", "hint", "default", "min", "max", "step", "values") if k in item})
    if "prompt" not in seen:
        knobs.append({
            "key": "prompt",
            "label": "prompt",
            "type": "textarea",
            "default": "",
            "hint": "This profile's brief for AI Dynamic on this view",
        })
    return knobs


def _plugin_rows(pid: str | None = None, scan: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    if scan is None:
        scan = plugins.scan()
    rows = scan.get("plugins") or []
    out: list[dict[str, Any]] = []
    settings = {}
    try:
        settings = profiles.current_settings()
    except Exception:
        settings = {}
    plugins_cfg = settings.get("plugins") if isinstance(settings.get("plugins"), dict) else {}
    for row in rows:
        if not isinstance(row, dict):
            continue
        rid = str(row.get("id") or "")
        if pid and rid != pid:
            continue
        knobs = _knobs_for(row)
        values = plugins_cfg.get(rid) if isinstance(plugins_cfg.get(rid), dict) else {}
        out.append({
            "id": rid,
            "name": row.get("name"),
            "version": row.get("version"),
            "engine": (row.get("visualisation") or {}).get("engine") if isinstance(row.get("visualisation"), dict) else row.get("engine"),
            "base": (row.get("visualisation") or {}).get("base") if isinstance(row.get("visualisation"), dict) else row.get("base"),
            "hint": row.get("hint"),
            "mode": f"plugin:{rid}" if rid else None,
            "knobs": knobs,
            "values": {str(k): str(v) for k, v in values.items() if isinstance(k, str)},
        })
        if pid:
            break
    return out


_CORE_ENGINES = frozenset({
    "graph", "netpong", "invaders", "command", "frogger", "cpupong", "doom",
    "waves", "orbits", "helix", "skyline", "pacman", "tetris", "portal", "carousel",
})
_CORE_VIEW_IDS = frozenset({
    "topology", "talkers", "services", "wifi", "cpu", "cores", "memory", "disk",
    "gpu", "rf", "rf-spectrum", "netpong", "invaders", "command", "frogger",
    "cpupong", "doom", "waves", "orbits", "helix", "skyline", "pacman", "tetris",
    "portal", "carousel", "sources", "sys",
})


def _normalize_view_id(raw: str | None) -> str:
    s = str(raw or "").strip()
    if s.startswith("plugin:"):
        s = s[7:].strip()
    return s


def _coerce_knob_value(v: Any) -> str:
    if isinstance(v, bool):
        return "1" if v else "0"
    if isinstance(v, (int, float)):
        if isinstance(v, float) and v.is_integer():
            return str(int(v))
        return str(v)
    return str(v)[:800]


def _effective_settings() -> dict[str, Any]:
    saved: dict[str, Any] = {}
    try:
        saved = profiles.current_settings()
    except Exception:
        saved = {}
    overlay = live.live_overlay()
    merged = dict(saved)
    for k, v in overlay.items():
        if k in {"plugins", "modeOptions"} and isinstance(v, dict):
            base = merged.get(k) if isinstance(merged.get(k), dict) else {}
            nxt = dict(base)
            for sub_k, sub_v in v.items():
                if isinstance(sub_v, dict):
                    nxt[sub_k] = {**(nxt.get(sub_k) if isinstance(nxt.get(sub_k), dict) else {}), **sub_v}
                else:
                    nxt[sub_k] = sub_v
            merged[k] = nxt
        elif k in {"anim", "show", "feed", "chat", "dice"} and isinstance(v, dict):
            base = merged.get(k) if isinstance(merged.get(k), dict) else {}
            merged[k] = {**base, **v}
        else:
            merged[k] = v
    return merged


def _view_rows(
    pid: str | None = None,
    *,
    kind: str = "all",
    engine: str | None = None,
    scan: dict[str, Any] | None = None,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    if scan is None:
        scan = plugins.scan()
    rows = scan.get("plugins") or []
    saved: dict[str, Any] = {}
    try:
        saved = profiles.current_settings()
    except Exception:
        saved = {}
    overlay = live.live_overlay()
    eff = _effective_settings()
    active_mode = str(eff.get("mode") or "")
    saved_plugins = saved.get("plugins") if isinstance(saved.get("plugins"), dict) else {}
    live_plugins = overlay.get("plugins") if isinstance(overlay.get("plugins"), dict) else {}
    live_mode_opts = overlay.get("modeOptions") if isinstance(overlay.get("modeOptions"), dict) else {}

    target = _normalize_view_id(pid) if pid else None
    eng_want = str(engine or "").strip().lower() or None
    out: list[dict[str, Any]] = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        rid = str(row.get("id") or "")
        if target and rid != target:
            continue
        vis = row.get("visualisation") if isinstance(row.get("visualisation"), dict) else {}
        row_eng = str(vis.get("engine") or row.get("engine") or "").strip()
        row_base = vis.get("base") if vis else row.get("base")
        needs_rev = bool(plugins.needs_review(row))
        consented = bool(row.get("consented")) if "consented" in row else (not needs_rev)
        row_kind = "core" if (rid in _CORE_VIEW_IDS or (row_eng in _CORE_ENGINES and not needs_rev)) else "plugin"
        if kind != "all" and row_kind != kind:
            continue
        if eng_want and row_eng.lower() != eng_want:
            continue
        mode = f"plugin:{rid}" if rid else ""
        knobs = _knobs_for(row)
        sv = saved_plugins.get(rid) if isinstance(saved_plugins.get(rid), dict) else {}
        lv_p = live_plugins.get(rid) if isinstance(live_plugins.get(rid), dict) else {}
        lv_m = live_mode_opts.get(mode) if isinstance(live_mode_opts.get(mode), dict) else {}
        live_vals = {str(k): str(v) for k, v in {**lv_p, **lv_m}.items() if isinstance(k, str)}
        saved_vals = {str(k): str(v) for k, v in sv.items() if isinstance(k, str)}
        defaults = {str(k["key"]): _coerce_knob_value(k["default"]) for k in knobs if k.get("key") and "default" in k}
        effective_vals = {**defaults, **saved_vals, **live_vals}
        out.append({
            "id": rid,
            "name": row.get("name"),
            "version": row.get("version"),
            "kind": row_kind,
            "engine": row_eng or None,
            "base": row_base,
            "mode": mode,
            "active": bool(active_mode and active_mode in {mode, rid}),
            "needsConsent": needs_rev,
            "consented": consented,
            "hint": row.get("hint"),
            "knobs": knobs,
            "savedValues": saved_vals,
            "liveValues": live_vals,
            "effectiveValues": effective_vals,
        })
        if target:
            break
    anim = eff.get("anim") if isinstance(eff.get("anim"), dict) else {}
    mosaic_meta = {
        "layout": anim.get("mosaic") or "off",
        "enabled": str(anim.get("mosaic") or "off") != "off",
        "tiles": list(anim.get("mosaicTiles") or []) if isinstance(anim.get("mosaicTiles"), list) else [],
        "activeMode": active_mode,
    }
    return out, mosaic_meta


def _airspace_state_payload(app: web.Application | None = None) -> dict[str, Any]:
    from . import rtlsdr_location, rtlsdr_places

    loc = rtlsdr_location.read_location_config()
    eff = _effective_settings()
    rows, mosaic_meta = _view_rows("rtl-sdr-airspace")
    view_row = rows[0] if rows else None

    live_feed: dict[str, Any] | None = None
    if isinstance(app, web.Application) and app.get("state") is not None:
        try:
            from .monitor import publish_state
            snap = publish_state(app["state"])
            if isinstance(snap.get("rtlsdr"), dict):
                live_feed = snap["rtlsdr"]
        except Exception:
            live_feed = None

    places = rtlsdr_places.fetch_places_around(
        float(loc["lat"]),
        float(loc["lon"]),
        radius_km=max(50.0, float(loc.get("rangeNm", 45.0)) * 1.852),
        allow_network=False,
    )
    return {
        "ok": True,
        "location": loc,
        "presets": list(rtlsdr_location.PRESET_LOCATIONS),
        "controls": view_row["effectiveValues"] if view_row else {},
        "knobs": view_row["knobs"] if view_row else [],
        "active": bool(view_row["active"]) if view_row else False,
        "dream": bool(eff.get("dream", True)),
        "feed": eff.get("feed") if isinstance(eff.get("feed"), dict) else {},
        "mosaic": mosaic_meta,
        "groundPlacesCount": len(places),
        "aircraft": live_feed.get("aircraft", []) if isinstance(live_feed, dict) else [],
        "feedMeta": {
            "source": live_feed.get("source") if isinstance(live_feed, dict) else loc.get("source"),
            "live": live_feed.get("live") if isinstance(live_feed, dict) else False,
            "simulated": live_feed.get("simulated") if isinstance(live_feed, dict) else True,
            "locationName": live_feed.get("locationName") if isinstance(live_feed, dict) else loc.get("name"),
        },
    }


def _apply_airspace_location(args: dict[str, Any]) -> dict[str, Any]:
    from . import rtlsdr_location

    query = str(args.get("query") or "").strip()
    source = args.get("source")
    lat = args.get("lat")
    lon = args.get("lon")
    name = args.get("name")
    range_nm = args.get("rangeNm")
    resolved_from_query: dict[str, Any] | None = None

    if query:
        hits = rtlsdr_location.geocode_place(query, limit=3)
        if not hits:
            raise ValueError(f"no location found for query {query!r}")
        resolved_from_query = hits[0]
        lat = resolved_from_query["lat"]
        lon = resolved_from_query["lon"]
        if not name:
            name = resolved_from_query["name"]
        if not source:
            source = "virtual"

    if source is None and (lat is not None or lon is not None):
        source = "virtual"

    patch_loc: dict[str, Any] = {}
    if source is not None:
        patch_loc["source"] = str(source)
    if isinstance(lat, (int, float)):
        lat_f = float(lat)
        if not math.isfinite(lat_f) or not (-85.0 <= lat_f <= 85.0):
            raise ValueError("lat must be a finite number between -85 and 85")
        patch_loc["lat"] = lat_f
    if isinstance(lon, (int, float)):
        lon_f = float(lon)
        if not math.isfinite(lon_f) or not (-180.0 <= lon_f <= 180.0):
            raise ValueError("lon must be a finite number between -180 and 180")
        patch_loc["lon"] = lon_f
    if isinstance(name, str) and name.strip():
        patch_loc["name"] = name.strip()
    if isinstance(range_nm, (int, float)):
        patch_loc["rangeNm"] = float(range_nm)
    cfg = rtlsdr_location.write_location_config(patch_loc)
    if cfg.get("source") == "virtual":
        rtlsdr_location.poll_virtual_adsb(
            float(cfg["lat"]),
            float(cfg["lon"]),
            float(cfg.get("rangeNm", 45.0)),
        )
    # Keep Settings drawer knobs aligned with the HUD / location file.
    loc_knobs = rtlsdr_location.plugin_config_from_location(cfg)
    live_patch_body: dict[str, Any] = {
        "plugins": {"rtl-sdr-airspace": dict(loc_knobs)},
        "modeOptions": {"plugin:rtl-sdr-airspace": dict(loc_knobs)},
    }
    if args.get("activate") is True:
        live_patch_body["mode"] = "plugin:rtl-sdr-airspace"
    if isinstance(range_nm, (int, float)):
        range_km = max(25, min(150, round(float(range_nm) * 1.852)))
        live_patch_body["plugins"]["rtl-sdr-airspace"]["rangeKm"] = str(range_km)
        live_patch_body["modeOptions"]["plugin:rtl-sdr-airspace"]["rangeKm"] = str(range_km)
    snap = live.queue_patch(live.sanitize_patch(live_patch_body))
    return {
        "ok": True,
        "location": cfg,
        "resolved": resolved_from_query,
        "live": snap,
    }


def _set_plugin(pid: str, values: dict[str, Any]) -> dict[str, Any]:
    pid = _normalize_view_id(pid)
    if not pid:
        raise ValueError("id required")
    rows = _plugin_rows(pid)
    if not rows:
        raise ValueError(f"unknown plugin {pid!r}")
    allowed = {k["key"] for k in rows[0]["knobs"] if k.get("key")}
    cleaned: dict[str, str] = {}
    for k, v in values.items():
        key = str(k)
        if key not in allowed:
            raise ValueError(f"unknown knob {key!r} on {pid}")
        cleaned[key] = _coerce_knob_value(v)
    loc_saved: dict[str, Any] | None = None
    if pid == "rtl-sdr-airspace" and "location" in cleaned:
        from . import rtlsdr_location

        # Merge onto knob defaults + saved values so custom lat/lon/name travel with `location`.
        defaults = {
            str(k["key"]): _coerce_knob_value(k["default"])
            for k in rows[0]["knobs"]
            if k.get("key") and "default" in k
        }
        merged_loc = {**defaults, **(rows[0].get("values") or {}), **cleaned}
        loc_saved = rtlsdr_location.apply_plugin_location_config(merged_loc)
        if loc_saved is not None:
            cleaned.update(rtlsdr_location.plugin_config_from_location(loc_saved))
    patch = live.sanitize_patch({
        "plugins": {pid: cleaned},
        "modeOptions": {f"plugin:{pid}": cleaned},
    })
    snap = live.queue_patch(patch)
    out: dict[str, Any] = {"ok": True, "id": pid, "values": cleaned, "live": snap}
    if loc_saved is not None:
        out["location"] = loc_saved
    return out


def _require_state(app: web.Application | None) -> Any:
    if not isinstance(app, web.Application):
        raise ValueError("monitor state unavailable")
    state = app.get("state")
    if state is None:
        raise ValueError("monitor state unavailable")
    return state


def _consent_plugin_result(args: dict[str, Any]) -> dict[str, Any]:
    """Grant plugin source-review consent. Kept out of call_tool so local imports here cannot shadow module-level live."""
    pid = str(args.get("id") or "").strip()
    kind = str(args.get("kind") or "").strip()
    found = plugins._plugin_row(pid) if pid else None
    if not found:
        raise ValueError(f"unknown plugin {pid!r}")
    if not plugins.needs_review(found):
        return {"ok": True, "needed": False, "id": pid}
    plugins.grant_consent(found, kind)
    from . import hooks

    hooks.sync(plugins.scan().get("plugins") or [], allow=plugins.python_allow)
    live.queue_patch({"pluginConsent": {"id": pid, "kind": kind}})
    return {"ok": True, "needed": True, "id": pid, "kind": kind}


def call_tool(name: str, arguments: dict[str, Any] | None, app: web.Application | None = None) -> dict[str, Any]:
    args = arguments if isinstance(arguments, dict) else {}
    try:
        if name == "list_features":
            return _tool_text({"ok": True, **live.features()})
        if name == "get_settings":
            settings: dict[str, Any] = {}
            pid = ""
            try:
                pid, settings = profiles.current_profile()
            except Exception:
                settings = {}
                pid = ""
            return _tool_text({
                "ok": True,
                "profile": pid,
                "agent": live.state(),
                "live": live.snapshot(),
                "settings": settings,
                "aiControl": agent.ai_control_on(),
            })
        if name == "set_settings":
            patch = live.sanitize_patch(args)
            if not patch:
                raise ValueError("no recognised settings keys")
            if "control" in patch:
                agent.set_ai_control(bool(patch.pop("control")))
            snap = live.queue_patch(patch)
            return _tool_text({"ok": True, "applied": patch, "live": snap, "aiControl": agent.ai_control_on()})
        if name == "list_plugins":
            want = str(args.get("id") or "").strip() or None
            scan = plugins.scan()
            rows = _plugin_rows(want, scan)
            errors = [dict(e) for e in (scan.get("errors") or []) if isinstance(e, dict)]
            blocked = [dict(b) for b in (scan.get("blocked") or []) if isinstance(b, dict)]
            if want and not rows:
                extra = ""
                if errors and not (scan.get("plugins") or []):
                    msg = str(errors[0].get("error") or "catalog error")
                    extra = f"; catalog empty: {msg}"
                raise ValueError(f"unknown plugin {want!r}{extra}")
            return _tool_text({"ok": True, "plugins": rows, "errors": errors, "blocked": blocked})
        if name == "set_plugin":
            vals = args.get("values")
            if not isinstance(vals, dict):
                raise ValueError("values object required")
            return _tool_text(_set_plugin(str(args.get("id") or ""), vals))
        if name == "set_view":
            mode = str(args.get("mode") or "").strip()
            if not mode:
                raise ValueError("mode required")
            patch = live.sanitize_patch({"mode": mode})
            snap = live.queue_patch(patch)
            return _tool_text({"ok": True, "mode": mode, "live": snap})
        if name == "list_views":
            want = str(args.get("id") or "").strip() or None
            kind = str(args.get("kind") or "all").strip()
            if kind not in {"all", "core", "plugin"}:
                raise ValueError("kind must be 'all', 'core', or 'plugin'")
            engine = str(args.get("engine") or "").strip() or None
            scan = plugins.scan()
            rows, mosaic_meta = _view_rows(want, kind=kind, engine=engine, scan=scan)
            if want and not rows:
                raise ValueError(f"unknown view {want!r}")
            return _tool_text({
                "ok": True,
                "activeMode": mosaic_meta["activeMode"],
                "mosaic": mosaic_meta,
                "views": rows,
                "coreEngines": sorted(_CORE_ENGINES),
                "errors": [dict(e) for e in (scan.get("errors") or []) if isinstance(e, dict)],
                "blocked": [dict(b) for b in (scan.get("blocked") or []) if isinstance(b, dict)],
            })
        if name == "get_view_settings":
            raw_id = str(args.get("id") or args.get("mode") or "").strip()
            eff = _effective_settings()
            if not raw_id:
                raw_id = str(eff.get("mode") or "")
            vid = _normalize_view_id(raw_id)
            if not vid:
                raise ValueError("id or mode required when no active view is configured")
            rows, mosaic_meta = _view_rows(vid)
            if not rows:
                raise ValueError(f"unknown view {raw_id!r}")
            view_row = rows[0]
            out: dict[str, Any] = {
                "ok": True,
                "view": view_row,
                "global": {
                    "theme": eff.get("theme"),
                    "dream": eff.get("dream"),
                    "show": eff.get("show") if isinstance(eff.get("show"), dict) else {},
                    "feed": eff.get("feed") if isinstance(eff.get("feed"), dict) else {},
                    "mosaic": mosaic_meta,
                },
            }
            if vid == "rtl-sdr-airspace":
                from . import rtlsdr_location
                out["airspaceLocation"] = rtlsdr_location.read_location_config()
            return _tool_text(out)
        if name == "set_view_settings":
            raw_id = str(args.get("id") or args.get("mode") or "").strip()
            eff = _effective_settings()
            if not raw_id:
                raw_id = str(eff.get("mode") or "")
            vid = _normalize_view_id(raw_id)
            if not vid:
                raise ValueError("id or mode required")
            rows, mosaic_meta = _view_rows(vid)
            if not rows:
                raise ValueError(f"unknown view {raw_id!r}")
            view_row = rows[0]
            mode_str = view_row["mode"]
            raw_patch: dict[str, Any] = {}
            cleaned_vals: dict[str, str] = {}
            if "values" in args:
                vals = args.get("values")
                if not isinstance(vals, dict):
                    raise ValueError("values must be an object")
                allowed = {k["key"] for k in view_row["knobs"] if k.get("key")}
                for k, v in vals.items():
                    key = str(k)
                    if key not in allowed:
                        raise ValueError(f"unknown knob {key!r} on {vid}")
                    cleaned_vals[key] = _coerce_knob_value(v)
                if cleaned_vals:
                    raw_patch["plugins"] = {vid: cleaned_vals}
                    raw_patch["modeOptions"] = {mode_str: cleaned_vals}
            if args.get("activate") is True:
                raw_patch["mode"] = mode_str
            anim_patch: dict[str, Any] = dict(args["anim"]) if isinstance(args.get("anim"), dict) else {}
            if isinstance(args.get("mosaic"), str):
                anim_patch["mosaic"] = args["mosaic"]
            if isinstance(args.get("mosaicTiles"), list):
                anim_patch["mosaicTiles"] = args["mosaicTiles"]
            if isinstance(args.get("pane"), int) and not isinstance(args.get("pane"), bool):
                pane_idx = int(args["pane"])
                if not (0 <= pane_idx < 16):
                    raise ValueError("pane must be 0..15")
                tiles = list(anim_patch.get("mosaicTiles") or mosaic_meta.get("tiles") or [])
                while len(tiles) <= pane_idx:
                    tiles.append(mode_str)
                tiles[pane_idx] = mode_str
                anim_patch["mosaicTiles"] = tiles
                raw_patch["viewAction"] = {"action": "set_mosaic_pane", "pane": pane_idx, "mode": mode_str}
            if anim_patch:
                raw_patch["anim"] = anim_patch
            for k in ("theme", "dream", "show", "feed", "arcade"):
                if k in args:
                    raw_patch[k] = args[k]
            patch = live.sanitize_patch(raw_patch)
            if not patch:
                raise ValueError("no recognised view settings or values supplied")
            snap = live.queue_patch(patch)
            return _tool_text({
                "ok": True,
                "id": vid,
                "mode": mode_str,
                "values": cleaned_vals,
                "applied": patch,
                "live": snap,
            })
        if name == "trigger_view_action":
            act = str(args.get("action") or "").strip()
            if act == "roll_dice":
                snap = live.queue_patch({"shuffle": True})
                return _tool_text({"ok": True, "action": act, "live": snap})
            if act == "reload_plugins":
                snap = live.queue_patch({"reloadPlugins": True})
                return _tool_text({"ok": True, "action": act, "live": snap})
            if act == "focus_aircraft":
                target = str(args.get("target") or "").strip()
                knobs = {"focusAircraft": target}
                if target:
                    knobs["cameraMode"] = "follow"
                else:
                    knobs["cameraMode"] = "auto"
                patch = live.sanitize_patch({
                    "plugins": {"rtl-sdr-airspace": knobs},
                    "modeOptions": {"plugin:rtl-sdr-airspace": knobs},
                })
                snap = live.queue_patch(patch)
                return _tool_text({"ok": True, "action": act, "target": target, "applied": patch, "live": snap})
            if act == "set_mosaic_pane":
                pane = args.get("pane")
                raw_mode = str(args.get("mode") or "").strip()
                if not isinstance(pane, int) or isinstance(pane, bool) or not (0 <= pane < 16):
                    raise ValueError("pane (0..15) required for set_mosaic_pane")
                if not raw_mode:
                    raise ValueError("mode required for set_mosaic_pane")
                mode_str = raw_mode if raw_mode.startswith("plugin:") else f"plugin:{raw_mode}"
                patch = live.sanitize_patch({
                    "viewAction": {"action": "set_mosaic_pane", "pane": pane, "mode": mode_str},
                })
                snap = live.queue_patch(patch)
                return _tool_text({"ok": True, "action": act, "pane": pane, "mode": mode_str, "live": snap})
            if act in {"reset_camera", "select_device", "toggle_dream"}:
                va: dict[str, Any] = {"action": act}
                if "target" in args:
                    va["target"] = str(args.get("target") or "")
                if isinstance(args.get("enabled"), bool):
                    va["enabled"] = args["enabled"]
                raw_p: dict[str, Any] = {"viewAction": va}
                if act == "toggle_dream" and isinstance(args.get("enabled"), bool):
                    raw_p["dream"] = args["enabled"]
                patch = live.sanitize_patch(raw_p)
                snap = live.queue_patch(patch)
                return _tool_text({"ok": True, "action": act, "applied": patch, "live": snap})
            raise ValueError(f"unsupported view action {act!r}")
        if name == "get_airspace_state":
            return _tool_text(_airspace_state_payload(app))
        if name == "search_airspace_places":
            from . import rtlsdr_location
            q = str(args.get("query") or "").strip()
            if not q:
                raise ValueError("query required")
            lim = int(args.get("limit") or 6)
            results = rtlsdr_location.geocode_place(q, limit=max(1, min(12, lim)))
            return _tool_text({
                "ok": True,
                "query": q,
                "results": results,
                "presets": list(rtlsdr_location.PRESET_LOCATIONS),
            })
        if name == "set_airspace_location":
            return _tool_text(_apply_airspace_location(args))
        if name == "set_airspace_controls":
            loc_result: dict[str, Any] | None = None
            if any(k in args for k in ("source", "query", "lat", "lon", "name")):
                loc_args = {k: args[k] for k in ("source", "query", "lat", "lon", "name") if k in args}
                loc_result = _apply_airspace_location(loc_args)
            knobs: dict[str, str] = {}
            # Translate RF feed / mode into the plugin's canonical `feed` knob and persist collector mode.
            rf_raw = args.get("rfFeed") if "rfFeed" in args else args.get("mode")
            if rf_raw is not None:
                rf_key = str(rf_raw).strip().lower()
                rf_val = "spectrum_fm" if rf_key == "spectrum" else rf_key
                if rf_val not in rtlsdr_feed.FEEDS:
                    raise ValueError(f"unsupported airspace RF mode/feed {rf_raw!r}")
                knobs["feed"] = rf_val
                rtlsdr_feed.write_feed_mode(rf_val)
            if "cameraMode" in args:
                cm = str(args["cameraMode"] or "").strip().lower()
                if cm not in {"auto", "overview", "follow"}:
                    raise ValueError("cameraMode must be one of 'auto', 'overview', or 'follow'")
                knobs["cameraMode"] = cm
            if "harmony" in args:
                h_raw = str(args["harmony"] or "").strip()
                h_alias = {
                    "X": "X",
                    "V": "V",
                    "Y": "Y",
                    "T": "T",
                    "L": "L",
                    "monochrome": "X",
                    "analogous": "V",
                    "complementary": "Y",
                    "triadic": "T",
                    "split": "L",
                }
                h_val = h_alias.get(h_raw.upper()) or h_alias.get(h_raw.lower())
                if not h_val:
                    raise ValueError(f"unsupported harmony {h_raw!r}; expected X, V, Y, T, or L")
                knobs["harmony"] = h_val
            if "rangeKm" in args:
                try:
                    rk = float(args["rangeKm"])
                except (TypeError, ValueError) as e:
                    raise ValueError("rangeKm must be a finite number between 25 and 150") from e
                if not math.isfinite(rk) or rk < 25 or rk > 150:
                    raise ValueError("rangeKm must be a finite number between 25 and 150")
                knobs["rangeKm"] = _coerce_knob_value(rk)
                # Keep virtual ADS-B fetch radius in lockstep with the visual radar range.
                from . import rtlsdr_location

                rtlsdr_location.write_location_config({"rangeNm": max(10.0, min(150.0, rk / 1.852))})
            if "weatherOverride" in args:
                wo = str(args["weatherOverride"] or "").strip().lower()
                if wo not in {"live", "clear-day", "sunset", "overcast", "storm", "night"}:
                    raise ValueError(
                        "weatherOverride must be one of live, clear-day, sunset, overcast, storm, night"
                    )
                knobs["weatherOverride"] = wo
            for k in ("showGroundLabels", "showAircraftLabels", "reducedMotion"):
                if k in args:
                    if not isinstance(args[k], bool):
                        raise ValueError(f"{k} must be a boolean")
                    knobs[k] = _coerce_knob_value(args[k])
            if "focusAircraft" in args:
                focus = str(args["focusAircraft"] or "").strip().upper()
                if len(focus) > 16:
                    raise ValueError("focusAircraft must be at most 16 characters")
                knobs["focusAircraft"] = focus
            if "focusAircraft" in args and "cameraMode" not in args:
                if str(args["focusAircraft"] or "").strip():
                    knobs["cameraMode"] = "follow"
            raw_patch: dict[str, Any] = {}
            if knobs:
                raw_patch["plugins"] = {"rtl-sdr-airspace": knobs}
                raw_patch["modeOptions"] = {"plugin:rtl-sdr-airspace": knobs}
            if isinstance(args.get("dream"), bool):
                raw_patch["dream"] = args["dream"]
            if isinstance(args.get("feed"), bool):
                raw_patch["feed"] = {"on": args["feed"]}
            if args.get("activate") is True:
                raw_patch["mode"] = "plugin:rtl-sdr-airspace"
            if not raw_patch and loc_result is None:
                raise ValueError("at least one airspace control or location field is required")
            patch = live.sanitize_patch(raw_patch) if raw_patch else {}
            snap = live.queue_patch(patch) if patch else live.snapshot()
            return _tool_text({
                "ok": True,
                "controls": knobs,
                "location": loc_result["location"] if loc_result else None,
                "applied": patch,
                "live": snap,
            })
        if name == "set_agent":
            patch = live.sanitize_patch({k: args[k] for k in ("temper", "weather", "control") if k in args})
            if not patch:
                raise ValueError("temper, weather, or control required")
            if "control" in patch:
                agent.set_ai_control(bool(patch.pop("control")))
            snap = live.queue_patch(patch) if patch else live.snapshot()
            return _tool_text({"ok": True, "agent": live.state(), "live": snap, "aiControl": agent.ai_control_on()})
        if name == "roll_dice":
            snap = live.queue_patch({"shuffle": True})
            return _tool_text({"ok": True, "shuffle": True, "live": snap})
        if name == "list_source_library":
            from . import source_library
            return _tool_text({"ok": True, "library": source_library.catalog()})
        if name == "list_sources":
            from . import sources
            return _tool_text({"ok": True, **sources.config_payload()})
        if name == "set_source":
            from . import sources
            row = sources.upsert(args)
            return _tool_text({"ok": True, "source": row, **sources.config_payload()})
        if name == "delete_source":
            from . import sources
            sid = str(args.get("id") or "").strip()
            if not sid:
                raise ValueError("id required")
            if not sources.delete(sid):
                raise ValueError(f"unknown source {sid!r}")
            return _tool_text({"ok": True, "id": sid, **sources.config_payload()})
        if name == "list_plugin_instances":
            from . import plugin_instances
            return _tool_text({"ok": True, **plugin_instances.config_payload()})
        if name == "set_plugin_instance":
            from . import plugin_instances
            row = plugin_instances.upsert(args)
            return _tool_text({"ok": True, "instance": row, **plugin_instances.config_payload()})
        if name == "delete_plugin_instance":
            from . import plugin_instances
            plugin = str(args.get("plugin") or "").strip()
            iid = str(args.get("id") or "").strip()
            if not plugin or not iid:
                raise ValueError("plugin and id required")
            if not plugin_instances.delete(plugin, iid):
                raise ValueError(f"unknown instance {plugin}:{iid}")
            return _tool_text({"ok": True, "plugin": plugin, "id": iid, **plugin_instances.config_payload()})
        if name == "get_sdm":
            from . import sdm
            return _tool_text({"ok": True, **sdm.status_payload()})
        if name == "list_cameras":
            from . import sdm
            st = sdm.status_payload()
            return _tool_text({"ok": True, "devices": st.get("devices") or [], "linked": st.get("linked")})
        if name == "set_sdm":
            from . import sdm
            keys = {k: args[k] for k in (
                "enterprise_id", "gcp_project", "client_id", "client_secret",
                "redirect_uri", "topic", "subscription",
            ) if k in args}
            if keys:
                sdm.upsert(keys)
            if args.get("code"):
                sdm.queue_code(str(args["code"]))
            st = sdm.status_payload()
            if args.get("code"):
                st = {**st, "code_queued": True}
            return _tool_text({"ok": True, **st})
        if name == "get_logs":
            from . import logbuf
            after = args.get("after") if isinstance(args.get("after"), (int, float)) else 0
            return _tool_text({"ok": True, **logbuf.since(int(after))})
        if name == "get_state":
            from .monitor import publish_state
            snap = publish_state(_require_state(app))
            # The UI socket still carries flows. Agents use get_traffic for packets.
            body = {k: v for k, v in snap.items() if k != "flows"}
            return _tool_text({"ok": True, **body})
        if name == "get_pack_perf":
            from . import pack_perf
            return _tool_text(pack_perf.mcp_pack_perf_payload(app))
        if name == "get_traffic":
            ip = str(args.get("ip") or "").strip()
            if not ip:
                raise ValueError("ip required")
            since = float(args["since"]) if isinstance(args.get("since"), (int, float)) else 0.0
            peer = str(args.get("peer") or "").strip()
            detail = _require_state(app).traffic_detail(ip, time.time(), peer, since)
            if detail is None:
                raise ValueError("unknown device")
            return _tool_text({"ok": True, **detail})
        if name == "get_rf_watch":
            return _tool_text({"ok": True, **_require_state(app).radio.watch_status(time.time())})
        if name == "set_rf_watch":
            state = _require_state(app)
            body = {k: args[k] for k in ("ssids", "other", "dwell", "rotate") if k in args}
            if not body:
                raise ValueError("ssids, other, dwell, or rotate required")
            state.radio.set_watch(body)
            from .monitor import refresh_hop_plan
            refresh_hop_plan(state)
            return _tool_text({"ok": True, **state.radio.watch_status(time.time())})
        if name == "consent_plugin":
            return _tool_text(_consent_plugin_result(args))
        if name == "draft_plugin":
            info = agent.draft_plugin(args)
            return _tool_text(info, is_error=not info.get("ok"))
        if name == "list_profiles":
            return _tool_text({"ok": True, **profiles.list_meta()})
        if name == "apply_profile":
            pid = str(args.get("id") or "").strip()
            entry = profiles.profile_entry(pid)
            if not entry:
                raise ValueError(f"unknown profile {pid!r}")
            settings = entry.get("settings") if isinstance(entry.get("settings"), dict) else {}
            patch = live.sanitize_patch(settings)
            if not patch:
                raise ValueError("profile has no recognised settings")
            snap = live.queue_patch(patch)
            return _tool_text({"ok": True, "id": pid, "applied": patch, "live": snap})
        if name == "list_memories":
            return _tool_text({"ok": True, "memories": memory.list_memories(kind="memory")})
        if name == "add_memory":
            row = memory.add_memory(str(args.get("text") or ""), kind="memory")
            if not row:
                raise ValueError("text required")
            return _tool_text({"ok": True, "memory": row, "memories": memory.list_memories(kind="memory")})
        if name == "delete_memory":
            mem_id = str(args.get("id") or "").strip()
            if mem_id:
                ok = memory.delete_memory(mem_id)
                return _tool_text({"ok": ok, "memories": memory.list_memories(kind="memory")})
            memory.clear_memories()
            return _tool_text({"ok": True, "memories": []})
        if name == "publish_local_plugin":
            info = plugin_local.publish_local(args)
            return _tool_text(info, is_error=not info.get("ok"))
        if name == "install_plugin_zip":
            raw = decode_zip_b64(str(args.get("zip_b64") or ""))
            zip_name = args.get("zip_name") or args.get("filename")
            display = str(zip_name).strip() if isinstance(zip_name, str) and zip_name.strip() else None
            force = bool(args.get("force"))
            info = install_catalog_zip(
                raw,
                overwrite=bool(args.get("overwrite")) or force,
                force=force,
                zip_display_name=display,
            )
            return _tool_text(info, is_error=bool(info.get("consentRequired")))
        return _tool_text({"error": f"unknown tool {name}"}, is_error=True)
    except pmg.SrcOwnedError as e:
        return _tool_text({
            "error": "src_owns_id",
            "id": e.plugin_id,
            "path": e.path,
            "hint": "force does not override a shipped src tree",
        }, is_error=True)
    except pmg.DirtyTreeError as e:
        return _tool_text({
            "error": "dirty_tree",
            "id": e.plugin_id,
            "paths": e.paths,
            "hint": "pass force: true to write despite uncommitted catalog changes",
        }, is_error=True)
    except ValueError as e:
        return _tool_text({"error": str(e)}, is_error=True)


def handle_rpc(msg: dict[str, Any], app: web.Application | None = None) -> dict[str, Any] | None:
    if msg.get("jsonrpc") != "2.0":
        return _err(msg.get("id"), -32600, "jsonrpc 2.0 required")
    method = str(msg.get("method") or "")
    rid = msg.get("id")
    params = msg.get("params") if isinstance(msg.get("params"), dict) else {}
    if rid is None:
        return None
    if method == "initialize":
        return _ok(rid, {
            "protocolVersion": PROTOCOL,
            "capabilities": {"tools": {"listChanged": True}},
            "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION},
            "instructions": (
                "Drive the running zoto-viz monitor. Patches ride the 1 Hz live socket; wait about "
                "a second and look at the open canvas. get_settings is the startup profile plus the "
                "queued patch, not proof of pixels. Read each tool description before calling it.\n"
                "Pick a tool: list_features when you do not know the key. list_plugins then set_view "
                "{mode from the row} to switch VIEW. set_settings for theme, anim, mosaic, sky, feed, "
                "dice repeat, and sound. set_plugin {id, values} for one view's knobs (id is bare; "
                "values are strings). Empty view menu: list_plugins errors — a slug collision returns "
                "plugins:[]. consent_plugin {id, kind:authored|reviewed} after frontend or sky edits, "
                "then set_view. Near-black (about 5,10,22) means the sky failed. "
                "publish_local_plugin writes ~/.zoto-viz/plugins/local/<id>.zip (not git). "
                "install_plugin_zip writes plugins/<id>.zip in the checkout. draft_plugin writes "
                "plugins/src only when AI Control is on. plugin.yml is required at the zip or src root. "
                "Never git-add from these tools. get_state / get_traffic read the LAN. "
                "get_rf_watch / set_rf_watch tune Wi-Fi. roll_dice is one shot; header repeat is "
                "set_settings {dice:{on, periodMin}}. list_source_library then set_source {library} "
                "adds a public feed (quakes, weather, news) without inventing a URL. "
                "list_sources / set_source / delete_source manage RSS, HTTPS JSON, local-file, "
                "user-journal, and kernel-ring feeds. Graph styles: visualisation.yml style.library "
                "(orbit-helix, jelly-bloom) combines fabric, space, layout, and links. "
                "list_plugin_instances / set_plugin_instance add a row without copying the tree. "
                "list_memories / add_memory / delete_memory curate chat memories. "
                "list_profiles / apply_profile load a saved look. get_sdm / list_cameras / set_sdm "
                "manage Nest Device Access (secrets in ~/.zoto-viz/sdm.yml). get_logs reads the "
                "monitor log ring. Camera and microphone are operator-only. "
                "On a non-loopback Host, POST /mcp requires Authorization: Bearer with the operator token. "
                "That token is not included in GET responses."
            ),
        })
    if method == "ping":
        return _ok(rid, {})
    if method == "tools/list":
        return _ok(rid, {"tools": active_tools()})
    if method == "tools/call":
        name = str(params.get("name") or "")
        arguments = params.get("arguments") if isinstance(params.get("arguments"), dict) else {}
        started = time.perf_counter()
        result = call_tool(name, arguments, app=app)
        known = {str(tool.get("name") or "") for tool in active_tools()}
        from . import signals

        signals.mcp_tool(
            name if name in known else "other",
            "error" if result.get("isError") else "ok",
            (time.perf_counter() - started) * 1000,
        )
        return _ok(rid, result)
    if method.startswith("notifications/"):
        return None
    return _err(rid, -32601, f"unknown method {method}")


async def api_mcp(req: web.Request) -> web.StreamResponse:
    host = access.header_hostname(req.headers.get("Host", ""))
    app = getattr(req, "app", None)
    flag = app.get("insecure_lan") if isinstance(app, web.Application) else False
    insecure = flag is True
    if not insecure and not access.is_loopback_name(host):
        return web.json_response({"error": "forbidden host"}, status=403)
    if access.lan_write(req) and req.method in access.MUTATE and not access.bearer_ok(req):
        return access.deny_request(req, "bearer", "operator bearer required", 401)
    if req.method == "GET":
        return web.json_response({
            "ok": True,
            "name": SERVER_NAME,
            "transport": "streamable-http",
            "protocol": PROTOCOL,
            "tools": [t["name"] for t in active_tools()],
        })
    try:
        body = await req.json()
    except Exception:
        return web.json_response(_err(None, -32700, "parse error"), status=400)
    app_obj = app if isinstance(app, web.Application) else None

    def _rpc_needs_thread(msg: dict[str, Any]) -> bool:
        """Nominatim geocode can block ~5s — run those tool calls off the event loop."""
        if msg.get("method") != "tools/call":
            return False
        params = msg.get("params") if isinstance(msg.get("params"), dict) else {}
        name = str(params.get("name") or "")
        args = params.get("arguments") if isinstance(params.get("arguments"), dict) else {}
        if name == "search_airspace_places":
            return True
        if name == "set_airspace_location" and (args.get("query") or not (args.get("lat") is not None and args.get("lon") is not None)):
            return True
        if name == "set_airspace_controls" and args.get("query"):
            return True
        return False

    if isinstance(body, list):
        out: list[dict[str, Any] | None] = []
        for m in body:
            if not isinstance(m, dict):
                continue
            if _rpc_needs_thread(m):
                out.append(await asyncio.to_thread(handle_rpc, m, app_obj))
            else:
                out.append(handle_rpc(m, app=app_obj))
        return web.json_response([x for x in out if x is not None])
    if not isinstance(body, dict):
        return web.json_response(_err(None, -32600, "object required"), status=400)
    if _rpc_needs_thread(body):
        result = await asyncio.to_thread(handle_rpc, body, app_obj)
    else:
        result = handle_rpc(body, app=app_obj)
    if result is None:
        return web.Response(status=204)
    return web.json_response(result)
