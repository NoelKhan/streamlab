#!/usr/bin/env bash
# streamlab local CI: the single entry point (`make ci` calls it; the repo's local-ci
# gate and sweeps call it with --fast through scripts/ci/check-project.sh).
#
#   ci/run.sh [--fast]
#
# Stages, in order: preflight static unit services contract e2e live images audit teardown.
# Every stage runs even after an earlier one failed, except that a failing preflight or
# services stage (or less than 5 GB free disk) skips the rest and goes straight to teardown.
# Each stage is timed and logged to .ci/<YYYYmmdd-HHMMSS>/<stage>.log; the run ends with
# report.json and report.md there and a .ci/latest symlink. Exit status is non-zero if
# any stage failed.
#
# --fast  preflight, static, unit, and contract (backend ts only) when `docker info`
#         works AND the services (Postgres, S3) are already up. It never starts Docker or
#         the compose services, so it is what the pre-push gate runs. Without them the
#         contract stage is shown as "skip: docker not running" / "skip: services not running".
#
# Environment:
#   STAGES=static,unit      comma list of stages (default: all; images only if CI_IMAGES=1)
#   CI_BACKENDS=ts          backends to test (default: every backends/* with a package.json,
#                           pyproject.toml or go.mod)
#   E2E_BACKEND=ts          backend the e2e and live stages run against
#   CI_MATRIX=full          with two or more backends, test every API/worker pair (not in phase 1)
#   CI_IMAGES=1             also run the images stage (docker build --no-cache; teardown removes only
#                           the streamlab-ci-*:run-<pid> images this run tagged)
#   CI_PRUNE=1              teardown also runs `docker builder prune` (off by default: shared Docker)
#   COMPOSE_PROJECT_NAME    compose project for the CI services (default streamlab-ci)
#   CI_PORT_OFFSET          reserved, unused in phase 1
#   CI_SCRATCH              scratch dir for TMPDIR, npm cache, browsers
#                           (default <repo>/.local-ci/scratch/local-streaming)
#
# The CI services use the same host ports as `make services-up` (5433, 9000, 1935, 8888, 9997),
# so stop the dev stack (`make services-down`) before a full run. Contract, e2e and live
# start from a freshly recreated streamlab_ci database (the signup rate limit is 10 per
# IP per 15 minutes).
set -o pipefail

# shellcheck source=/dev/null
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

MODE=full
case "${1:-}" in
    --fast) MODE=fast ;;
    "") ;;
    -h | --help) sed -n '2,/^set -o/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "usage: ci/run.sh [--fast]" >&2; exit 2 ;;
esac

ci_init_env
cd "$PROJECT_DIR" || exit 2

ALL_STAGES="preflight static unit services contract e2e live images audit teardown"
FAST_STAGES="preflight static unit contract"
E2E_BACKEND=${E2E_BACKEND:-ts}
BACKENDS=$(detect_backends)
export STARTED_AT
STARTED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
RUN_ID=$(date +%Y%m%d-%H%M%S)
mkdir -p "$PROJECT_DIR/.ci"
RUN_DIR=$PROJECT_DIR/.ci/$RUN_ID
mkdir -p "$RUN_DIR"
: > "$RUN_DIR/stages.tsv"

SERVICES_UP=0           # the services stage succeeded in this run
SERVICES_OWNED=0        # this run started the compose project, so teardown removes it
BACKEND_UNIT_PENDING=0  # backend unit tests were waiting for services
IMAGES_BUILT=""
ANY_FAIL=0
HALT_REASON=""
TEARDOWN_DONE=0
REPORT_DONE=0

want_stage() {
    local s=$1 list
    if [ -n "${STAGES:-}" ]; then
        list=",${STAGES// /},"
        case "$list" in *",$s,"*) ;; *) return 1 ;; esac
    else
        [ "$s" = images ] && [ "${CI_IMAGES:-0}" != 1 ] && return 1
    fi
    if [ "$MODE" = fast ]; then
        case " $FAST_STAGES " in *" $s "*) ;; *) return 1 ;; esac
    fi
    return 0
}

