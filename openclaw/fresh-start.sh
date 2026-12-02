#!/usr/bin/env bash
# Fresh OpenClaw (2026.11+) on huntersmachinegun, keeping only the personal parts of the old one.
# The old ~/.openclaw is moved aside (not deleted) and the full backup tgz stays in ~.
set -euo pipefail
NODE=huntersmachinegun
CP=hunter-inspiron
KUBE='export KUBECONFIG=~/.kube/config; kubectl -n default'
STAMP=$(date +%Y%m%d-%H%M%S)
HERE=$(cd "$(dirname "$0")" && pwd)

echo "1/6 stop OpenClaw and the maintenance pod"
ssh "$CP" "$KUBE scale deploy/openclaw --replicas=0; $KUBE delete pod openclaw-doctor openclaw-setup --ignore-not-found --wait=true; $KUBE wait --for=delete pod -l app=openclaw --timeout=120s || true"

echo "2/6 move old ~/.openclaw aside, start an empty one with your workspace and skills"
ssh "$NODE" "set -e; mv ~/.openclaw ~/.openclaw.old-$STAMP; mkdir -m 700 ~/.openclaw
  cp -a ~/.openclaw.old-$STAMP/workspace ~/.openclaw/workspace
  cp -a ~/.openclaw.old-$STAMP/skills ~/.openclaw/skills
  echo kept: \$(ls ~/.openclaw/workspace | tr '\n' ' ')"

echo "3/6 Anthropic key, Telegram bot token and a new gateway token into Secret openclaw-env (never printed)"
ssh "$NODE" "python3 - ~/.openclaw.old-$STAMP" <<'PY' | ssh "$CP" "$KUBE patch secret openclaw-env --type merge --patch-file /dev/stdin" 
import json, secrets, sys, os
old = sys.argv[1]
auth = json.load(open(os.path.join(old, "agents/main/agent/auth-profiles.json")))
cfg = json.load(open(os.path.join(old, "openclaw.json")))
data = {"ANTHROPIC_API_KEY": auth["profiles"]["anthropic:default"]["key"],
        "OPENCLAW_GATEWAY_TOKEN": secrets.token_urlsafe(32)}
tg = (cfg.get("channels", {}).get("telegram") or {}).get("botToken")
if tg: data["TELEGRAM_BOT_TOKEN"] = tg
print(json.dumps({"stringData": data}))
PY

echo "4/6 one-off setup pod (onboard, UI origin, Paper Desk MCP, skills)"
scp -q "$HERE/setup-inside.sh" "$NODE:.openclaw/setup-inside.sh"
ssh "$CP" "$KUBE run openclaw-setup --image=ghcr.io/openclaw/openclaw:latest --image-pull-policy=IfNotPresent --restart=Never --overrides='{\"spec\":{\"nodeSelector\":{\"kubernetes.io/hostname\":\"$NODE\"},\"containers\":[{\"name\":\"openclaw-setup\",\"image\":\"ghcr.io/openclaw/openclaw:latest\",\"command\":[\"sleep\",\"1800\"],\"envFrom\":[{\"secretRef\":{\"name\":\"openclaw-env\"}}],\"volumeMounts\":[{\"name\":\"config\",\"mountPath\":\"/home/node/.openclaw\"}]}],\"volumes\":[{\"name\":\"config\",\"hostPath\":{\"path\":\"/home/hunter/.openclaw\",\"type\":\"Directory\"}}]}}'
  $KUBE wait --for=condition=Ready pod/openclaw-setup --timeout=600s
  $KUBE exec openclaw-setup -- sh /home/node/.openclaw/setup-inside.sh"

echo "5/6 clean up"
ssh "$NODE" "rm -f ~/.openclaw/setup-inside.sh"
ssh "$CP" "$KUBE delete pod openclaw-setup --wait=false"

echo "6/6 start OpenClaw"
ssh "$CP" "$KUBE scale deploy/openclaw --replicas=1 && $KUBE rollout status deploy/openclaw --timeout=600s"
echo "Done. Old setup: $NODE:~/.openclaw.old-$STAMP"
