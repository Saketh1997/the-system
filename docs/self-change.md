# Self-change: Optimus changes The System by voice (2026-12-09)

Saketh says "Optimus, change yourself so that ...". Claude edits a copy, Optimus reads him a summary, and nothing goes
live until he says yes.

## Flow
1. `change_optimus {request}` (src/selfchange.js) asks the runner to make a copy, then runs Claude (Agent SDK, in the pod)
   in `/builds/self/work` (= machinegun `~/projects/claude-builds/self/work`).
2. Claude's limits: file tools only inside the copy (not node_modules); commands only `node --check <file>`,
   `node --test <files>`, `npm test`; no web tools, no other commands (so no network tools, kubectl or ssh).
   The copy has no secrets (no .env, keystore, android/, data/). Claude cannot build the Android app; the ship step does.
3. Done: the job is `ready`; the summary is posted in Optimus chat. `optimus_change status` reads it.
4. `optimus_change ship`: first call returns a question; only a later turn with his yes (within 15 min, his words must
   say yes/ship it) and `confirmed: true` ships. Same for `undo`. `discard` needs no yes.
5. The runner (`scripts/selfchange-runner.py`, user service `the-system-selfchange` on machinegun) ships:
   - refuses if the source changed underneath since the copy was made;
   - backs up the files about to change to `~/backups/the-system-selfchange-latest` (ONE backup: the previous is deleted);
   - copies the change into `~/LLM_Projects/the-system`; if `android-app/` changed it bumps the app version and runs
     `android-app/build.sh` (JDK at ~/.local/jdk/jdk-21.0.13.1+2);
   - runs `k8s/deploy.sh` (restarts the pod). A failed build or deploy puts the old files back and redeploys.
6. `undo` restores the backup (removing files the change added), bumps the app version twice if it was an app change
   (phones only install a higher version), deploys, and deletes the backup.

## Files
- `ROOT/request.json` (pod -> runner), `ROOT/host.json` (runner -> pod), `ROOT/manifest.json` (hashes of the copy
  when it was made), `ROOT/runner.log`. ROOT = machinegun `~/projects/claude-builds/self`.
- Service: `systemctl --user status the-system-selfchange` on machinegun; unit in `k8s/the-system-selfchange.service`.

## Notes
- One change at a time: a new request is refused while one is running or waiting for his yes.
- A server restart stops a running Claude job (marked failed); the ship/undo result is announced after the restart.
- Tests Claude writes run in the pod and could in principle open network connections; the command allowlist only
  stops other programs. Nothing it writes runs on machinegun until he ships it.
