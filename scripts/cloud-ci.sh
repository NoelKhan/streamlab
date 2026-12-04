#!/usr/bin/env bash
# Start the manual streamlab cloud CI (.github/workflows/streamlab-ci.yml), watch it, and
# download its report to streamlab/.ci/cloud-<run id>/.
#
#   scripts/cloud-ci.sh [--stages a,b] [--backends ts] [--ref <branch>] [--yes]
#
# The branch must already be pushed. Self-made is private, so the run is billed; the script
# prints an estimate (last local run x ${CLOUD_FACTOR:-1.5}, plus 3 min setup) and asks first.
set -euo pipefail

STAGES=all BACKENDS=all REF="" YES=0
while [ $# -gt 0 ]; do
    case "$1" in
        --stages) STAGES=${2:?--stages needs a value}; shift 2 ;;
        --backends) BACKENDS=${2:?--backends needs a value}; shift 2 ;;
        --ref) REF=${2:?--ref needs a value}; shift 2 ;;
        --yes) YES=1; shift ;;
        -h | --help) sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) echo "usage: cloud-ci.sh [--stages a,b] [--backends ts] [--ref <branch>] [--yes]" >&2; exit 2 ;;
    esac
done

PROJECT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$PROJECT_DIR"

if ! gh auth status >/dev/null 2>&1; then
    echo "gh is not signed in. Run: gh auth login" >&2
    exit 1
fi

if [ -z "$REF" ]; then
    REF=$(git rev-parse --abbrev-ref HEAD)
    if [ "$REF" = HEAD ]; then
        echo "HEAD is detached; pass --ref <branch>. Nothing was started." >&2
        exit 1
    fi
fi
remote_sha=$(git ls-remote origin "refs/heads/$REF" | awk '{print $1}')
if [ -z "$remote_sha" ]; then
    echo "Branch '$REF' is not on origin. Push it first; nothing was started." >&2
    exit 1
fi
local_sha=$(git rev-parse --verify -q "refs/heads/$REF" || true)
if [ -n "$local_sha" ] && [ "$local_sha" != "$remote_sha" ]; then
    echo "Warning: local '$REF' (${local_sha:0:8}) differs from origin (${remote_sha:0:8}); the cloud run uses origin."
fi

estimate="unknown (no local run yet)"
report=.ci/latest/report.json
if [ -f "$report" ]; then
    total=$(node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(r.stages.reduce((a,s)=>a+(s.seconds||0),0))' "$report" 2>/dev/null || true)
    if [ -n "$total" ]; then
        estimate=$(awk -v t="$total" -v f="${CLOUD_FACTOR:-1.5}" 'BEGIN{m=t*f/60; c=int(m); if(m>c)c++; print c+3}')
    fi
fi
echo "Self-made is private: this run is billed against your 3,000-minute allowance (~$estimate min)"
echo "Ref: $REF  stages: $STAGES  backends: $BACKENDS"

if [ "$YES" != 1 ]; then
    printf 'Start it? [y/N] '
    read -r answer || answer=n
    case "$answer" in
        y | Y | yes | YES) ;;
        *) echo "Cancelled"; exit 0 ;;
    esac
fi

# gh 2.14 has no --event flag on `gh run list`; filter on the event field instead.
latest_run_id() {
    gh run list --workflow streamlab-ci.yml --branch "$REF" --limit 5 --json databaseId,event \
        --jq '[.[] | select(.event == "workflow_dispatch")][0].databaseId // empty' 2>/dev/null || true
}
before_id=$(latest_run_id)

gh workflow run streamlab-ci.yml --ref "$REF" -f "stages=$STAGES" -f "backends=$BACKENDS"

run_id=""
for _ in 1 2 3 4 5 6 7 8 9 10; do
    sleep 3
    candidate=$(latest_run_id)
    if [ -n "$candidate" ] && [ "$candidate" != "$before_id" ]; then
        run_id=$candidate
        break
    fi
done
if [ -z "$run_id" ]; then
    echo "Started, but could not find the run id. See: gh run list --workflow streamlab-ci.yml" >&2
    exit 1
fi
echo "Run $run_id started. Watching..."

status=0
gh run watch "$run_id" --exit-status || status=$?

dest=.ci/cloud-$run_id
if gh run download "$run_id" -n streamlab-ci-report -D "$dest"; then
    echo "Report: $PROJECT_DIR/$dest"
else
    echo "Could not download the report artifact for run $run_id." >&2
    [ "$status" -ne 0 ] || status=1
fi
exit "$status"
