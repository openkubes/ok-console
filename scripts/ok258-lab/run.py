"""Qualify only a test-owned kind cluster and PostgreSQL on Docker Desktop."""
import base64
import hashlib
import json
import os
from pathlib import Path
import secrets
import shutil
import signal
import socket
import ssl
import subprocess
import sys
import tempfile
import time
from urllib import error, request
import uuid

CONSOLE = Path(__file__).resolve().parents[2]
SCRIPTS = Path(__file__).resolve().parent
PRODUCER = Path(sys.argv[1]).resolve(strict=True)
EVIDENCE = Path(sys.argv[2]).resolve(strict=True)
assert (PRODUCER / "app.py").is_file()
assert Path.home() / "Engineering-Evidence" in EVIDENCE.parents
os.umask(0o077)

ROOT = Path(tempfile.mkdtemp(prefix="ok258-lab-"))
NAME = "ok258-lab-" + secrets.token_hex(4)
DOCKER = ["docker", "--context", "desktop-linux"]
ENV = {key: value for key, value in os.environ.items()
       if key in {"PATH", "HOME", "TMPDIR", "LANG", "USER", "LOGNAME", "PLAYWRIGHT_BROWSERS_PATH"}}
ENV.update({"DOCKER_CONTEXT": "desktop-linux", "KUBECONFIG": str(ROOT / "admin.yaml"),
            "NODE_ENV": "development", "PYTHONDONTWRITEBYTECODE": "1", "PYTHONUNBUFFERED": "1"})
CHILDREN = []
DEADLINE = time.monotonic() + 600
KIND_ATTEMPTED = False
PG_ATTEMPTED = False


def write(name, data):
    (ROOT / name).write_text(data if isinstance(data, str) else json.dumps(data), encoding="utf-8")


