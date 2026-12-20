.DEFAULT_GOAL := help

# Include from ok-console/Makefile, or invoke: make -f Makefile.wjax wjax-demo
WJAX_CONSOLE_DIR ?= $(CURDIR)
WJAX_DEMO_DIR ?= $(abspath $(CURDIR)/demos/wjax-2026)
WJAX_DEMO_RUNTIME_DIR ?= $(abspath $(CURDIR)/.wjax-local-runtime)
WJAX_READER_DIR ?= $(WJAX_DEMO_DIR)/reader
WJAX_READER_KUBECONFIG ?= $(WJAX_DEMO_RUNTIME_DIR)/wjax-reader.kubeconfig
WJAX_AI_MODEL ?= llama3.2:latest
WJAX_KUBE_CONTEXT ?= kind-wjax-demo

.PHONY: wjax-demo wjax-demo-check wjax-demo-status wjax-demo-stop wjax-demo-auth
wjax-demo:
	@WJAX_CONSOLE_DIR="$(WJAX_CONSOLE_DIR)" WJAX_DEMO_DIR="$(WJAX_DEMO_DIR)" WJAX_READER_DIR="$(WJAX_READER_DIR)" WJAX_READER_KUBECONFIG="$(WJAX_READER_KUBECONFIG)" WJAX_AI_MODEL="$(WJAX_AI_MODEL)" WJAX_DEMO_RUNTIME_DIR="$(WJAX_DEMO_RUNTIME_DIR)" python3 "$(WJAX_CONSOLE_DIR)/scripts/wjax_launcher.py" start
wjax-demo-check:
	@WJAX_CONSOLE_DIR="$(WJAX_CONSOLE_DIR)" WJAX_DEMO_DIR="$(WJAX_DEMO_DIR)" WJAX_READER_DIR="$(WJAX_READER_DIR)" WJAX_READER_KUBECONFIG="$(WJAX_READER_KUBECONFIG)" WJAX_DEMO_RUNTIME_DIR="$(WJAX_DEMO_RUNTIME_DIR)" python3 "$(WJAX_CONSOLE_DIR)/scripts/wjax_launcher.py" check
wjax-demo-status:
	@python3 "$(WJAX_CONSOLE_DIR)/scripts/wjax_launcher.py" status
wjax-demo-stop:
	@python3 "$(WJAX_CONSOLE_DIR)/scripts/wjax_launcher.py" stop

wjax-demo-auth:
	@WJAX_CONSOLE_DIR="$(WJAX_CONSOLE_DIR)" WJAX_DEMO_DIR="$(WJAX_DEMO_DIR)" WJAX_KUBE_CONTEXT="$(WJAX_KUBE_CONTEXT)" WJAX_DEMO_RUNTIME_DIR="$(WJAX_DEMO_RUNTIME_DIR)" python3 "$(WJAX_CONSOLE_DIR)/scripts/wjax_launcher.py" auth

.PHONY: wjax-demo-diagnose
wjax-demo-diagnose:
	@python3 "$(WJAX_CONSOLE_DIR)/scripts/wjax_launcher.py" diagnose


.PHONY: wjax-demo-verify
wjax-demo-verify:
	python3 scripts/wjax_verify_recovery.py \
	  --demo-dir "$(WJAX_DEMO_RUNTIME_DIR)" \
	  --timeout 90

# Foreground-only HOTL supervisor; requires explicit opt-in.
# Dedicated W-JAX executor credentials must exist in the private runtime.
.PHONY: ai-thinkers-hotl-once ai-thinkers-hotl-always
ai-thinkers-hotl-once:
	@python3 "$(WJAX_CONSOLE_DIR)/demos/ai-thinkers/hotl.py" \
	  --enable-hotl --once --runtime-dir "$(WJAX_DEMO_RUNTIME_DIR)"

ai-thinkers-hotl-always:
	@python3 "$(WJAX_CONSOLE_DIR)/demos/ai-thinkers/hotl.py" \
	  --enable-hotl --always --runtime-dir "$(WJAX_DEMO_RUNTIME_DIR)"

