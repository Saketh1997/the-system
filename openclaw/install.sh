#!/usr/bin/env bash
# Set up OpenClaw as the Jarvis agent over The System, Vikunja and Paper Desk. Run from the laptop.
#   openclaw/install.sh          back up ~/.openclaw, copy skills, patch openclaw.json, make Secret openclaw-env,
#                                give paper-desk-mcp an internal token, apply k8s/openclaw.yaml (starts the pod)
# Safe to run again: existing secrets keep their tokens.
set -euo pipefail
cd "$(dirname "$0")/.."
NODE=huntersmachinegun
CP=hunter-inspiron
KUBE='export KUBECONFIG=~/.kube/config;'
STAMP=$(date +%Y%m%d-%H%M%S)

echo "1/5 backup of ~/.openclaw on $NODE"
ssh "$NODE" "tar czf ~/openclaw-backup-$STAMP.tgz --exclude=.openclaw/plugin-runtime-deps -C ~ .openclaw && ls -la ~/openclaw-backup-$STAMP.tgz"

echo "2/5 skills and openclaw.json"
scp -qr openclaw/skills/the-system openclaw/skills/vikunja "$NODE:.openclaw/skills/"
scp -q openclaw/configure.py "$NODE:/tmp/openclaw-configure.py"
ssh "$NODE" "python3 /tmp/openclaw-configure.py && rm /tmp/openclaw-configure.py"

echo "3/5 Secret openclaw-env (tokens copied inside the cluster, never printed)"
ssh "$CP" "$KUBE set -e
  if ! kubectl -n default get secret openclaw-env >/dev/null 2>&1; then
    sys_tok=\$(kubectl -n tools exec deploy/the-system -- cat /data/app_token)
    vk_tok=\$(kubectl -n tools get secret quest-agent -o jsonpath='{.data.VIKUNJA_TOKEN}' | base64 -d)
    pd_tok=\$(openssl rand -hex 24)
    kubectl -n default create secret generic openclaw-env \
      --from-literal=SYSTEM_URL=http://the-system.tools.svc.cluster.local \
      --from-literal=SYSTEM_TOKEN=\"\$sys_tok\" \
      --from-literal=VIKUNJA_URL=http://vikunja.tools.svc.cluster.local:3456 \
      --from-literal=VIKUNJA_TOKEN=\"\$vk_tok\" \
      --from-literal=PAPERDESK_MCP_TOKEN=\"\$pd_tok\"
    echo created openclaw-env
  else echo openclaw-env exists, kept; fi"

echo "4/5 paper-desk-mcp accepts that token from inside the cluster"
# the updated server (INTERNAL_TOKEN support); its home is ml-from-scratch/mcp on $NODE (mounted by the pod)
MCP_FILE=${MCP_FILE:-/tmp/claude-1000/-home-hunter-projects-sleep-lite/822cf677-aefa-4424-b56d-644f77fedc63/scratchpad/mcp/paper_desk_mcp.py}
ssh "$NODE" "cp ~/Personal_Projects/ml-from-scratch/mcp/paper_desk_mcp.py ~/paper-desk-mcp/paper_desk_mcp.py.bak-$STAMP"
scp -q "$MCP_FILE" "$NODE:Personal_Projects/ml-from-scratch/mcp/paper_desk_mcp.py"
ssh "$CP" "$KUBE set -e
  pd_tok=\$(kubectl -n default get secret openclaw-env -o jsonpath='{.data.PAPERDESK_MCP_TOKEN}')
  kubectl -n tools patch secret paper-desk-mcp --type merge -p \"{\\\"data\\\":{\\\"INTERNAL_TOKEN\\\":\\\"\$pd_tok\\\"}}\"
  kubectl -n tools rollout restart deploy/paper-desk-mcp   # it loads the whole Secret (envFrom)
  kubectl -n tools rollout status deploy/paper-desk-mcp --timeout=180s"

echo "5/5 OpenClaw deployment"
ssh "$CP" "mkdir -p ~/k8s/openclaw && cat > ~/k8s/openclaw/openclaw.yaml" < k8s/openclaw.yaml
ssh "$CP" "$KUBE kubectl apply -f ~/k8s/openclaw/openclaw.yaml && kubectl -n default rollout status deploy/openclaw --timeout=600s"
echo "done. Logs: ssh $CP 'KUBECONFIG=~/.kube/config kubectl -n default logs -f deploy/openclaw'"
