#!/usr/bin/env python3
"""Patch ~/.openclaw/openclaw.json for the Jarvis setup (run on huntersmachinegun; install.sh does it).

- mcp.servers.paper-desk: the Paper Desk MCP server inside the cluster, bearer ${PAPERDESK_MCP_TOKEN} (from Secret
  openclaw-env). The job application tools (apply_*) are left out.
- channels.discord.groupPolicy: "open" -> "allowlist". With the coding tool profile (shell, files) an open Discord
  group policy lets anyone in a shared server talk to an agent that can run commands.
- skills.entries: the-system and vikunja enabled (the skills are copied to ~/.openclaw/skills by install.sh).
A dated backup of openclaw.json is written next to it first. Safe to run again.
"""
import json
import os
import shutil
import sys
import time

path = os.path.expanduser(sys.argv[1] if len(sys.argv) > 1 else "~/.openclaw/openclaw.json")
with open(path, encoding="utf-8") as f:
    cfg = json.load(f)
backup = f"{path}.before-jarvis-{time.strftime('%Y%m%d-%H%M%S')}"
shutil.copy2(path, backup)

changes = []
servers = cfg.setdefault("mcp", {}).setdefault("servers", {})
want = {
    "url": "http://paper-desk-mcp.tools.svc.cluster.local:8000/mcp",
    "transport": "streamable-http",
    "enabled": True,
    "headers": {"Authorization": "Bearer ${PAPERDESK_MCP_TOKEN}"},
    "connectionTimeoutMs": 10000,
    "requestTimeoutMs": 180000,  # create_pdf waits up to 90 s for Kavita
    "toolFilter": {"exclude": ["apply_*"]},
}
if servers.get("paper-desk") != want:
    servers["paper-desk"] = want
    changes.append("mcp.servers.paper-desk")

discord = cfg.get("channels", {}).get("discord")
if discord and discord.get("groupPolicy") == "open":
    discord["groupPolicy"] = "allowlist"
    changes.append("channels.discord.groupPolicy open -> allowlist")

entries = cfg.setdefault("skills", {}).setdefault("entries", {})
for name in ("the-system", "vikunja"):
    if entries.get(name, {}).get("enabled") is not True:
        entries.setdefault(name, {})["enabled"] = True
        changes.append(f"skills.entries.{name}")

tmp = path + ".tmp"
with open(tmp, "w", encoding="utf-8") as f:
    json.dump(cfg, f, indent=2)
os.chmod(tmp, 0o600)
os.replace(tmp, path)
print("backup:", backup)
print("changed:", ", ".join(changes) or "nothing (already set)")