.PHONY: help
help:
	@printf '%s\n' \
	  'OpenKubes W-JAX 2026 - local demo commands' \
	  '' \
	  '  make                          Show this help (safe default)' \
	  '  make help                     Show this help' \
	  '  make wjax-demo-check          Preflight: inputs, executor auth and RBAC' \
	  '  make wjax-demo                Start local demo services' \
	  '  make wjax-demo-status         Show service status' \
	  '  make wjax-demo-stop           Stop local demo services' \
	  '  make wjax-demo-reset-session  Stop services and archive session evidence' \
	  '  make wjax-demo-verify         Independently verify Kubernetes recovery' \
	  '  make wjax-demo-auth           Rotate Reader + Executor tokens (72h default)' \
	  '  make wjax-demo-diagnose       Diagnose local demo services' \
	  '  make ai-thinkers-hotl-once   Run one bounded HOTL recovery (explicit consent)' \
	  '  make ai-thinkers-hotl-always Run foreground HOTL supervisor (explicit consent)' \
	  '' \
	  'URLs: Console http://127.0.0.1:8790/#/wjax | Agentic http://127.0.0.1:8788/' \
	  '' \
	  'Local development environment (docs/development/local-dev.md)' \
	  '  make dev-init                One-time attended setup (TLS, Bootstrap, PostgreSQL)' \
	  '  make dev-up                  Start PostgreSQL and the ok-local Console (lightweight)' \
	  '  make dev-down                Stop processes; keep the database' \
	  '  make dev-restart             Rebuild and restart the Console' \
	  '  make dev-status / dev-logs   Inspect the environment' \
	  '  make dev-config              Show names, ports and paths for this worktree' \
	  '  make dev-admin ARGS="..."    Attended Local account administration' \
	  '  make dev-env                 Shell settings for the Register cluster install command' \
	  '  make dev-kind                Get Kubeconfig qualification on a disposable kind cluster' \
	  '  make dev-reset               Delete this environment (needs OKDEV_CONFIRM_RESET)' \
	  '' \
	  'OK AI developer commands' \
	  '  make okai-setup              Install pinned dependencies and Chromium' \
	  '  make okai-demo               Open the synthetic mock Console' \
	  '  make okai-demo-local         Open the optional private Ollama profile' \
	  '  make okai-status             Check the managed launcher' \
	  '  make okai-test               Run synthetic Console tests' \
	  '  make okai-stop               Stop the managed local demo' \
	  '  make okai-recover            Recover an interrupted local demo' \
	  '  make okai-kind-up            Start the read-only local Kind lab' \
	  '  make okai-kind-status        Check the owned Kind lab' \
	  '  make okai-kind-test          Verify live lab observations' \
	  '  make okai-kind-down          Remove the owned Kind lab'
.PHONY: wjax-demo-reset-session
wjax-demo-reset-session: wjax-demo-stop
	@python3 "$(WJAX_CONSOLE_DIR)/scripts/wjax_reset_session.py" \
	  --runtime-dir "$(WJAX_DEMO_RUNTIME_DIR)"

.PHONY: okai-setup okai-demo okai-demo-local okai-status okai-test okai-stop okai-recover
okai-setup:
	@sh scripts/okai-functional/node24.sh scripts/okai-functional/setup.mjs

okai-demo:
	@sh scripts/okai-functional/node24.sh scripts/okai-functional/demo.mjs start-mock

okai-demo-local:
	@sh scripts/okai-functional/node24.sh scripts/okai-functional/demo.mjs start-recorded

okai-status:
	@sh scripts/okai-functional/node24.sh scripts/okai-functional/demo.mjs status

okai-test:
	@sh scripts/okai-functional/node24.sh node_modules/vitest/vitest.mjs run bff/investigations bff/deploymentPolicy.test.ts --maxWorkers=2
	@sh scripts/okai-functional/node24.sh scripts/okai-functional/test-integration.mjs

okai-stop:
	@sh scripts/okai-functional/node24.sh scripts/okai-functional/demo.mjs stop

okai-recover:
	@sh scripts/okai-functional/node24.sh scripts/okai-functional/demo.mjs recover

.PHONY: okai-kind-up okai-kind-status okai-kind-test okai-kind-down
okai-kind-up okai-kind-status okai-kind-test okai-kind-down:
	@bash scripts/okai-kind.sh $(@:okai-kind-%=%)

.PHONY: dev-init dev-up dev-down dev-restart dev-status dev-logs dev-config dev-admin dev-env dev-kind dev-reset
dev-init dev-up dev-down dev-restart dev-status dev-logs dev-config dev-env dev-kind dev-reset:
	@bash scripts/dev/okdev.sh $(@:dev-%=%)

dev-admin:
	@bash scripts/dev/okdev.sh admin $(ARGS)
