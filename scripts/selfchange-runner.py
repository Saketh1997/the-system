#!/usr/bin/env python3
"""Self-change runner for The System (runs on machinegun as a user service; see docs/self-change.md).

Optimus can ask Claude to change The System by voice. Claude works in a copy (the "work" folder) inside the pod and
never runs anything here. This runner is the only thing that touches the real source and the live server:

  prepare  copy the source (~/LLM_Projects/the-system) into ROOT/work, minus secrets and build output, and record
           every file's hash in ROOT/manifest.json (outside the work folder, so Claude cannot change it)
  ship     after Saketh's spoken yes: check nothing changed underneath, back up the files about to change
           (ONE backup, the latest; the previous one is deleted), copy the change in, build the app if Android
           code changed (bumping its version), deploy (k8s/deploy.sh), drop the work folder
  discard  drop the work folder
  undo     put the backup back (and remove files the change added), rebuild/deploy, delete the backup

The pod asks by writing ROOT/request.json {action, id}; the runner answers in ROOT/host.json
{id, action, phase, message, at}. ROOT is ~/projects/claude-builds/self (the pod's /builds/self).
"""
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

HOME = Path.home()
ROOT = Path(os.environ.get("SELF_ROOT", HOME / "projects/claude-builds/self"))
SRC = Path(os.environ.get("SELF_SRC", HOME / "LLM_Projects/the-system"))
BACKUP = Path(os.environ.get("SELF_BACKUP", HOME / "backups/the-system-selfchange-latest"))
JAVA_HOME = os.environ.get("SELF_JAVA_HOME", str(HOME / ".local/jdk/jdk-21.0.13.1+2"))
WORK = ROOT / "work"
REQ = ROOT / "request.json"
HOST = ROOT / "host.json"
MANIFEST = ROOT / "manifest.json"
LOG = ROOT / "runner.log"

# Never copied into the work folder (secrets, build output, data) and never written back.
SKIP_DIRS = {"node_modules", ".git", "data", "dist", "build", ".gradle", ".kotlin", ".idea", "android", "screenshots", "__pycache__"}
SKIP_FILES = re.compile(r"(^|/)(\.env.*|.*\.(jks|keystore|apk|aab|db|db-wal|db-shm|log)|local\.properties)$")
MAX_FILE = 2 * 1024 * 1024


def log(msg):
    line = f"{time.strftime('%Y-%m-%d %H:%M:%S')} {msg}"
    print(line, flush=True)
    with open(LOG, "a") as f:
        f.write(line + "\n")


def write_json(p, obj):
    tmp = p.with_suffix(".tmp")
    tmp.write_text(json.dumps(obj, indent=1))
    tmp.replace(p)


def answer(req, phase, message, **extra):
    write_json(HOST, {"id": req.get("id"), "action": req.get("action"), "phase": phase, "message": message,
                      "at": time.strftime("%Y-%m-%dT%H:%M:%S%z"), **extra})
    log(f"{req.get('action')} {req.get('id')}: {phase}: {message}")


def files_of(base):
    out = {}
    for dirpath, dirnames, filenames in os.walk(base):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
        for name in filenames:
            p = Path(dirpath) / name
            rel = p.relative_to(base).as_posix()
            if SKIP_FILES.search(rel) or p.is_symlink() or not p.is_file() or p.stat().st_size > MAX_FILE:
                continue
            out[rel] = hashlib.sha256(p.read_bytes()).hexdigest()
    return out


def sha(p):
    return hashlib.sha256(p.read_bytes()).hexdigest() if p.is_file() else None


def changes():
    before = json.loads(MANIFEST.read_text())
    now = files_of(WORK)
    added = sorted(set(now) - set(before))
    modified = sorted(r for r in now if r in before and now[r] != before[r])
    deleted = sorted(set(before) - set(now))
    return before, now, added, modified, deleted


def run(cmd, cwd, timeout, env=None):
    r = subprocess.run(cmd, cwd=cwd, shell=True, capture_output=True, text=True, timeout=timeout,
                       env={**os.environ, **(env or {})})
    return r.returncode, (r.stdout + r.stderr)[-1500:]


def bump_app_version():
    """An app change needs a higher versionCode, or phones never take the update."""
    g = SRC / "android-app/app/build.gradle.kts"
    t = g.read_text()
    code = int(re.search(r"versionCode = (\d+)", t).group(1))
    name = re.search(r'versionName = "(\d+)\.(\d+)\.(\d+)"', t)
    t = t.replace(f"versionCode = {code}", f"versionCode = {code + 1}", 1)
    if name:
        a, b, c = name.groups()
        t = t.replace(name.group(0), f'versionName = "{a}.{b}.{int(c) + 1}"', 1)
    g.write_text(t)
    return f"{a}.{b}.{int(c) + 1}" if name else str(code + 1)


