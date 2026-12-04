#!/usr/bin/env bash
# The System on k3s. Run on machinegun from ~/LLM_Projects/the-system (the source; the laptop copy is gone).
#   k8s/deploy.sh                  copy code to machinegun, deps if the lockfile changed, apply manifest + config, restart
#   k8s/deploy.sh migrate-cutlog   ONE TIME: copy the Cut Log database + app token into The System, stop cutlog,
#                                  move NodePort 30880 (the phone's address) to The System
#   k8s/deploy.sh logs             follow the logs
#   k8s/deploy.sh status           level, XP and attributes as JSON
#   k8s/deploy.sh app-token        print the app token for the phone's gear menu
#   k8s/deploy.sh rotate-app-token make a new app token on purpose (the phone then needs it)
#
# Claude token and the APP_TOKEN seed come from cutlog-secrets (shared with Chip; `cd ../cutlog && k8s/deploy.sh claude-token`
# still replaces it). The app token itself lives in /data/app_token, so redeploys never log the phone out.
set -euo pipefail
cd "$(dirname "$0")/.."
NODE=${NODE:-huntersmachinegun}      # runs the pod; the app folder is hostPath-mounted from here
ME=$(hostname | tr A-Z a-z)
# control plane with kubectl; machinegun does not resolve its name, so use its Tailscale IP there
if [ "$ME" = huntersmachinegun ]; then CP=${CP:-hunter@100.106.106.104}; else CP=${CP:-hunter-inspiron}; fi
DIR=projects/the-system
KUBE='export KUBECONFIG=~/.kube/config;'

# Run on the control plane: directly when this script already runs there, else over ssh. (~/projects is shared
# with the Inspiron and machinegun, so the script can be started on any of the three machines.)
oncp() {
  if [ "$ME" = "$(echo "${CP#*@}" | tr A-Z a-z)" ]; then bash -c "$1"; else ssh "$CP" "$1"; fi
}
# Run on the node that hosts the app folder: directly when this is that node (it cannot ssh to itself).
# (From the home folder, like ssh: the commands use paths relative to it.)
onnode() { if [ "$ME" = "$NODE" ]; then (cd ~ && bash -c "$1"); else ssh "$NODE" "$1"; fi; }
nodedest() { if [ "$ME" = "$NODE" ]; then echo "$HOME/$DIR/"; else echo "$NODE:$DIR/"; fi; }
if ! oncp "true" 2>/dev/null; then echo "Cannot reach $CP over ssh from $(hostname). Run this from the laptop, or set CP=..."; exit 1; fi

restart() { oncp "$KUBE kubectl -n tools rollout restart deploy/the-system && kubectl -n tools rollout status deploy/the-system --timeout=180s"; }

apply() {
  # 30880 belongs to the old cutlog Service until migrate-cutlog removes it.
  local port=30880
  if oncp "$KUBE kubectl -n tools get svc cutlog" >/dev/null 2>&1; then port=30881; fi
  oncp "mkdir -p ~/k8s/the-system"
  sed "s/__NODEPORT__/$port/" k8s/the-system.yaml | oncp "cat > ~/k8s/the-system/the-system.yaml"
  if [ "$(hostname | tr A-Z a-z)" = "$(echo "$CP" | tr A-Z a-z)" ]; then cp -f config/plan.md config/skills.json config/ui.json ~/k8s/the-system/; else scp -q config/plan.md config/skills.json config/ui.json "$CP:k8s/the-system/"; fi
  oncp "$KUBE cd ~/k8s/the-system &&
    kubectl -n tools get secret the-system-secrets >/dev/null 2>&1 ||
      kubectl -n tools create secret generic the-system-secrets --from-literal=INGEST_TOKEN=\$(openssl rand -hex 24)
    kubectl -n tools create configmap the-system-config --from-file=plan.md=plan.md --from-file=skills.json=skills.json --from-file=ui.json=ui.json --dry-run=client -o yaml | kubectl apply -f - &&
    kubectl apply -f the-system.yaml"
  echo "NodePort $port"
}

case "${1:-deploy}" in
deploy)
  onnode "mkdir -p ~/projects/claude-builds"   # ask_claude build jobs (hostPath in the manifest)
  rsync -a --exclude='*:Zone.Identifier' --exclude node_modules --exclude data --exclude .env \
        --exclude android --exclude android-app --exclude .git --exclude test ./ "$(nodedest)"
  # Dependencies: same lockfile as Cut Log, so copy its installed node_modules the first time (npm ci over NFS takes ~10 min).
  onnode "cd $DIR && cmp -s package-lock.json node_modules/.lock-copy 2>/dev/null || {
      if [ ! -d node_modules ] && [ -d ../cutlog/node_modules ] &&
         python3 -c 'import json,sys; d=lambda p: json.load(open(p))[\"dependencies\"]; sys.exit(d(\"package.json\") != d(\"../cutlog/package.json\"))'; then
        echo 'same dependencies as cutlog: copying its node_modules'; cp -a ../cutlog/node_modules node_modules
      else
        echo 'npm ci on $NODE (slow)'
        docker run --rm -u 1000:1000 -e HOME=/tmp -e npm_config_cache=/tmp/npm -v \$PWD:/app -w /app \
          node:22-bookworm-slim npm ci --omit=dev --no-audit --no-fund
      fi
      cp package-lock.json node_modules/.lock-copy; }"
  apply
  restart
  ;;

