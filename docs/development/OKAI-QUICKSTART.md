# Local OK AI development

## Shared Kind integration lab

On macOS, start Docker Desktop. The lab selects its local `desktop-linux` engine and creates a separate `kind-okai-integration` kubeconfig. Install Bash, Docker, Kind v0.33.0, Helm, jq, OpenSSL and the Console prerequisites below. The lab verifies the pinned Kind node image, chart and producer source. It stages the Kubernetes 1.34 client and generates throwaway lab credentials under `~/Engineering/labs/okai-kind-integration`.

```sh
make okai-setup
make okai-kind-up
```

In the managed Chromium window, **Workloads** shows a healthy Deployment and an intentionally failing Deployment. The first launch builds the Console and read-only producer and may take several minutes. Leave the launcher running for the loopback HTTPS connection. Use a second terminal for `make okai-kind-status` and `make okai-kind-test`. The latter verifies mTLS and read-only controls, scales the healthy sample from one to two replicas, checks the change in Chromium and restores one replica. Run `make okai-kind-down` to remove the owned cluster and its lab credentials.

The Kind profile reads the two configured Deployments and their owned Pods. Use **Namespace** to filter the inventory and **View Pods** to inspect container state, readiness, restarts and scoped Events. **Ask OK AI about this Pod** shows the observation context. Live reasoning requires a separately approved evidence path. Use `make okai-demo` or `make okai-demo-local` for synthetic investigations.

The partial observation warning reflects a real coverage gap. This Kind Producer can read the hosting cluster. The separate management-plane entry stays **Unknown** until an authorized source observes it.

For review before the pinned Producer commit is published, set `OKAI_KIND_OBSERVER_CHECKOUT` to an absolute OpenKubes platform checkout containing that exact commit when running `make okai-kind-up`. The launcher verifies committed file bytes in either mode.

**OK Console First. Kubernautic Portal Second.** Console owns the UI, sessions, result ownership and BFF. Reusable reasoning and optional adapters live in the private ok-ai repository.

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

## Enable the optional private runtime

This profile uses the macOS Ollama app. You need read access to private `openkubes/ok-ai`, the reviewed Ollama 0.40.19 app in `/Applications`, the pinned GPT-OSS 20B MXFP4 model in `~/.ollama/models` and macOS `/usr/bin/python3`. Keep the model store and fixture workspace on the same APFS volume so the launcher can clone the model locally. Use the exact reviewed artifacts. The provider verifies the executable and model files before use. [Private runtime prerequisites and artifact pins](https://github.com/openkubes/ok-ai/blob/main/integration/console/README.md)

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
