SHELL := /bin/bash
.DEFAULT_GOAL := test-e2e

ORACLE_SCRIPTS_DIR := $(patsubst %/,%,$(dir $(abspath $(lastword $(MAKEFILE_LIST)))))
APP_DIR            := $(abspath $(ORACLE_SCRIPTS_DIR)/../..)
REPO_ROOT          := $(abspath $(APP_DIR)/../..)
ORACLE_DIR         ?= $(if $(AUTHSU_ORACLE_DIR),$(AUTHSU_ORACLE_DIR),$(abspath $(REPO_ROOT)/../authsu))
WRANGLER_CONFIG    := $(APP_DIR)/dist/wrangler.json

INCLUDE_FILE ?= $(ORACLE_SCRIPTS_DIR)/e2e-include.txt
SKIP_FILE    ?= $(ORACLE_SCRIPTS_DIR)/e2e-skip.txt
E2E_SHARDS   ?= 1
E2E_FLAGS    ?= -count=1 -v

.PHONY: help build test-e2e

help: ## Show available oracle targets
	@awk 'BEGIN{FS=":.*## "} /^[a-zA-Z0-9_-]+:.*## /{printf "  \033[1m%-12s\033[0m %s\n",$$1,$$2}' $(MAKEFILE_LIST)

build: ## Build the Rust/WASM Worker into apps/authsu/dist/ (set PREBUILT=1 to skip)
	@if [ "$(PREBUILT)" != "1" ]; then \
		pnpm --dir "$(APP_DIR)" run build; \
	fi

test-e2e: build ## Run included <repo_root>/../authsu/e2e tests against the Rust/WASM Worker
	@set -euo pipefail; \
	test -d "$(ORACLE_DIR)/e2e" || { echo "Go oracle e2e dir not found: $(ORACLE_DIR)/e2e" >&2; exit 1; }; \
	test -f "$(WRANGLER_CONFIG)" || { echo "Wrangler config not found: $(WRANGLER_CONFIG)" >&2; exit 1; }; \
	test -f "$(INCLUDE_FILE)" || { echo "Include file not found: $(INCLUDE_FILE)" >&2; exit 1; }; \
	test -z "$(SKIP_FILE)" || test -f "$(SKIP_FILE)" || { echo "Skip file not found: $(SKIP_FILE)" >&2; exit 1; }; \
	run_pattern="$$(sed -E 's/#.*$$//; s/^[[:space:]]+//; s/[[:space:]]+$$//' "$(INCLUDE_FILE)" | grep -v '^$$' | paste -sd '|' - || true)"; \
	test -n "$$run_pattern" || { echo "No patterns found in $(INCLUDE_FILE)" >&2; exit 1; }; \
	cd "$(ORACLE_DIR)" && \
	E2E_WRANGLER_CONFIG="$(WRANGLER_CONFIG)" \
	E2E_SKIP_FILE="$(SKIP_FILE)" \
	E2E_SHARDS="$(E2E_SHARDS)" \
	go test -tags e2e $(E2E_FLAGS) -run "$$run_pattern" ./e2e/...