def run(argv, *, content=None, timeout=30, cleanup=False):
    remaining = timeout if cleanup else min(timeout, max(0.1, DEADLINE - time.monotonic()))
    with subprocess.Popen(argv, cwd=CONSOLE, env=ENV, text=True, start_new_session=True,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as process:
        try:
            output, stderr = process.communicate(content, timeout=remaining)
        except BaseException:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait()
            raise
        if process.returncode:
            raise RuntimeError(f"{argv[0]} returned {process.returncode}: {stderr.strip()[:3000]}")
        return output.strip()


def launch(label, argv):
    with (EVIDENCE / (label + ".log")).open("w") as log:
        process = subprocess.Popen(argv, cwd=CONSOLE, env=ENV, stdin=subprocess.DEVNULL,
                                   stdout=log, stderr=log, start_new_session=True)
    CHILDREN.append(process)
    return process


def port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def api(path, *, token=None, method="GET", headers=None, raw=None):
    tls = ssl.create_default_context(cafile=str(ROOT / "ca.pem"))
    fields = dict(headers or {})
    if token:
        fields["Authorization"] = "Bearer " + token
    try:
        opener = request.build_opener(request.ProxyHandler({}), request.HTTPSHandler(context=tls))
        with opener.open(request.Request(path, headers=fields, method=method, data=raw), timeout=5) as response:
            return response.status
    except error.HTTPError as response:
        return response.code


def wait_ready(origin, *processes):
    last = None
    for _ in range(60):
        assert all(process.poll() is None for process in processes), "A lab process stopped; inspect its evidence log."
        try:
            last = api(origin + "/health/ready")
            if last == 204:
                return
        except (OSError, error.URLError) as exc:
            last = str(exc)
        time.sleep(0.25)
    raise RuntimeError(f"Console did not become ready: {last}")


def certs():
    def openssl(*args):
        return run(["openssl", *args])

    openssl("req", "-new", "-x509", "-nodes", "-newkey", "rsa:2048", "-days", "1",
            "-subj", "/CN=OK258 Lab CA", "-addext", "basicConstraints=critical,CA:TRUE",
            "-addext", "keyUsage=critical,keyCertSign,cRLSign", "-keyout", str(ROOT / "ca.key"), "-out", str(ROOT / "ca.pem"))
    for stem, purpose in [("server", "serverAuth"), ("peer", "clientAuth")]:
        openssl("req", "-new", "-nodes", "-newkey", "rsa:2048", "-subj", "/CN=ok258-" + stem,
                "-keyout", str(ROOT / (stem + ".key")), "-out", str(ROOT / (stem + ".csr")))
        write(stem + ".ext", "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nauthorityKeyIdentifier=keyid,issuer\nsubjectKeyIdentifier=hash\nextendedKeyUsage=" + purpose + "\n" +
              ("subjectAltName=IP:127.0.0.1\n" if stem == "server" else ""))
        openssl("x509", "-req", "-days", "1", "-in", str(ROOT / (stem + ".csr")),
                "-CA", str(ROOT / "ca.pem"), "-CAkey", str(ROOT / "ca.key"), "-CAcreateserial",
                "-extfile", str(ROOT / (stem + ".ext")), "-out", str(ROOT / (stem + ".pem")))
    key = openssl("x509", "-in", str(ROOT / "server.pem"), "-pubkey", "-noout")
    der = base64.b64decode("".join(key.splitlines()[1:-1]))
    ENV["LAB_SERVER_SPKI"] = base64.b64encode(hashlib.sha256(der).digest()).decode()


def baseline(cleanup=False):
    return {
        "kind": sorted(run(["kind", "get", "clusters"], cleanup=cleanup).splitlines()),
        "containers": sorted(run(DOCKER + ["ps", "-a", "--format", "{{.ID}} {{.Names}}"], cleanup=cleanup).splitlines()),
    }


def exercise():
    global KIND_ATTEMPTED, PG_ATTEMPTED
    assert NAME not in run(["kind", "get", "clusters"]).splitlines()
    audit_directory = ROOT / "audit"
    audit_directory.mkdir(mode=0o700)
    write("k8s-audit.yaml", "apiVersion: audit.k8s.io/v1\nkind: Policy\nrules:\n- level: Metadata\n  omitStages: [RequestReceived]\n")
    write("kind.yaml", f"""kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
nodes:
- role: control-plane
  extraMounts:
  - hostPath: {ROOT / 'k8s-audit.yaml'}
    containerPath: /etc/kubernetes/ok258-audit.yaml
    readOnly: true
  - hostPath: {audit_directory}
    containerPath: /var/log/ok258
kubeadmConfigPatches:
- |
  apiVersion: kubeadm.k8s.io/v1beta3
  kind: ClusterConfiguration
  apiServer:
    extraArgs:
      audit-policy-file: /etc/kubernetes/ok258-audit.yaml
      audit-log-path: /var/log/ok258/audit.jsonl
    extraVolumes:
    - name: audit-policy
      hostPath: /etc/kubernetes/ok258-audit.yaml
      mountPath: /etc/kubernetes/ok258-audit.yaml
      readOnly: true
      pathType: File
    - name: audit-data
      hostPath: /var/log/ok258
      mountPath: /var/log/ok258
      pathType: Directory
""")
    KIND_ATTEMPTED = True
    run(["kind", "create", "cluster", "--name", NAME, "--image", "kindest/node@sha256:7416a61b42b1662ca6ca89f02028ac133a309a2a30ba309614e8ec94d976dc5a", "--wait", "100s",
         "--kubeconfig", str(ROOT / "admin.yaml"), "--config", str(ROOT / "kind.yaml")], timeout=160)
    admin = ["kubectl", "--kubeconfig", str(ROOT / "admin.yaml"), "--context", "kind-" + NAME, "--request-timeout=8s"]
    info = json.loads(run(admin + ["config", "view", "--minify", "--raw", "-o", "json"]))
    cluster = info["clusters"][0]["cluster"]
    target = cluster["server"]
    (ROOT / "api-ca.pem").write_bytes(base64.b64decode(cluster["certificate-authority-data"]))
    args = json.loads(run(admin + ["get", "pod", "kube-apiserver-" + NAME + "-control-plane", "-n", "kube-system", "-o", "json"]))
    flags = args["spec"]["containers"][0]["command"]
    assert not any("oidc" in flag or "authentication-config" in flag for flag in flags)
    assert any("audit-policy-file" in flag for flag in flags)
    apiserver = ssl.create_default_context(cafile=str(ROOT / "api-ca.pem"))
    with socket.create_connection(("127.0.0.1", int(target.rsplit(":", 1)[1])), timeout=5) as network:
        with apiserver.wrap_socket(network, server_hostname="127.0.0.1") as transport:
            fingerprint = hashlib.sha256(transport.getpeercert(binary_form=True)).hexdigest()
    uid = run(admin + ["get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"])
    operator_id = str(uuid.uuid4())
    run(admin + ["create", "namespace", "ok258-lab"])
    run(admin + ["create", "namespace", "ok258-other"])
    scoped = admin + ["-n", "ok258-lab"]
    run(scoped + ["create", "serviceaccount", "observer"])
    run(admin + ["apply", "-f", "-"], content="""apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata: {name: ok258-observe}
rules:
- {apiGroups: [""], resources: [nodes], verbs: [list]}
- {apiGroups: [""], resources: [namespaces], resourceNames: [kube-system], verbs: [get]}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata: {name: ok258-observe}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: ok258-observe}
subjects:
- {kind: ServiceAccount, name: observer, namespace: ok258-lab}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: {name: ok258-observe, namespace: ok258-lab}
rules:
- {apiGroups: [apps], resources: [deployments], resourceNames: [openkubes-observer], verbs: [get]}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: {name: ok258-observe, namespace: ok258-lab}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: Role, name: ok258-observe}
subjects:
- {kind: ServiceAccount, name: observer, namespace: ok258-lab}
""")
    run(scoped + ["create", "deployment", "openkubes-observer", "--image=registry.k8s.io/pause:3.10"])
    write("observer.token", run(scoped + ["create", "token", "observer", "--duration=2400s"]))
    issuer = next(flag.split("=", 1)[1] for flag in flags if flag.startswith("--service-account-issuer="))
    profile = {"installationId": "lab-installation", "environmentId": "lab", "tenantId": "lab-tenant",
               "clusterName": "ok258-target", "routeId": "ok258-target", "namespace": "ok258-lab",
               "clusterUid": uid, "enrollmentId": str(uuid.uuid4()), "ownerApproval": "ok258/disposable",
               "operator": {"issuer": "installation-local", "subject": operator_id},
               "apiOrigin": target, "apiCaFile": str(ROOT / "api-ca.pem"), "apiLeafSha256": fingerprint,
               "credentialFile": str(ROOT / "gateway.token"),
               "credentialSubject": "system:serviceaccount:ok258-lab:gateway", "credentialAudience": issuer}
    write("gateway.json", profile)
    rendered = run(["node", "deploy/kubernetes/ok258-access-rbac.mjs", str(ROOT / "gateway.json")])
    rbac = json.loads(rendered)
    binding = next(item for item in rbac["items"] if item["kind"] == "RoleBinding")
    prefixed_user = binding["subjects"][0]["name"]
    run(admin + ["apply", "-f", "-"], content=rendered)
    write("gateway.token", run(scoped + ["create", "token", "gateway", "--duration=2400s", "--audience=" + issuer]))
    write("ownership.json", {"tenants": {"management/catalogue": "lab-tenant",
                                        "hosting/ok258-target": "lab-tenant", "hosting/lab-primary": "lab-tenant"}})
    certs()
    app_password, pg_password = secrets.token_hex(24), secrets.token_hex(24)
    write("app-db", app_password)
    write("pg.env", f"POSTGRES_PASSWORD={pg_password}\nPOSTGRES_DB=console\n")
    pg_port, console_port, gateway_port, outbound_port, primary_port = [port() for _ in range(5)]
    assert len({pg_port, console_port, gateway_port, outbound_port, primary_port}) == 5
    PG_ATTEMPTED = True
    run(DOCKER + ["run", "--rm", "-d", "--name", NAME + "-pg", "--env-file", str(ROOT / "pg.env"),
                  "-p", f"127.0.0.1:{pg_port}:5432",
                  "postgres@sha256:69bacad2d537e24ac7f3e54cf875c3f0c2e8a985a40db3f63d27ab777748cd67"])
    for _ in range(30):
        try:
            run(DOCKER + ["exec", NAME + "-pg", "pg_isready", "-h", "127.0.0.1", "-U", "postgres"], timeout=4)
            break
        except RuntimeError:
            time.sleep(1)
    else:
        raise RuntimeError("Lab PostgreSQL did not come up.")
    write("admin-db", f"postgresql://postgres:{pg_password}@127.0.0.1:{pg_port}/console")
    write("app-url", f"postgresql://console:{app_password}@127.0.0.1:{pg_port}/console")
    write("operator-password", secrets.token_hex(24))
    write("pepper", base64.b64encode(secrets.token_bytes(32)).decode())
    write("keys.json", {"lab": base64.b64encode(secrets.token_bytes(32)).decode()})
    origin = f"https://127.0.0.1:{console_port}"
    gateway = f"https://127.0.0.1:{gateway_port}"
    outbound = f"https://127.0.0.1:{outbound_port}/api/cluster-connection/v0alpha1/observations"
    write("enrollment.json", {"chart": {"archive": "https://example.invalid/chart.tgz", "image": "example.invalid/producer@sha256:" + "0" * 64, "sha256": "0" * 64},
                              "outbound": {"url": outbound, "namespace": "ok258-lab", "listenPort": outbound_port, "caFile": str(ROOT / "ca.pem")}})
    config = {
        "OK_CONSOLE_BFF_HOST": "127.0.0.1", "OK_CONSOLE_BFF_PORT": str(console_port), "OK_CONSOLE_ORIGIN": origin,
        "OK_CONSOLE_PROFILE": "ok-local", "OK_CONSOLE_LOCAL_IDENTITY_ENABLED": "true", "OK_CONSOLE_OIDC_ENABLED": "false",
        "OK_CONSOLE_SESSION_STORE_MODE": "postgres", "OK_CONSOLE_POSTGRES_URL_FILE": str(ROOT / "app-url"),
        "OK_CONSOLE_POSTGRES_ALLOW_INSECURE_LOOPBACK": "true", "OK_CONSOLE_SESSION_EPOCH": NAME,
        "OK_CONSOLE_SESSION_ENVELOPE_PRIMARY_KEY_ID": "lab", "OK_CONSOLE_SESSION_ENVELOPE_KEYS_FILE": str(ROOT / "keys.json"),
        "OK_CONSOLE_AUTHORIZATION_REVISION": "lab-base", "OK_CONSOLE_ENVIRONMENT_ID": "lab",
        "OK_CONSOLE_TENANT_ID": "lab-tenant", "OK_CONSOLE_LOCAL_ACCESS_PEPPER_FILE": str(ROOT / "pepper"),
        "OK_CONSOLE_OBSERVED_STATE_MODE": "openkubes",
        "OK_CONSOLE_OBSERVED_STATE_URL": f"https://127.0.0.1:{primary_port}/api/console-observed-state/v0alpha2",
        "OK_CONSOLE_OBSERVED_STATE_CA_FILE": str(ROOT / "ca.pem"),
        "OK_CONSOLE_OBSERVED_STATE_CLIENT_CERT_FILE": str(ROOT / "peer.pem"),
        "OK_CONSOLE_OBSERVED_STATE_CLIENT_KEY_FILE": str(ROOT / "peer.key"),
        "OK_CONSOLE_ENROLLMENT_FILE": str(ROOT / "enrollment.json"), "OK_CONSOLE_LOCAL_TLS_CERT_FILE": str(ROOT / "server.pem"),
        "OK_CONSOLE_LOCAL_TLS_KEY_FILE": str(ROOT / "server.key"), "OK_CONSOLE_LOCAL_GATEWAY_PROFILE_FILE": str(ROOT / "gateway.json"),
        "OK_CONSOLE_LOCAL_GATEWAY_PORT": str(gateway_port), "OK_CONSOLE_LOCAL_GATEWAY_CA_FILE": str(ROOT / "ca.pem"),
        "LAB_ROOT": str(ROOT), "LAB_PRIMARY_PORT": str(primary_port), "LAB_OUTBOUND_URL": outbound,
        "LAB_PRODUCER_SOURCE": str(PRODUCER), "LAB_GATEWAY_ORIGIN": gateway,
        "OK_OBSERVER_RECEIVER_CA_FILE": str(ROOT / "ca.pem"), "OK_OBSERVER_TLS_CERT_FILE": str(ROOT / "peer.pem"),
        "OK_OBSERVER_TLS_KEY_FILE": str(ROOT / "peer.key"),
        "VITE_CONSOLE_DATA_MODE": "bff", "VITE_CONSOLE_AUTH_MODE": "local",
        "NODE_EXTRA_CA_CERTS": str(ROOT / "ca.pem"),
    }
    ENV.update(config)
    run(["node", str(SCRIPTS / "seed.mjs")])
    run(["pnpm", "build"], timeout=90)
    producer = launch("producer", [sys.executable, str(SCRIPTS / "observer.py")])
    console = launch("console", ["node", "bff/server.mjs"])
    wait_ready(origin, producer, console)
    def sql(statement):
        return run(DOCKER + ["exec", "-i", NAME + "-pg", "psql", "-U", "postgres", "-d", "console", "-qAt", "-v", "ON_ERROR_STOP=1"], content=statement)
    for _ in range(35):
        if sql("SELECT activated_at IS NOT NULL AND outbound_snapshot IS NOT NULL FROM ok_console.cluster_enrollments;") == "t":
            break
        time.sleep(1)
    else:
        raise RuntimeError("The live Producer observation did not activate the Outbound enrollment.")
    print("PASS real Kubernetes UID and mTLS Outbound observation activated the enrolled connection", flush=True)
    print(run(["node", str(SCRIPTS / "browser.mjs")], timeout=95), flush=True)
    old = json.loads((ROOT / "first.kubeconfig").read_text())["users"][0]["user"]["token"]
    token = json.loads((ROOT / "operator.kubeconfig").read_text())["users"][0]["user"]["token"]
    pods_path = "/api/v1/namespaces/ok258-lab/pods"
    assert api(gateway + pods_path, token=old) == 403
    assert api(gateway + pods_path) == 401
    assert api(gateway + pods_path, token=token, headers={"Impersonate-User": "other-user"}) == 403
    assert api(gateway + pods_path + "?watch=true", token=token) == 403
    assert api(gateway + "/api/v1/namespaces/ok258-other/pods", token=token) == 403
    assert api(gateway + "/api/v1/namespaces/ok258-lab/secrets", token=token) == 403
    assert api(gateway + pods_path, token=token, method="DELETE") == 403
    assert api(gateway + pods_path + "/example/exec", token=token) == 403
    operator = ["kubectl", "--kubeconfig", str(ROOT / "operator.kubeconfig"), "--request-timeout=8s"]
    result = json.loads(run(operator + ["get", "pods", "-o", "json"]))
    assert all(item["metadata"]["namespace"] == "ok258-lab" for item in result["items"])
    assert any(item["metadata"]["name"].startswith("openkubes-observer-") for item in result["items"])
    assert api(gateway + pods_path + "/" + result["items"][0]["metadata"]["name"], token=token) == 200
    print("PASS exact browser kubeconfig authenticates to kubectl; previous grant revoked; gateway scope enforced", flush=True)

    run(scoped + ["delete", "rolebinding", binding["metadata"]["name"]])
    for _ in range(15):
        if api(gateway + pods_path, token=token) == 403:
            break
        time.sleep(0.3)
    else:
        raise RuntimeError("Native RBAC denial did not converge.")
    run(scoped + ["apply", "-f", "-"], content=json.dumps(binding))
    for _ in range(15):
        if api(gateway + pods_path, token=token) == 200:
            break
        time.sleep(0.3)
    else:
        raise RuntimeError("Restored native RBAC did not converge.")
    cookie = json.loads((ROOT / "logout.json").read_text())
    csrf = next(item["value"] for item in cookie if item["name"] == "__Host-ok_console_csrf")
    headers = {"Cookie": "; ".join(item["name"] + "=" + item["value"] for item in cookie),
               "Origin": origin, "X-CSRF-Token": csrf}
    expires_at = int(sql("SELECT floor(extract(epoch from expires_at)) FROM ok_console.local_gateway_tokens;"))
    sql("UPDATE ok_console.local_gateway_tokens SET expires_at=clock_timestamp()-interval '1 second';")
    assert api(gateway + pods_path, token=token) == 403
    sql(f"UPDATE ok_console.local_gateway_tokens SET expires_at=to_timestamp({expires_at});")
    sql("UPDATE ok_console.cluster_enrollments SET outbound_observed_at=outbound_observed_at-interval '10 minutes';")
    assert api(gateway + pods_path, token=token) == 403
    sql("UPDATE ok_console.cluster_enrollments SET outbound_observed_at=(outbound_snapshot->>'observedAt')::timestamptz;")
    assert api(gateway + pods_path, token=token) == 200
    sql("REVOKE INSERT ON ok_console.local_gateway_audit FROM console;")
    assert api(gateway + pods_path, token=token) == 503
    sql("GRANT INSERT ON ok_console.local_gateway_audit TO console;")
    assert api(gateway + pods_path, token=token) == 200
    assert api(origin + "/api/console/v0/auth/session", method="DELETE", headers=headers) == 204
    assert api(gateway + pods_path, token=token) == 403
    print("PASS native RBAC removal and restore, token expiry, stale observation, audit outage and logout revocation", flush=True)

    audit = []
    for line in (audit_directory / "audit.jsonl").read_text().splitlines():
        event = json.loads(line)
        user = event.get("user", {}).get("username")
        impersonated = event.get("impersonatedUser", {}).get("username")
        if user == profile["credentialSubject"] and impersonated == prefixed_user:
            audit.append({"auditId": event["auditID"], "caller": user, "effectiveUser": impersonated, "verb": event.get("verb"),
                          "resource": event.get("objectRef", {}).get("resource"), "status": event.get("responseStatus", {}).get("code")})
    assert any(item["resource"] == "pods" and item["status"] == 200 for item in audit)
    assert any(item["resource"] == "pods" and item["status"] == 403 for item in audit)
    (EVIDENCE / "kubernetes-audit.json").write_text(json.dumps(audit, indent=2) + "\n")
    log = sql("""SELECT operation || ' ' || outcome || ' ' || COALESCE(http_status::text, '-') || ' ' || count(*)
        FROM ok_console.local_gateway_audit GROUP BY operation,outcome,http_status ORDER BY 1;""")
    (EVIDENCE / "console-audit.txt").write_text(log + "\n")
    linked = set(sql("SELECT upstream_audit_id FROM ok_console.local_gateway_audit WHERE upstream_audit_id IS NOT NULL;").splitlines())
    assert any(item["auditId"] in linked and item["resource"] == "pods" for item in audit)
    print("PASS upstream audit records gateway and impersonated identities for allow and deny", flush=True)


def cleanup():
    for process in CHILDREN:
        try:
            os.killpg(process.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
    for process in CHILDREN:
        try:
            process.wait(timeout=8)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait()
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    failures = []
    for attempted, command in [(PG_ATTEMPTED, DOCKER + ["rm", "-f", NAME + "-pg"]),
                               (KIND_ATTEMPTED, ["kind", "delete", "cluster", "--name", NAME])]:
        if not attempted:
            continue
        try:
            run(command, timeout=30, cleanup=True)
        except Exception as failure:
            # An auto-removed container can already be absent.
            if "No such container" not in str(failure):
                failures.append(str(failure))
    after = baseline(cleanup=True)
    (EVIDENCE / "baseline-after.json").write_text(json.dumps(after, indent=2) + "\n")
    shutil.rmtree(ROOT)
    assert before == after and not failures, f"The Docker/kind baseline changed or cleanup failed: {failures}"
    print("PASS disposable processes and credential files removed; Docker and kind baseline restored", flush=True)


def interrupt(signum, _frame):
    raise InterruptedError(f"Signal {signum} stopped the lab.")


signal.signal(signal.SIGTERM, interrupt)
signal.signal(signal.SIGINT, interrupt)
before = baseline()
(EVIDENCE / "baseline-before.json").write_text(json.dumps(before, indent=2) + "\n")
try:
    exercise()
finally:
    cleanup()
