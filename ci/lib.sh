#!/usr/bin/env bash
# Helpers for ci/run.sh. Sourced, never executed. Works with macOS bash 3.2.
# shellcheck disable=SC2034  # variables here are read by run.sh

# --- paths and owner-rule environment ---------------------------------------
# Everything a run writes (temp files, caches, browsers) stays inside the repo's
# git-ignored .local-ci/scratch/local-streaming, unless the caller already set it.
ci_init_env() {
    PROJECT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
    REPO_ROOT=$(git -C "$PROJECT_DIR" rev-parse --show-toplevel 2>/dev/null || (cd "$PROJECT_DIR/.." && pwd))
    SCRATCH=${CI_SCRATCH:-$REPO_ROOT/.local-ci/scratch/local-streaming}
    mkdir -p "$SCRATCH/tmp" "$SCRATCH/worker-tmp" "$SCRATCH/npm-cache" "$SCRATCH/pw-browsers"
    export TMPDIR=${TMPDIR:-$SCRATCH/tmp}
    export WORKER_TMP_DIR=${WORKER_TMP_DIR:-$SCRATCH/worker-tmp}
    export npm_config_cache=${npm_config_cache:-$SCRATCH/npm-cache}
    export PLAYWRIGHT_BROWSERS_PATH=${PLAYWRIGHT_BROWSERS_PATH:-$SCRATCH/pw-browsers}
    export E2E_SCRATCH=${E2E_SCRATCH:-$SCRATCH/e2e}
    # The docker CLI keeps its config (and the compose plugin path) here, not in ~/.docker.
    if [ -z "${DOCKER_CONFIG:-}" ]; then
        export DOCKER_CONFIG=$REPO_ROOT/.local-ci/scratch/docker-config
        if [ ! -f "$DOCKER_CONFIG/config.json" ] && [ -d "$HOME/.docker/cli-plugins" ]; then
            mkdir -p "$DOCKER_CONFIG"
            printf '{"cliPluginsExtraDirs":["%s/.docker/cli-plugins"]}\n' "$HOME" > "$DOCKER_CONFIG/config.json"
        fi
    fi
    if [ -z "${DOCKER_HOST:-}" ] && [ -S "$HOME/.docker/run/docker.sock" ]; then
        export DOCKER_HOST=unix://$HOME/.docker/run/docker.sock
    fi
    # ffmpeg is needed by the transcode and live tests.
    command -v ffmpeg > /dev/null 2>&1 || PATH=/usr/local/bin:/opt/homebrew/bin:$PATH
    export PATH
    export COMPOSE_PROJECT_NAME=${COMPOSE_PROJECT_NAME:-streamlab-ci}

    API_PORT=8080
    WEB_PORT=3000
    PG_PORT=5433
    S3_PORT=9000
    CI_DB=streamlab_ci
    PG_ADMIN_URL=postgresql://streamlab:streamlab@localhost:$PG_PORT/postgres
    CI_DB_URL=postgresql://streamlab:streamlab@localhost:$PG_PORT/$CI_DB
    export STREAMLAB_PG_URL=$PG_ADMIN_URL
}

# --- small utilities ---------------------------------------------------------
say() { printf '%s\n' "$*"; }
log_step() { printf '\n== %s\n' "$*"; }

# disk_free_kb: free KB under the repo; prints nothing and returns 1 when df gives no number.
disk_free_kb() {
    local kb
    kb=$(df -k "$REPO_ROOT" 2> /dev/null | awk 'NR == 2 { print $4 }')
    case $kb in
        '' | *[!0-9]*) return 1 ;;
    esac
    echo "$kb"
}

# disk_low: succeeds (and sets DISK_MSG) when free disk is below 5 GB or cannot be read.
# Fails closed: an unreadable df counts as low disk.
disk_low() {
    local kb
    if ! kb=$(disk_free_kb); then
        DISK_MSG="free disk unknown (df gave no number), stopping to be safe"
        return 0
    fi
    if [ "$kb" -lt $((5 * 1024 * 1024)) ]; then
        DISK_MSG="low disk ($((kb / 1024 / 1024)) GB free, need 5 GB)"
        return 0
    fi
    return 1
}