def build_and_deploy(android):
    if android:
        rc, out = run("./build.sh release", SRC / "android-app", 1800,
                      {"JAVA_HOME": JAVA_HOME, "PATH": f"{JAVA_HOME}/bin:{os.environ.get('PATH', '')}"})
        if rc != 0:
            return False, "the app did not build: " + out.strip().splitlines()[-1] if out.strip() else "the app did not build"
    rc, out = run("k8s/deploy.sh", SRC, 900)
    if rc != 0:
        return False, "deploy failed: " + (out.strip().splitlines()[-1] if out.strip() else f"exit {rc}")
    return True, ""


def restore_backup():
    meta = json.loads((BACKUP / "meta.json").read_text())
    for rel in meta["modified"] + meta["deleted"]:
        dst = SRC / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(BACKUP / "files" / rel, dst)
    for rel in meta["added"]:
        (SRC / rel).unlink(missing_ok=True)
    return meta


def prepare(req):
    if WORK.exists():
        shutil.rmtree(WORK)
    WORK.mkdir(parents=True)
    manifest = files_of(SRC)
    for rel in manifest:
        dst = WORK / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(SRC / rel, dst)
    os.symlink("/app/node_modules", WORK / "node_modules")  # the pod's installed packages, for npm test
    write_json(MANIFEST, manifest)
    answer(req, "prepared", f"{len(manifest)} files copied")


def ship(req):
    if not WORK.exists() or not MANIFEST.exists():
        return answer(req, "failed", "there is no change to ship")
    before, now, added, modified, deleted = changes()
    if not (added or modified or deleted):
        return answer(req, "failed", "the change is empty")
    conflicts = [r for r in modified + deleted if sha(SRC / r) != before[r]] + [r for r in added if (SRC / r).exists()]
    if conflicts:
        return answer(req, "failed", "the source changed since Claude started: " + ", ".join(conflicts[:5]))
    # One backup only: the latest.
    if BACKUP.exists():
        shutil.rmtree(BACKUP)
    (BACKUP / "files").mkdir(parents=True)
    for rel in modified + deleted:
        dst = BACKUP / "files" / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(SRC / rel, dst)
    android = any(r.startswith("android-app/") for r in added + modified + deleted)
    gradle = "android-app/app/build.gradle.kts"
    if android and gradle not in modified:
        modified_for_backup = BACKUP / "files" / gradle
        modified_for_backup.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(SRC / gradle, modified_for_backup)
    meta = {"id": req.get("id"), "added": added, "modified": modified + ([gradle] if android and gradle not in modified else []),
            "deleted": deleted, "android": android, "at": time.strftime("%Y-%m-%dT%H:%M:%S%z")}
    write_json(BACKUP / "meta.json", meta)
    for rel in added + modified:
        dst = SRC / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(WORK / rel, dst)
    for rel in deleted:
        (SRC / rel).unlink(missing_ok=True)
    version = bump_app_version() if android else None
    answer(req, "deploying", "building and deploying" if android else "deploying")
    ok, why = build_and_deploy(android)
    if not ok:
        restore_backup()
        ok2, why2 = build_and_deploy(android)
        shutil.rmtree(BACKUP, ignore_errors=True)
        return answer(req, "failed", f"{why}; put the old files back" + ("" if ok2 else f" but redeploying them failed too ({why2})"),
                      files=added + modified + deleted)
    shutil.rmtree(WORK, ignore_errors=True)
    MANIFEST.unlink(missing_ok=True)
    answer(req, "shipped", f"live: {len(added + modified + deleted)} files" + (f", app {version} published" if version else ""),
           files=added + modified + deleted, app_version=version)


def discard(req):
    shutil.rmtree(WORK, ignore_errors=True)
    MANIFEST.unlink(missing_ok=True)
    answer(req, "discarded", "the change was thrown away")


def undo(req):
    if not (BACKUP / "meta.json").exists():
        return answer(req, "failed", "there is no backup to go back to")
    meta = restore_backup()
    if meta.get("android"):
        # The restored file has the version from before the change (N); the change shipped N+1. Phones only take
        # a higher number, so the old code goes out as N+2.
        bump_app_version()
        bump_app_version()
    ok, why = build_and_deploy(meta.get("android"))
    if not ok:
        return answer(req, "failed", f"restored the files but {why}")
    shutil.rmtree(BACKUP, ignore_errors=True)
    answer(req, "undone", f"change {meta.get('id')} undone", files=meta["added"] + meta["modified"] + meta["deleted"])


def main():
    ROOT.mkdir(parents=True, exist_ok=True)
    log(f"runner started (source {SRC})")
    while True:
        if REQ.exists():
            try:
                req = json.loads(REQ.read_text())
            except Exception:
                time.sleep(1)
                continue
            REQ.unlink(missing_ok=True)
            act = {"prepare": prepare, "ship": ship, "discard": discard, "undo": undo}.get(req.get("action"))
            try:
                if act:
                    act(req)
                else:
                    answer(req, "failed", f"unknown action {req.get('action')}")
            except Exception as e:
                answer(req, "failed", f"runner error: {e}")
        time.sleep(3)


if __name__ == "__main__":
    sys.exit(main())
