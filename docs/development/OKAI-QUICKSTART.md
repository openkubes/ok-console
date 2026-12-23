# Local OK AI development

## Shared Kind integration lab

On macOS, start Docker Desktop. The lab selects its local `desktop-linux` engine and creates a separate `kind-okai-integration` kubeconfig. Install Bash, Docker, Kind v0.33.0, Helm, jq, OpenSSL and the Console prerequisites below. The lab verifies the pinned Kind node image, chart and producer source. It stages the Kubernetes 1.34 client and generates throwaway credentials in its lab state directory. To choose another directory, set `OKAI_KIND_STATE_DIR` to an absolute path and use that value for each lab command.

```sh
make okai-setup
make okai-kind-up
```

In the managed Chromium window, **Workloads** shows a healthy Deployment and an intentionally failing Deployment. The first launch builds the Console and read-only producer and may take several minutes. Leave the launcher running for the loopback HTTPS connection. Use a second terminal for `make okai-kind-status` and `make okai-kind-test`. The latter verifies mTLS and read-only controls, scales the healthy sample from one to two replicas, checks the change in Chromium and restores one replica. Run `make okai-kind-down` to remove the owned cluster and its lab credentials.

The Kind profile reads the two configured Deployments and their owned Pods. Use **Namespace** to filter the inventory and **View Pods** to inspect container state, readiness, restarts and scoped Events. **Ask OK AI about this Pod** shows the observation context. Live reasoning requires a separately approved evidence path. Use `make okai-demo` or `make okai-demo-local` for synthetic investigations.

The partial observation warning reflects a real coverage gap. This Kind Producer can read the hosting cluster. The separate management-plane entry stays **Unknown** until an authorized source observes it.

For review before the pinned Producer commit is published, set `OKAI_KIND_OBSERVER_CHECKOUT` to an absolute OpenKubes platform checkout containing that exact commit when running `make okai-kind-up`. The launcher verifies committed file bytes in either mode.

