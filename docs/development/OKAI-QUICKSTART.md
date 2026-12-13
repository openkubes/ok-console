# Local OK AI development

**OK Console First. Kubernautic Portal Second.** Console owns the UI, sessions, result ownership and BFF. Reusable reasoning and optional adapters live in the private ok-ai repository.

## Set up the public mock

Use Git, Make, Node.js 24 (verified on 24.22.3), pnpm 10.17.1, OpenSSL and native PostgreSQL 17. On macOS, the launcher recognizes Homebrew PostgreSQL 17. On Debian-based Linux it also checks the PostgreSQL 17 system binary directory. Playwright downloads Chromium during setup. The maintained workflow was exercised on macOS ARM64.

```sh
git clone https://github.com/openkubes/ok-console.git
cd ok-console
git switch main
make okai-setup
make okai-demo
```

The launcher opens authenticated Chromium at [Ask OKAI](https://127.0.0.1:58676/#/ask-okai) with synthetic fixture data and no model. From a second terminal in the Console checkout:

```sh
make okai-status
make okai-test
make okai-stop
```

The tests use disposable PostgreSQL and desktop and mobile Chromium. The interactive launcher keeps its private state at `~/.okai-console-dev` and uses loopback TCP ports 58676 and 58677. After an interrupted exit, use `make okai-recover`. It refuses an active or ambiguous workspace.

## Enable the optional private runtime

You need read access to private `openkubes/ok-ai`. Clone it beside Console and select the agreed main-branch baseline. Use the reviewed macOS Ollama 0.40.19 executable and pinned local GPT-OSS 20B MXFP4 model documented in ok-ai. The managed provider checks the executable and model before use.

```sh
# Run from the Console checkout.
git clone https://github.com/openkubes/ok-ai.git ../ok-ai
git -C ../ok-ai switch main
OKAI_CHECKOUT="$(cd ../ok-ai && pwd -P)" make okai-setup
make okai-demo-local
```

Setup records the exact ok-ai commit and verifies the accepted Reasoning Core tree before exporting the runtime into ignored `.okai-dev/`. Keep working-tree edits in the private checkout and commit them to test them through setup. Use `OKAI_RUNTIME_REF=<full-commit-SHA>` with `OKAI_CHECKOUT` to reproduce a specific reviewed revision. Stop the mock before starting the local profile. Select **Recorded Pod repeated restarts**. Run `OKAI_TEST_LOCAL=1 make okai-test` to opt into one real synthetic browser check.

## Develop and review adapters

- **Daniel:** Exercise the draft Proposal API from the private checkout with `node integration/console/proposal-demo.mjs`. Its default is an in-process mock. Set `OKAI_LOCAL_PROPOSAL_URL` to an explicit literal loopback URL to test a trusted local contract endpoint. The adapter exposes proposal creation and scoped status reads. The Console investigation flow does not invoke it automatically. Decisions and operations stay with Daniel's authority engine.
- **Christian and Tim:** Keep adapter implementations in ok-ai or their owning repository. Propose separate Console routes or UI surfaces behind an explicit lifecycle and authorization boundary. Test synthetic adapter responses through the BFF before enabling a provider. The default mock and standard build should work with no private adapter installed.
- **Cross-repository changes:** Put compatible contract or private runtime changes up for private review first. In the Console PR, link the exact private commit tested and include independent public-build results. Keep versioned schemas backwards compatible and run contract, negative, session-ownership and standard-build tests. Coordinate UI and release review with Suchit. Keep both main branches usable throughout the merge sequence.