migrate-cutlog)
  if ! out=$(oncp "$KUBE kubectl -n tools get deploy cutlog -o name" 2>&1); then
    if grep -q NotFound <<<"$out"; then echo "No cutlog deployment. Nothing to migrate."; else echo "kubectl failed on $CP: $out"; fi
    exit 1
  fi
  oncp "$KUBE set -euo pipefail
    OLD=\$(kubectl -n tools get pod -l app=cutlog --field-selector=status.phase=Running -o jsonpath='{.items[0].metadata.name}')
    NEW=\$(kubectl -n tools get pod -l app=the-system --field-selector=status.phase=Running -o jsonpath='{.items[0].metadata.name}')
    echo \"cutlog pod \$OLD -> the-system pod \$NEW\"
    if kubectl -n tools exec \$NEW -- node -e \"const d=new (require('node:sqlite').DatabaseSync)('/data/system.db');process.exit(d.prepare('SELECT COUNT(*) n FROM foods').get().n>0?3:0)\" 2>/dev/null; then :; else
      echo 'The System already has food rows. Not migrating (would duplicate). Check by hand.'; exit 1; fi
    # consistent copy of the live database (WAL-safe), then stream it and the app token over; nothing touches local disk
    kubectl -n tools exec \$OLD -- node -e \"require('fs').rmSync('/data/snapshot.db',{force:true});new (require('node:sqlite').DatabaseSync)('/data/cutlog.db').exec(\\\"VACUUM INTO '/data/snapshot.db'\\\")\" 2>/dev/null
    kubectl -n tools exec \$OLD -- cat /data/snapshot.db | kubectl -n tools exec -i \$NEW -- sh -c 'cat > /data/cutlog-import.db'
    kubectl -n tools exec \$OLD -- cat /data/app_token | kubectl -n tools exec -i \$NEW -- sh -c 'umask 077; cat > /data/app_token'
    kubectl -n tools exec \$OLD -- rm -f /data/snapshot.db
    # stop cutlog (deployment and its data are kept, scaled to 0, for rollback) and free NodePort 30880
    kubectl -n tools scale deploy/cutlog --replicas=0
    kubectl -n tools delete svc cutlog"
  apply      # now on 30880
  restart    # imports cutlog-import.db on start and scores the history
  oncp "$KUBE kubectl -n tools logs deploy/the-system | grep -E 'import|xp|listening'"
  ;;

logs)   oncp "$KUBE kubectl -n tools logs -f deploy/the-system" ;;
status) oncp "$KUBE kubectl -n tools exec deploy/the-system -- node -e \"fetch('http://localhost:8080/api/xp/summary',{headers:{Authorization:'Bearer '+require('fs').readFileSync('/data/app_token','utf8').trim()}}).then(r=>r.text()).then(console.log)\"" ;;
app-token) oncp "$KUBE kubectl -n tools exec deploy/the-system -- cat /data/app_token" ;;
rotate-app-token)
  N=$(openssl rand -hex 24)
  oncp "$KUBE kubectl -n tools exec deploy/the-system -- sh -c 'umask 077; echo $N > /data/app_token'"
  restart
  echo "New app token (paste it in the phone's gear menu): $N"
  ;;
*) sed -n 2,12p "$0"; exit 1 ;;
esac