Console owns the UI, sessions, result ownership and BFF. Start with the [public mock](#set-up-the-public-mock) to exercise them with synthetic data.

## Install prerequisites

The public mock needs Git, Make, Node.js 24, pnpm 10.17.1, the OpenSSL command-line tool, native PostgreSQL 17 and a graphical session for Chromium. `make okai-setup` installs the locked JavaScript dependencies and the matching Playwright Chromium. First-time setup requires access to the package registry and browser downloads. The launcher manages its own fixture database.

**macOS.** The mock and optional Ollama profile were tested on Apple Silicon. Install the Command Line Tools with `xcode-select --install` if Git or Make is missing. With [Homebrew](https://brew.sh) installed, install the remaining prerequisites in a development shell.

```sh
brew install node@24 postgresql@17 openssl@4
export PATH="$(brew --prefix node@24)/bin:$(brew --prefix openssl@4)/bin:$PATH"
npm install --global pnpm@10.17.1
```

The verified macOS setup used Git 2.56.0, GNU Make 3.81, Node.js 24.22.3, pnpm 10.17.1, PostgreSQL 17.12, OpenSSL 4.1.0, Playwright 1.62.1 and Chromium 151.0.7922.34. The optional profile used system Python 3.9.6.

**Debian/Ubuntu Linux.** These steps describe the expected public mock setup. The interactive launcher was verified on macOS only. Install Git, Make and OpenSSL with `sudo apt install git make openssl`. Install `postgresql-17`, using the official PostgreSQL APT repository if your distribution does not provide it. The launcher checks `/usr/lib/postgresql/17/bin`. Install [Node.js 24](https://nodejs.org/en/download) for your architecture, put it on `PATH`, then run `npm install --global pnpm@10.17.1` with a user-writable npm prefix. [PostgreSQL for Debian](https://www.postgresql.org/download/linux/debian/) · [PostgreSQL for Ubuntu](https://www.postgresql.org/download/linux/ubuntu/)

## Set up the public mock

```sh
git clone https://github.com/openkubes/ok-console.git
cd ok-console
git switch main
make okai-setup
# Debian/Ubuntu only, if Chromium's system libraries are missing:
# pnpm exec playwright install-deps chromium
make okai-demo
```

The launcher opens authenticated Chromium with synthetic fixture data and no model. In either demo profile, choose **OK AI** in the Console navigation to open the Hub, then select **Open Ask OKAI** to investigate. Run `make` to list the available commands. For Linux browser library installation, see the Playwright documentation. [OK AI Hub](https://127.0.0.1:58676/#/ok-ai) · [Playwright browser dependencies](https://playwright.dev/docs/browsers#install-system-dependencies)

Run the status, test and stop commands from a second terminal in the Console checkout.

```sh
make okai-status
make okai-test
make okai-stop
```

The tests use disposable PostgreSQL and desktop and mobile Chromium. The interactive launcher keeps its private state at `~/.okai-console-dev` and uses loopback TCP ports 58676 and 58677. Ctrl+C shuts down the foreground demo. Once the prompt returns, start the demo again with the same Make target. If `make okai-status` reports an interrupted launcher, use `make okai-recover`. It refuses an active or ambiguous workspace.

## Exercise the ADR-021 HTTP fixture

Use the existing Platform Diagnostics Profile B stub and the accepted OpenAPI 1.1.0 file from OpenKubes platform revision `14189964cc496330a835d7fa1e1cbf3b6c997e48`. With Python 3 and a platform checkout containing that revision, export those files into a disposable directory and start the stub in one terminal.

```sh
profile_dir=$(mktemp -d)
revision=14189964cc496330a835d7fa1e1cbf3b6c997e48
diagnostics=platform/ai/platform-diagnostics
git -C "$OPENKUBES_PLATFORM_CHECKOUT" show "${revision}:$diagnostics/contract/openapi.yaml" > "$profile_dir/openapi.yaml"
git -C "$OPENKUBES_PLATFORM_CHECKOUT" show "${revision}:$diagnostics/profiles/stub/server.py" > "$profile_dir/server.py"
printf '%s\n' "$profile_dir/openapi.yaml"
python3 "$profile_dir/server.py" --port 8080
```

From the Console checkout, use the printed OpenAPI path. Run `make okai-test` for desktop and mobile checks or `make okai-demo` for interactive Chromium. Select **Example: container restarts after a missing setting** and **Example: restart cause remains uncertain**. The result notice identifies Profile B. The returned references confirm the scoped synthetic workload. The recorded fixture supplies the Pod facts, and its evidence links remain session-bound. An invalid, unavailable, or incomplete provider response prevents the investigation from publishing a result.

```sh
OKAI_ADR021_URL=http://127.0.0.1:8080 \
  OKAI_ADR021_OPENAPI=/path/printed/above/openapi.yaml make okai-test
```

Use Ctrl+C to stop the Profile B process after the checks. The Console sends a fixture identity and uses its existing request deadline and cancellation. [Accepted ADR-021](https://github.com/openkubes/openkubes/blob/14189964cc496330a835d7fa1e1cbf3b6c997e48/architecture/decisions/ADR-Platform-021-read-only-platform-diagnostics-contract.md) · [Profile B](https://github.com/openkubes/openkubes/blob/14189964cc496330a835d7fa1e1cbf3b6c997e48/platform/ai/platform-diagnostics/profiles/stub/README.md).

## Enable the optional private runtime

This opt-in profile requires an authorized private runtime checkout and the
reviewed macOS Ollama executable and model. The runtime checkout documents the
artifact pins. Keep the model store and fixture workspace on the same APFS
volume. For public evaluation, start with the [public mock](#set-up-the-public-mock).

```sh
# From the Console checkout, supply the absolute path to the authorized runtime.
OKAI_CHECKOUT=/path/to/reviewed-runtime make okai-setup
make okai-demo-local
```

Setup records the exact ok-ai commit and verifies the accepted Reasoning Core tree before exporting the runtime into ignored `.okai-dev/`. Keep working-tree edits in the private checkout and commit them to test them through setup. Use `OKAI_RUNTIME_REF=<full-commit-SHA>` with `OKAI_CHECKOUT` to reproduce a specific reviewed revision. Stop the mock before starting the local profile. Select **Recorded Pod repeated restarts**. Run `OKAI_TEST_LOCAL=1 make okai-test` to opt into one real synthetic browser check.

## Develop and review adapters

- **Daniel:** Exercise the draft Proposal API from the private checkout with `node integration/console/proposal-demo.mjs`. Its default is an in-process mock. Set `OKAI_LOCAL_PROPOSAL_URL` to an explicit literal loopback URL to test a trusted local contract endpoint. The adapter exposes proposal creation and scoped status reads. The Console investigation flow does not invoke it automatically. Decisions and operations stay with Daniel's authority engine.
- **Christian and Tim:** Keep adapter implementations in ok-ai or their owning repository. Propose separate Console routes or UI surfaces behind an explicit lifecycle and authorization boundary. Test synthetic adapter responses through the BFF before enabling a provider. The default mock and standard build should work with no private adapter installed.
- **Cross-repository changes:** Put compatible contract or private runtime changes up for private review first. Record the tested private revision in the private review. Include independent public-build results in the Console PR. Keep versioned schemas backwards compatible and run contract, negative, session-ownership and standard-build tests. Coordinate UI and release review with Suchit. Keep both main branches usable throughout the merge sequence.