record() { # name status seconds note
    printf '%s\t%s\t%s\t%s\t%s\n' "$1" "$2" "$3" ".ci/$RUN_ID/$1.log" "${4:-}" >> "$RUN_DIR/stages.tsv"
}

# --- stages ------------------------------------------------------------------------------
# Each returns 0 (pass), 1 (fail) or 77 (skip, with SKIP_NOTE). STAGE_NOTE adds a note to a pass.

node_packages() { # directories of the node packages that get static checks
    local be
    echo "$PROJECT_DIR/web $PROJECT_DIR/contract-tests $PROJECT_DIR/e2e"
    for be in $BACKENDS; do
        [ "$(backend_kind "$be")" = node ] && echo "$PROJECT_DIR/backends/$be"
    done
}

stage_preflight() {
    local need_docker=0 s
    log_step "toolchain"
    echo "node $(node --version 2>&1) / npm $(npm --version 2>&1)"
    echo "git $(git --version 2>&1)"
    echo "ffmpeg: $(command -v ffmpeg || echo missing)"
    if ! command -v node > /dev/null || ! command -v npm > /dev/null; then echo "node and npm are required"; return 1; fi
    if docker_ok; then echo "docker: running ($(docker version --format '{{.Server.Version}}' 2>&1))"; else echo "docker: not running"; fi
    if kb=$(disk_free_kb); then echo "free disk: $((kb / 1024 / 1024)) GB"; else echo "free disk: unknown"; fi
    echo "backends: ${BACKENDS:-none}"
    if [ "$MODE" = full ]; then
        for s in services contract e2e live images; do want_stage "$s" && need_docker=1; done
        if [ "$need_docker" = 1 ] && ! docker_ok; then
            echo "Docker is not running and the selected stages need it"
            return 1
        fi
        for s in contract e2e live; do
            if want_stage "$s" && ! command -v ffmpeg > /dev/null; then
                echo "ffmpeg is required by the $s stage and is not on PATH"
                return 1
            fi
        done
    fi
    if [ "${CI_MATRIX:-}" = full ] && [ "$(echo "$BACKENDS" | wc -w)" -gt 1 ]; then
        echo "note: CI_MATRIX=full cross pairs are not implemented in phase 1; each backend runs with its own worker"
    fi
    return 0
}

stage_static() {
    local d s
    STAGE_RC=0
    for d in $(node_packages); do
        [ -d "$d" ] || continue
        ensure_deps "$d" || { STAGE_RC=1; continue; }
        for s in typecheck lint format:check; do
            node -e 'process.exit((require(process.argv[1] + "/package.json").scripts || {})[process.argv[2]] ? 0 : 1)' "$d" "$s" \
                && step "$s (${d#"$PROJECT_DIR"/})" "$d" npm run --silent "$s"
        done
    done
    ensure_deps "$PROJECT_DIR/contract" || STAGE_RC=1
    step "openapi lint" "$PROJECT_DIR/contract" npm run --silent lint
    step "generated client is up to date" "$PROJECT_DIR/web" npm run --silent check:client
    for d in $BACKENDS; do
        case "$(backend_kind "$d")" in
            go) step "go vet ($d)" "$PROJECT_DIR/backends/$d" go vet ./... ;;
            python) echo "note: no static checks defined for python backend $d yet" ;;
        esac
    done
    return "$STAGE_RC"
}

backend_unit() {
    local be
    for be in $BACKENDS; do
        case "$(backend_kind "$be")" in
            node)
                ensure_deps "$PROJECT_DIR/backends/$be" || STAGE_RC=1
                step "backend unit tests ($be)" "$PROJECT_DIR/backends/$be" npx vitest run --reporter=dot
                ;;
            go) step "go test ($be)" "$PROJECT_DIR/backends/$be" go test ./... ;;
            python) step "pytest ($be)" "$PROJECT_DIR/backends/$be" python3 -m pytest -q ;;
        esac
    done
}