# rm_scratch_dir <path>: rm -rf, but only for a path strictly inside $SCRATCH (no ".." parts).
rm_scratch_dir() {
    local d=${1:-}
    case $d in
        *..*)
            echo "refusing to delete $d: contains '..'" >&2
            return 1
            ;;
    esac
    case $d in
        "$SCRATCH"/?*) rm -rf "$d" ;;
        *)
            echo "refusing to delete $d: outside the scratch root ${SCRATCH:-<unset>}" >&2
            return 1
            ;;
    esac
}

port_open() { (exec 3<> "/dev/tcp/127.0.0.1/$1") 2> /dev/null; }

docker_ok() { docker info > /dev/null 2>&1; }

compose() { docker compose -f "$PROJECT_DIR/infra/compose.yaml" "$@"; }

# in_dir <dir> <cmd...>: run a command in a directory without moving the caller.
in_dir() {
    local d=$1
    shift
    (cd "$d" && "$@")
}

# step <label> <dir> <cmd...>: run one check inside a stage; a failure marks the
# stage failed but the remaining checks still run.
step() {
    local label=$1 d=$2 rc=0
    shift 2
    log_step "$label"
    in_dir "$d" "$@" || rc=$?
    if [ "$rc" -ne 0 ]; then
        echo "-- FAILED ($rc): $label"
        STAGE_RC=1
    fi
    return 0
}

# --- backends ------------------------------------------------------------------
backend_kind() {
    local d=$PROJECT_DIR/backends/$1
    if [ -f "$d/package.json" ]; then echo node
    elif [ -f "$d/pyproject.toml" ]; then echo python
    elif [ -f "$d/go.mod" ]; then echo go
    else echo none; fi
}

