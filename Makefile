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