stage_unit() {
    STAGE_RC=0
    ensure_deps "$PROJECT_DIR/web" || STAGE_RC=1
    step "web unit tests" "$PROJECT_DIR/web" npx vitest run --reporter=dot
    # The backend tests use Postgres (streamlab_test) and S3, so they run only when those are up.
    if services_reachable; then
        ensure_test_db || STAGE_RC=1
        backend_unit
    else
        BACKEND_UNIT_PENDING=1
        STAGE_NOTE="backend tests need Postgres/S3: run in the contract stage once services are up"
        echo "$STAGE_NOTE"
    fi
    return "$STAGE_RC"
}

stage_services() {
    local attempt rc
    docker_ok || { echo "docker not running"; return 1; }
    SERVICES_OWNED=1
    compose down -v --remove-orphans > /dev/null 2>&1
    for p in $PG_PORT $S3_PORT 1935 8888 9997; do
        if port_open "$p"; then
            echo "port $p is already in use. Stop the dev stack (make -C streamlab services-down) or whatever else holds it."
            SERVICES_OWNED=0
            return 1
        fi
    done
    rc=1
    for attempt in 1 2; do
        log_step "make services-up (attempt $attempt)"
        if make -C "$PROJECT_DIR" services-up; then rc=0; break; fi
        compose down -v --remove-orphans > /dev/null 2>&1
    done
    [ "$rc" -eq 0 ] || return 1
    SERVICES_UP=1
    STAGE_RC=0
    ensure_test_db || return 1
    return 0
}

need_services() { # [mediamtx]: sets SKIP_NOTE and returns 77 when the stack is not usable
    docker_ok || { SKIP_NOTE="docker not running"; return 77; }
    if [ "$SERVICES_UP" != 1 ] && ! services_reachable; then
        SKIP_NOTE="services not running (make -C streamlab services-up)"
        return 77
    fi
    if [ "${1:-}" = mediamtx ] && ! port_open 1935; then
        SKIP_NOTE="mediamtx not running"
        return 77
    fi
    return 0
}

contract_env() { # <backend>: run a command with the contract-test environment
    local be=$1
    shift
    STREAMLAB_API=http://localhost:$API_PORT STREAMLAB_API_LOG=$RUN_DIR/api-$be.log \
        STREAMLAB_DB_URL=$CI_DB_URL CI=true "$@"
}

stage_contract() {
    local be list
    need_services || return $?
    ensure_test_db || return 1
    STAGE_RC=0
    if [ "$BACKEND_UNIT_PENDING" = 1 ]; then
        log_step "backend unit tests deferred from the unit stage"
        backend_unit
        BACKEND_UNIT_PENDING=0
    fi
    list=$BACKENDS
    if [ "$MODE" = fast ]; then
        case " $BACKENDS " in *" ts "*) list=ts ;; *) SKIP_NOTE="no ts backend"; return 77 ;; esac
        if port_open "$API_PORT"; then SKIP_NOTE="port $API_PORT busy"; return 77; fi
    fi
    ensure_deps "$PROJECT_DIR/contract-tests" || return 1
    for be in $list; do
        log_step "contract tests: backend $be"
        if reset_ci_db && start_backend "$be"; then
            # live.test.ts has its own stage
            step "contract tests ($be)" "$PROJECT_DIR/contract-tests" \
                env STREAMLAB_API="http://localhost:$API_PORT" STREAMLAB_API_LOG="$RUN_DIR/api-$be.log" \
                STREAMLAB_DB_URL="$CI_DB_URL" CI=true npx vitest run --reporter=dot --exclude src/live.test.ts
        else
            echo "could not start backend $be"
            STAGE_RC=1
        fi
        stop_bg
    done
    return "$STAGE_RC"
}

