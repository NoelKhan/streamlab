# streamlab: local infrastructure helpers. COMPOSE_PROJECT_NAME is overridable (CI uses streamlab-ci).
export COMPOSE_PROJECT_NAME ?= streamlab
COMPOSE := docker compose -f infra/compose.yaml

.PHONY: services-up services-down services-logs
services-up:
	mkdir -p .data/recordings
	$(COMPOSE) up -d --wait --remove-orphans postgres seaweedfs mediamtx
	$(COMPOSE) run --rm seaweedfs-init

services-down:
	$(COMPOSE) down

services-logs:
	$(COMPOSE) logs -f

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
