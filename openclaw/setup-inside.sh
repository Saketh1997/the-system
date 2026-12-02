#!/bin/sh
# Runs inside a one-off pod (image ghcr.io/openclaw/openclaw:latest, envFrom openclaw-env)
# against a fresh, empty ~/.openclaw. Called by fresh-start.sh; not meant to be run by hand.
set -e
OC="node openclaw.mjs"
H=/home/node/.openclaw

echo "-- onboard (Claude, token login, LAN, no channels yet)"
$OC onboard --non-interactive --accept-risk --mode local --flow quickstart \
  --auth-choice apiKey --anthropic-api-key "$ANTHROPIC_API_KEY" \
  --gateway-auth token --gateway-token-ref-env OPENCLAW_GATEWAY_TOKEN \
  --gateway-bind lan --gateway-port 18789 --tailscale off \
  --workspace "$H/workspace" --skip-bootstrap \
  --skip-daemon --skip-channels --skip-health --skip-ui --skip-search --skip-hooks --skip-skills

echo "-- Control UI on openclaw.sakethmetta.org"
$OC config set gateway.controlUi.allowedOrigins '["https://openclaw.sakethmetta.org"]' --strict-json

echo "-- Paper Desk MCP (cluster-internal, no apply_* tools)"
$OC mcp add paper-desk --url http://paper-desk-mcp.tools.svc.cluster.local:8000/mcp \
  --transport streamable-http --header 'Authorization=Bearer ${PAPERDESK_MCP_TOKEN}' \
  --exclude 'apply_*' --connect-timeout 10 --timeout 180 --no-probe

echo "-- skills"
$OC config set skills.entries.the-system.enabled true --strict-json
$OC config set skills.entries.vikunja.enabled true --strict-json

echo "-- check"
$OC doctor --lint || true