start_web() {
    port_open "$WEB_PORT" && { echo "port $WEB_PORT is busy; stop whatever listens there"; return 1; }
    ensure_deps "$PROJECT_DIR/web" || return 1
    log_step "next build"
    in_dir "$PROJECT_DIR/web" env NEXT_TELEMETRY_DISABLED=1 npm run --silent build || return 1
    start_bg web "$PROJECT_DIR/web" env NEXT_TELEMETRY_DISABLED=1 node node_modules/next/dist/bin/next start -p "$WEB_PORT"
    wait_http "http://localhost:$WEB_PORT" 90 "$BG_LAST"
}

stage_e2e() {
    need_services mediamtx || return $?
    STAGE_RC=0
    if reset_ci_db && start_backend "$E2E_BACKEND" && start_web; then
        ensure_deps "$PROJECT_DIR/e2e" || STAGE_RC=1
        step "playwright install chromium" "$PROJECT_DIR/e2e" npx playwright install chromium
        step "playwright e2e ($E2E_BACKEND)" "$PROJECT_DIR/e2e" env CI=true E2E_BASE_URL="http://localhost:$WEB_PORT" npm run --silent e2e
    else
        echo "could not start the stack for e2e"
        STAGE_RC=1
    fi
    stop_bg
    return "$STAGE_RC"
}

stage_live() {
    need_services mediamtx || return $?
    STAGE_RC=0
    ensure_deps "$PROJECT_DIR/contract-tests" || return 1
    if reset_ci_db && start_backend "$E2E_BACKEND"; then
        step "live: ffmpeg -> RTMP -> HLS -> stop -> VOD" "$PROJECT_DIR/contract-tests" \
            env STREAMLAB_API="http://localhost:$API_PORT" STREAMLAB_API_LOG="$RUN_DIR/api-$E2E_BACKEND.log" \
            STREAMLAB_DB_URL="$CI_DB_URL" CI=true npx vitest run --reporter=dot src/live.test.ts
    else
        echo "could not start backend $E2E_BACKEND"
        STAGE_RC=1
    fi
    stop_bg
    return "$STAGE_RC"
}

