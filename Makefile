# streamlab: local infrastructure helpers. COMPOSE_PROJECT_NAME is overridable (CI uses streamlab-ci).
export COMPOSE_PROJECT_NAME ?= streamlab
COMPOSE := docker compose -f infra/compose.yaml

.PHONY: services-up services-down services-logs up down obs-up obs-down
services-up:
	mkdir -p .data/recordings
	$(COMPOSE) up -d --wait --remove-orphans postgres seaweedfs mediamtx
	$(COMPOSE) run --rm seaweedfs-init

services-down:
	$(COMPOSE) down

services-logs:
	$(COMPOSE) logs -f

# Prod-like run: the built api/worker/web images join the already-running services
# (make services-up first). MediaMTX is recreated so its hooks call http://api:8080 on the compose
# network. `down` stops the three and puts the hooks back on the host API; the base stack stays up.
up:
	@$(COMPOSE) ps --status running --services | grep -qx postgres || { echo "The base services are not running: make services-up first"; exit 1; }
	@$(COMPOSE) exec -T postgres psql -U streamlab -d streamlab -tAc "select 1 from pg_database where datname='streamlab_app'" | grep -q 1 \
		|| $(COMPOSE) exec -T postgres psql -U streamlab -d streamlab -c 'create database streamlab_app'
	STREAMLAB_HOOK_BASE_URL=http://api:8080 $(COMPOSE) --profile app up -d --build --no-deps mediamtx api worker web

# mediamtx is recreated with the host-API hook URL again (the dev/CI default).
down:
	$(COMPOSE) --profile app rm -sf api worker web
	$(COMPOSE) up -d --no-deps mediamtx

# Prometheus (9090) and Grafana (3001, dashboard "streamlab overview"); needs `make up`.
obs-up:
	$(COMPOSE) --profile observability up -d --no-deps prometheus grafana

obs-down:
	$(COMPOSE) --profile observability rm -sf prometheus grafana

# Local CI (see ci/run.sh). `make ci` is the full run; MODE=fast is what the pre-push gate runs.
.PHONY: ci ci-fast db-reset
ci:
	ci/run.sh

ci-fast:
	ci/run.sh --fast

# Drop and recreate a database, then migrate it. Defaults to the CI database; the dev
# database `streamlab` is only touched with DB=streamlab given explicitly.
DB ?= streamlab_ci
db-reset:
	cd backends/ts && node --import tsx ../../ci/db-reset.mjs $(DB) $(if $(filter-out file,$(origin DB)),--explicit)