detect_backends() {
    local d n out=""
    if [ -n "${CI_BACKENDS:-}" ]; then
        echo "$CI_BACKENDS" | tr ',' ' '
        return
    fi
    for d in "$PROJECT_DIR"/backends/*/; do
        [ -d "$d" ] || continue
        n=$(basename "$d")
        [ "$(backend_kind "$n")" != none ] && out="$out $n"
    done
    echo "$out"
}

ensure_deps() {
    local d=$1
    [ -d "$d/node_modules" ] && return 0
    log_step "npm ci (${d#"$PROJECT_DIR"/})"
    in_dir "$d" npm ci --no-audit --no-fund --loglevel=error
}

# --- reachability --------------------------------------------------------------
services_reachable() { port_open "$PG_PORT" && port_open "$S3_PORT"; }

wait_http() { # <url> <seconds> <pid-to-watch>
    local url=$1 limit=$2 pid=$3 i=0
    while [ "$i" -lt "$limit" ]; do
        curl -s -o /dev/null --max-time 2 "$url" && return 0
        kill -0 "$pid" 2> /dev/null || { echo "process $pid exited before $url answered"; return 1; }
        sleep 1
        i=$((i + 1))
    done
    echo "timed out after ${limit}s waiting for $url"
    return 1
}

wait_ok() { # like wait_http but requires a 2xx (for /readyz)
    local url=$1 limit=$2 pid=$3 i=0
    while [ "$i" -lt "$limit" ]; do
        curl -sf -o /dev/null --max-time 2 "$url" && return 0
        kill -0 "$pid" 2> /dev/null || { echo "process $pid exited before $url was ready"; return 1; }
        sleep 1
        i=$((i + 1))
    done
    echo "timed out after ${limit}s waiting for $url"
    return 1
}

# --- background processes --------------------------------------------------------
BG_PIDS=""

# start_bg <name> <dir> <cmd...>: logs to $RUN_DIR/<name>.log; sets BG_LAST to the pid.
start_bg() {
    local name=$1 d=$2
    shift 2
    (cd "$d" && exec "$@") > "$RUN_DIR/$name.log" 2>&1 &
    BG_LAST=$!
    BG_PIDS="$BG_PIDS $BG_LAST"
}

kill_tree() {
    local pid=$1 child
    for child in $(pgrep -P "$pid" 2> /dev/null); do kill_tree "$child"; done
    kill "$pid" 2> /dev/null
}

stop_bg() {
    local pid i
    for pid in $BG_PIDS; do
        kill_tree "$pid"
    done
    for pid in $BG_PIDS; do
        i=0
        while kill -0 "$pid" 2> /dev/null && [ "$i" -lt 10 ]; do
            sleep 0.5
            i=$((i + 1))
        done
        kill -9 "$pid" 2> /dev/null
        wait "$pid" 2> /dev/null
    done
    BG_PIDS=""
}

# --- the app under test -----------------------------------------------------------
# reset_ci_db: fresh streamlab_ci (also resets the signup rate limits the suites use up).
reset_ci_db() {
    in_dir "$PROJECT_DIR/backends/ts" node --import tsx ../../ci/db-reset.mjs "$CI_DB"
}

ensure_test_db() { # streamlab_test exists on fresh volumes (initdb.sql); create it if a volume predates that
    in_dir "$PROJECT_DIR/backends/ts" node --import tsx ../../ci/db-reset.mjs streamlab_test --ensure
}

# start_backend <name>: starts the API and worker of one backend against streamlab_ci.
start_backend() {
    local be=$1 kind
    kind=$(backend_kind "$be")
    if [ "$kind" != node ]; then
        echo "no runner for $kind backend '$be' yet (phase 1 only knows the TypeScript backend)"
        return 1
    fi
    port_open "$API_PORT" && { echo "port $API_PORT is busy; stop whatever listens there"; return 1; }
    mkdir -p "$PROJECT_DIR/.data/recordings"
    export DATABASE_URL=$CI_DB_URL
    export RECORDINGS_DIR=$PROJECT_DIR/.data/recordings
    ensure_deps "$PROJECT_DIR/backends/$be" || return 1
    start_bg "api-$be" "$PROJECT_DIR/backends/$be" node --import tsx src/server.ts
    API_PID=$BG_LAST
    wait_ok "http://localhost:$API_PORT/readyz" 60 "$API_PID" || return 1
    start_bg "worker-$be" "$PROJECT_DIR/backends/$be" node --import tsx src/worker/main.ts
    sleep 2
    kill -0 "$BG_LAST" 2> /dev/null || { echo "worker exited at start; see worker-$be.log"; return 1; }
    return 0
}

# --- report ---------------------------------------------------------------------------
# write_report: stages.tsv (name, status, seconds, log, note) -> report.json, report.md, latest symlink.
write_report() {
    local total=$1
    CI_RUN_DIR=$RUN_DIR CI_MODE_NAME=$MODE CI_BACKEND_LIST="$BACKENDS" CI_TOTAL=$total CI_STARTED=$STARTED_AT \
        node -e '
const fs = require("fs");
const dir = process.env.CI_RUN_DIR;
const rows = fs.existsSync(dir + "/stages.tsv") ? fs.readFileSync(dir + "/stages.tsv", "utf8").split("\n").filter(Boolean) : [];
const stages = rows.map((r) => {
  const [name, status, seconds, log, note] = r.split("\t");
  const s = { name, status, seconds: Number(seconds), log };
  if (note) s.note = note;
  return s;
});
const report = {
  started_at: process.env.CI_STARTED,
  mode: process.env.CI_MODE_NAME,
  stages,
  backends: process.env.CI_BACKEND_LIST.split(/\s+/).filter(Boolean),
  total_seconds: Number(process.env.CI_TOTAL),
};
fs.writeFileSync(dir + "/report.json", JSON.stringify(report, null, 2) + "\n");
const label = (s) => (s.status === "skip" && s.note ? "skip: " + s.note : s.note ? s.status + " (" + s.note + ")" : s.status);
const md = [
  "# streamlab ci (" + report.mode + ")",
  "",
  "Started " + report.started_at + ", " + report.total_seconds + " s, backends: " + (report.backends.join(", ") || "none"),
  "",
  "| Stage | Result | Seconds | Log |",
  "| --- | --- | ---: | --- |",
  ...stages.map((s) => "| " + s.name + " | " + label(s) + " | " + s.seconds + " | " + s.log + " |"),
  "",
];
fs.writeFileSync(dir + "/report.md", md.join("\n"));
'
    ln -sfn "$(basename "$RUN_DIR")" "$PROJECT_DIR/.ci/latest"
}