stage_images() {
    local d name built=0
    docker_ok || { SKIP_NOTE="docker not running"; return 77; }
    STAGE_RC=0
    for d in "$PROJECT_DIR/web" "$PROJECT_DIR"/backends/*; do
        [ -f "$d/Dockerfile" ] || continue
        # tagged per run, so teardown removes only what this run built
        name=streamlab-ci-$(basename "$d"):run-$$
        IMAGES_BUILT="$IMAGES_BUILT $name"
        built=1
        if [ "$d" = "$PROJECT_DIR/web" ]; then
            step "docker build $name" "$d" docker build --no-cache -t "$name" .
        else
            # backends build from the project root (the API image carries db/migrations)
            step "docker build $name" "$PROJECT_DIR" docker build --no-cache -f "${d#"$PROJECT_DIR"/}/Dockerfile" -t "$name" .
        fi
    done
    if [ "$built" = 0 ]; then SKIP_NOTE="no Dockerfiles yet"; return 77; fi
    return "$STAGE_RC"
}

stage_audit() {
    local d out rc be net=0
    STAGE_RC=0
    for d in $(node_packages) "$PROJECT_DIR/contract"; do
        [ -f "$d/package-lock.json" ] || continue
        log_step "npm audit (${d#"$PROJECT_DIR"/})"
        out=$(in_dir "$d" npm audit --audit-level=high 2>&1)
        rc=$?
        echo "$out" | tail -25
        if [ "$rc" -ne 0 ]; then
            if echo "$out" | grep -qiE 'ENOTFOUND|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|audit endpoint'; then
                # a registry error is not a finding, but it must not hide an earlier failure
                SKIP_NOTE="npm audit could not reach the registry"
                net=1
                continue
            fi
            STAGE_RC=1
        fi
    done
    for be in $BACKENDS; do
        case "$(backend_kind "$be")" in
            python) command -v pip-audit > /dev/null && step "pip-audit ($be)" "$PROJECT_DIR/backends/$be" pip-audit ;;
            go) command -v govulncheck > /dev/null && step "govulncheck ($be)" "$PROJECT_DIR/backends/$be" govulncheck ./... ;;
        esac
    done
    if [ "$STAGE_RC" -ne 0 ]; then return 1; fi
    if [ "$net" = 1 ]; then return 77; fi
    return 0
}

do_teardown() {
    local rc=0 img
    [ "$TEARDOWN_DONE" = 1 ] && return 0
    TEARDOWN_DONE=1
    stop_bg
    if [ "$SERVICES_OWNED" = 1 ]; then
        log_step "compose down -v ($COMPOSE_PROJECT_NAME)"
        compose down -v --remove-orphans || rc=1
        SERVICES_OWNED=0
    fi
    log_step "generated media"
    rm_scratch_dir "$E2E_SCRATCH" || rc=1
    if [ -n "$IMAGES_BUILT" ]; then
        log_step "images"
        for img in $IMAGES_BUILT; do docker rmi -f "$img" || rc=1; done
        # the Docker build cache may be shared with other work: prune it only when asked
        if [ "${CI_PRUNE:-0}" = 1 ]; then docker builder prune -f --filter until=1h || rc=1; fi
        IMAGES_BUILT=""
    fi
    return "$rc"
}

stage_teardown() { do_teardown; }

# --- driver -------------------------------------------------------------------------------
run_stage() {
    local s=$1 log=$RUN_DIR/$1.log rc t0 status
    local SKIP_NOTE="" STAGE_NOTE="" STAGE_RC=0
    t0=$SECONDS
    "stage_$s" > "$log" 2>&1
    rc=$?
    case $rc in
        0) status=pass ;;
        77) status=skip ;;
        *) status=fail; ANY_FAIL=1 ;;
    esac
    local note=""
    [ "$status" = skip ] && note=$SKIP_NOTE
    [ "$status" = pass ] && note=$STAGE_NOTE
    record "$s" "$status" "$((SECONDS - t0))" "$note"
    printf '  %-10s %-5s %4ss  %s\n' "$s" "$status" "$((SECONDS - t0))" "$note"
    if [ "$status" = fail ]; then tail -15 "$log" | sed 's/^/      | /'; fi
    LAST_STATUS=$status
    return 0
}

finish() {
    [ "$REPORT_DONE" = 1 ] && return
    REPORT_DONE=1
    write_report "$SECONDS"
}

on_exit() {
    local rc=$?
    stop_bg
    if [ "$TEARDOWN_DONE" = 0 ]; then
        do_teardown > "$RUN_DIR/teardown-exit.log" 2>&1
    fi
    finish
    exit "$rc"
}
trap on_exit EXIT
trap 'exit 130' INT TERM

printf 'streamlab ci (%s) -> .ci/%s\n' "$MODE" "$RUN_ID"

for stg in $ALL_STAGES; do
    want_stage "$stg" || continue
    [ "$stg" = teardown ] && continue
    if [ -n "$HALT_REASON" ]; then
        record "$stg" skip 0 "$HALT_REASON"
        printf '  %-10s %-5s %4ss  %s\n' "$stg" skip 0 "$HALT_REASON"
        continue
    fi
    if disk_low; then
        HALT_REASON=$DISK_MSG
        ANY_FAIL=1
        record "$stg" skip 0 "$HALT_REASON"
        printf '  %-10s %-5s %4ss  %s\n' "$stg" skip 0 "$HALT_REASON"
        continue
    fi
    run_stage "$stg"
    if [ "$LAST_STATUS" = fail ]; then
        case "$stg" in preflight | services) HALT_REASON="$stg failed" ;; esac
    fi
done

# teardown always runs; it is listed in the report when it was selected or anything needed it
if want_stage teardown || [ "$SERVICES_OWNED" = 1 ] || [ -n "$IMAGES_BUILT" ]; then
    run_stage teardown
else
    do_teardown > "$RUN_DIR/teardown-exit.log" 2>&1
fi

finish
printf 'total %ss, report: .ci/%s/report.md\n' "$SECONDS" "$RUN_ID"
trap - EXIT
[ "$ANY_FAIL" = 0 ]
