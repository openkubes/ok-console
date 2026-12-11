# Get Kubeconfig development PoC

This local Console action exports public connection metadata for one disposable kind cluster. The Console session is a prototype fixture. The real identity check happens in the browser through kubelogin and Keycloak. The Kubernetes API server authenticates the resulting ID token and authorizes requests through a namespace RoleBinding.

## Reproduce

Use an isolated Docker context, kind, kubectl, OpenSSL, Python 3, Node, pnpm and [int128/kubelogin](https://github.com/int128/kubelogin/blob/v1.36.5/docs/setup.md). Use a test OS account or keyring for disposable logins. Keep port 8000 free for the loopback redirect. Review ADR-037 and ADR-046 before any other profile or privileged capability.

1. Create a private disposable directory named `ok-kubeconfig-poc.<random>` on a path shared with the Docker VM. Set `DOCKER_CONTEXT` to an isolated Docker context containing no kind clusters. Run `demos/get-kubeconfig/setup.sh "$poc_dir"` with a five-minute deadline. The script pins kind and Keycloak images, generates a one-day issuer CA, checks the issuer's discovery and PKCE metadata over TLS, and checks the Kubernetes endpoint over TLS before creating the test RoleBinding. Its `admin`, private keys and `realm.json` use mode 0600 in the private directory. The disposable Keycloak container gets owner-only copies of the issuer key and realm.
2. Run `pnpm install --frozen-lockfile`. Start Console with the verified descriptor and bind it to loopback:

   ```sh
   VITE_CONSOLE_DATA_MODE=fixture VITE_CONSOLE_AUTH_MODE=prototype \
     VITE_OK_CONSOLE_DEV_KUBECONFIG="$(cat "$poc_dir/descriptor.json")" \
     pnpm dev --host 127.0.0.1
   ```

3. In Console use the simulated sign-in, choose **Clusters → ok-oidc-poc → Get Kubeconfig**, then Download. Copy produces the same file. The action is compiled out of production builds and is gated on an explicit local descriptor and the existing prototype fixture profile. The file contains loopback endpoints, public CA data, the namespace and fixed kubelogin arguments. It contains no secret material.
4. Trust the one-day **test issuer CA** in the isolated browser profile used for the test. Verify its fingerprint from the setup directory. Keep certificate verification enabled. Download the archive for your platform and its matching `.sha256` file from the [pinned kubelogin v1.36.5 release](https://github.com/int128/kubelogin/releases/tag/v1.36.5). Verify it before extraction with `shasum -a 256 -c <archive>.sha256` on macOS or `sha256sum -c <archive>.sha256` on Linux. Install the verified binary as `kubectl-oidc_login` in a trusted directory on `PATH`. Check `kubectl oidc-login version` reports v1.36.5 and `command -v kubectl kubectl-oidc_login` resolves the intended binaries.
5. Against the downloaded file, run the following. Sign in as `reader` using the throwaway credentials in the private realm file. Confirm browser S256 PKCE and use the keyring-backed credential for subsequent requests.

   ```sh
   kubectl --kubeconfig ./ok-oidc-poc.kubeconfig get pods
   kubectl --kubeconfig ./ok-oidc-poc.kubeconfig -n kube-system get pods
   kubectl --kubeconfig ./ok-oidc-poc.kubeconfig get nodes
   kubectl --kubeconfig ./ok-oidc-poc.kubeconfig -n oidc-poc get secrets
   kubectl --kubeconfig ./ok-oidc-poc.kubeconfig -n oidc-poc auth can-i create pods
   kubectl --kubeconfig ./ok-oidc-poc.kubeconfig -n oidc-poc auth can-i create rolebindings
   ```

   The first request returns the test pod. Other reads return Forbidden and both authorization checks return no. Delete only the lab RoleBinding with `kubectl --kubeconfig "$poc_dir/admin" -n oidc-poc delete rolebinding pod-reader`. Repeat the first read with the same CLI session and cached credential. Expect Forbidden without a new browser login. In a separate test keyring and browser profile, sign in as `denied` and expect Forbidden on the same pod list.
6. Stop the Console dev server and close the test browser. Delete the lab provider container and cluster in the same Docker context:

   ```sh
   lab=$(cat "$poc_dir/lab-name")
   docker rm -f "$lab-idp"
   kind delete cluster --name "$lab"
   ```

   Compare `docker ps -a --format '{{.Names}}' | sort` and `kind get clusters | sort` with the saved baselines. Remove the disposable browser trust, the test keyring or exact PoC credential item, the generated file and the private temporary directory. Avoid clearing unrelated kubelogin keyring items. If setup is interrupted, perform this cleanup before retrying.

## Boundary

The Console handles only the exported descriptor. The shell reads it from the explicit development environment, and browser-side code emits a fixed exec configuration. The disposable setup and its operator kubeconfig stay outside the Console process. This tests future credential workflow mechanics in a local lab under the ADR gates. It does not activate a production IAM or credential profile.
