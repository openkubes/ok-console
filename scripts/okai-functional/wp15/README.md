# Ask OK AI · local approval exercise

Use only the dedicated fixture launcher. It creates a short-lived PostgreSQL database,
loopback TLS BFF, Chromium profile trusting its single leaf, and an isolated
fixture-operator session. The regular Helm build shares the composer, transcript and bounded turn controls. The fixture route, worker and standalone tools stay out of the regular Console.
The fixture is synthetic. No external login, production stored GETs, cluster,
new collection from infrastructure, hosted inference, model tools or shell actions.

Set WP15_AI to the absolute path of the clean Slice 4 OKAI checkout pinned in local.mjs, WP15_PYTHON to the existing
trial venv, WP15_BRIDGE_DIR to the checksummed Slice 3 bridge directory and
WP02_CORE to the existing verifier. Use Node 24, the installed lockfile dependencies,
Chromium, local PostgreSQL 17 tools, cached Holmes image and the existing idle
loopback Ollama with the pinned GPT-OSS 20B. Never share a model run with other work.

Run `node scripts/okai-functional/wp15/local.mjs --interactive` from the Console
root. For the browser test use `--smoke` with WP15_EVIDENCE pointing to a private
screenshot directory. Use the existing bounded process supervisor for tests.
Close the fixture tab to stop. The interactive launcher also stops after one hour.
Session expiry can end access earlier. Restart to issue a fresh synthetic session.

Ask a free-text question about the two recorded synthetic observations. Use synthetic input only. This constructs the synthetic historical
result once per attempt through the local ADR-021 fixture and requests one genuine
model proposal. No automatic evidence lookup. Check the target and proposed read,
then deny or approve. Open a citation to verify the source and capture time.
By default three questions share a 30-second window from proposal. The isolated launcher
can opt in with WP15_FOUNDER=1 for 20 total questions and single-use approval within
120 seconds. The five-minute result lifetime begins at admission and includes model
latency. Earlier session expiry takes precedence. Nothing renews access. Leaving the
tab clears history. A new lookup always needs a new proposal and explicit approval.
The local model selects a verified observation using the previous verified focus.
It cannot establish present health, root cause or continuous coverage.

Run --smoke for the original security controls. For --context and --limits, supply CASE_FILE
pointing to a private JSON array of three synthetic questions. Set EXPECT_FOCUS for
--context to the JSON array of expected evidence roles. Run --limits in both modes.
WP15_EVIDENCE selects a private output directory. Never use real operator inputs in tests.

The isolated handler accepts only empty same-origin posts from the issued session
with a matching CSRF token. Each check reuses the current investigation authorizer
with both permissions and the exact fixture binding. Python owns the one-use decision
and verified projection. Node rechecks current authority on the worker's requests
and before publication. The browser never supplies target, evidence content or
tool arguments. An interactive authorization check runs every two seconds while
a proposal or answer is visible. There is no guarantee of immediate browser updates
while suspended. A process-local decision has no crash-safe replay guarantee.
Cancellation withholds results. It cannot certify termination of active model compute.
The pinned private bridge, model parameters and fixture proof are local dependencies.
Qualification covers one synthetic scenario only.
