"""Qualify the private Console and delegated worker in a disposable kind cluster."""
import base64
import hashlib
import json
import os
from pathlib import Path
import secrets
import sys
import time
from urllib import error, request
import ssl

import run as lab

NS = "ok258-lab"
IMAGE = sys.argv[3]
PYTHON = "python@sha256:2dafa4c95926379dcc636436837cce19e084c7c42cf65f141e011529febca06e"
POSTGRES = "postgres:16-alpine@sha256:cf78e76683b9ca8c5733cbbdce6c9262b45b6767934dd0a95e671f9a0fc20685"
lab.ENV.update({"LAB_DB_TLS": "true", "LAB_ROOT": str(lab.ROOT)})
node = ["node"]


def fixture(occupied, credential, profile, prefixed_user, scoped, binding, audit_directory, app_password, pg_password):
    root, run, write = lab.ROOT, lab.run, lab.write
    occupied.close()

    def k(*args, **kwargs):
        return run(scoped + list(args), **kwargs)

    def apply(*items):
        return k("apply", "-f", "-", content=json.dumps({"apiVersion": "v1", "kind": "List", "items": list(items)}))

    def secret(name, files):
        return {"apiVersion": "v1", "kind": "Secret", "metadata": {"name": name, "namespace": NS},
                "data": {key: base64.b64encode((root / file).read_bytes()).decode() for key, file in files.items()}}

    def config(name, files):
        return {"apiVersion": "v1", "kind": "ConfigMap", "metadata": {"name": name, "namespace": NS},
                "data": {key: Path(file).read_text() for key, file in files.items()}}

    def server_cert(name, alt, usage="serverAuth", ca="ca"):
        write(name + ".ext", "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\n"
              f"extendedKeyUsage={usage}\nauthorityKeyIdentifier=keyid,issuer\nsubjectKeyIdentifier=hash\n{alt}\n")
        run(["openssl", "req", "-new", "-nodes", "-newkey", "rsa:2048", "-subj", "/CN=" + name,
             "-keyout", str(root / (name + ".key")), "-out", str(root / (name + ".csr"))])
        run(["openssl", "x509", "-req", "-days", "1", "-in", str(root / (name + ".csr")),
             "-CA", str(root / (ca + ".pem")), "-CAkey", str(root / (ca + ".key")), "-CAcreateserial",
             "-extfile", str(root / (name + ".ext")), "-out", str(root / (name + ".pem"))])

    def pin(name):
        return hashlib.sha256(ssl.PEM_cert_to_DER_cert((root / (name + ".pem")).read_text())).hexdigest()

    def pod(name, image, port, files, *, env=None, command=None, args=None, configs=None, mount_path="/fixture"):
        labels = {"fixture": name}
        container = {"name": name, "image": image, "imagePullPolicy": "IfNotPresent",
                     "ports": [{"containerPort": port}],
                     "env": [{"name": key, "value": val} for key, val in (env or {}).items()]}
        if command:
            container["command"] = command
        if args:
            container["args"] = args
        container["volumeMounts"] = [{"name": "fixture", "mountPath": mount_path, "readOnly": True}]
        volumes = [{"name": "fixture", "secret": {"secretName": name}}]
        if configs:
            container["volumeMounts"].append({"name": "code", "mountPath": "/code", "readOnly": True})
            volumes.append({"name": "code", "configMap": {"name": name}})
        apply(secret(name, files), *([config(name, configs)] if configs else []),
              {"apiVersion": "apps/v1", "kind": "Deployment", "metadata": {"name": name, "namespace": NS},
               "spec": {"selector": {"matchLabels": labels}, "template": {"metadata": {"labels": labels},
                        "spec": {"automountServiceAccountToken": False, "containers": [container], "volumes": volumes}}}},
              {"apiVersion": "v1", "kind": "Service", "metadata": {"name": name, "namespace": NS},
               "spec": {"selector": labels, "ports": [{"port": port, "targetPort": port}]}})

    def forward(label, deployment, local, remote):
        return lab.launch(label, scoped + ["port-forward", "--address", "127.0.0.1",
                                           "deployment/" + deployment, f"{local}:{remote}"])

    def stop(process):
        if process.poll() is None:
            process.terminate()
            process.wait(timeout=8)

    def wait_forward(label):
        lab.wait_for(lambda: "Forwarding from 127.0.0.1" in (lab.EVIDENCE / (label + ".log")).read_text(),
                     "Disposable port forward did not open: " + label)

    def activations():
        return k("logs", "deployment/ok258-console").splitlines().count("Local access gateway available")

    def forward_gateway(label, previous=0, timeout=25):
        lab.wait_for(lambda: activations() > previous, "The mTLS worker and gateway listener did not become ready.", timeout=timeout)
        process = forward(label, "ok258-console", gateway_port, 8791)
        wait_forward(label)
        return process

    run(["kind", "load", "docker-image", "--name", lab.NAME, IMAGE], timeout=120)
    pg_port, console_port, gateway_port, oidc_port, canonical_port = [lab.port() for _ in range(5)]
    assert len({pg_port, console_port, gateway_port, oidc_port, canonical_port}) == 5
    origin, gateway = f"https://127.0.0.1:{console_port}", f"https://127.0.0.1:{gateway_port}"
    canonical_origin = f"https://127.0.0.1:{canonical_port}"
    issuer = f"https://oidc.{NS}.svc:9443/realm/dev"
    service = f"ok258-console.{NS}.svc"
    canonical_service = f"canonical.{NS}.svc"
    receiver = f"https://{canonical_service}:8788/api/cluster-connection/v0alpha1/observations"
    local_names = "subjectAltName=IP:127.0.0.1,DNS:" + service
    for name, alt in [
        ("console", local_names), ("canonical", "subjectAltName=IP:127.0.0.1,DNS:" + canonical_service),
        ("gateway", "subjectAltName=IP:127.0.0.1"),
        ("postgres", f"subjectAltName=IP:127.0.0.1,DNS:localhost,DNS:postgres.{NS}.svc"),
        ("primary", f"subjectAltName=DNS:primary.{NS}.svc"),
        ("worker", f"subjectAltName=DNS:ok258-target-worker.{NS}.svc"),
        ("oidc", f"subjectAltName=IP:127.0.0.1,DNS:oidc.{NS}.svc")]:
        server_cert(name, alt)
    for name in ("operator", "other-operator", "worker-client"):
        server_cert(name, "", "clientAuth")
    write("pg-password", pg_password)
    pod("postgres", POSTGRES, 5432, {"tls.crt": "postgres.pem", "tls.key": "postgres.key", "password": "pg-password"},
        env={"POSTGRES_PASSWORD_FILE": "/fixture/password", "POSTGRES_DB": "console"},
        command=["/bin/sh", "-ec"], args=[
            "install -o postgres -g postgres -m 0600 /fixture/tls.key /tmp/pg.key; "
            "exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/fixture/tls.crt -c ssl_key_file=/tmp/pg.key"
        ])
    k("rollout", "status", "deployment/postgres", "--timeout=70s", timeout=78)

    def sql(statement):
        return k("exec", "deploy/postgres", "--", "psql", "-XqAt", "-U", "postgres", "-d", "console",
                 "-v", "ON_ERROR_STOP=1", "-c", statement)

    lab.wait_for(lambda: ready_postgres(k), "TLS fixture PostgreSQL did not come up.")
    forward("postgres-forward", "postgres", pg_port, 5432)
    wait_forward("postgres-forward")
    write("app-db", app_password)
    candidate_password = secrets.token_hex(24)
    write("candidate-db", candidate_password)
    write("admin-db", f"postgresql://postgres:{pg_password}@127.0.0.1:{pg_port}/console")
    write("app-url", f"postgresql://console:{app_password}@postgres.{NS}.svc:5432/console")
    write("candidate-url", f"postgresql://candidate:{candidate_password}@postgres.{NS}.svc:5432/console")
    write("operator-password", secrets.token_hex(24))
    write("other-password", secrets.token_hex(24))
    write("pepper", base64.b64encode(secrets.token_bytes(32)).decode())
    write("keys.json", {"lab": base64.b64encode(secrets.token_bytes(32)).decode()})
    write("oidc-secret", secrets.token_hex(24))
    write("candidate-pepper", base64.b64encode(secrets.token_bytes(32)).decode())
    write("candidate-keys.json", {"ok258": base64.b64encode(secrets.token_bytes(32)).decode()})
    write("candidate-oidc-secret", secrets.token_hex(24))
    write("subjects.json", {"version": "v1", "subjects": [{"providerSubject": "federated-reader", "identityId": "federated-reader",
        "displayName": "Federated Lab Reader", "assurance": ["OIDC"], "tenantIds": ["lab-tenant"], "permissions": ["clusters.read", "clusters.register"]}]})
    lab.ENV["LAB_RUN_NAME"] = lab.NAME
    run(node + [str(lab.SCRIPTS / "seed.mjs")])

    pod("oidc", IMAGE, 9443, {"tls.crt": "oidc.pem", "tls.key": "oidc.key", "oidc-secret": "oidc-secret",
        "candidate-oidc-secret": "candidate-oidc-secret"},
        env={"LAB_OIDC_ISSUER": issuer, "LAB_CONSOLE_ORIGIN": origin, "LAB_CANONICAL_ORIGIN": canonical_origin},
        args=["--input-type=module", "-e", (lab.SCRIPTS / "oidc-fixture.mjs").read_text()])
    k("rollout", "status", "deployment/oidc", "--timeout=45s", timeout=50)
    oidc_forward = forward("oidc-forward", "oidc", oidc_port, 9443)
    wait_forward("oidc-forward")

    node_ip = json.loads(k("get", "nodes", "-o", "json"))["items"][0]["status"]["addresses"]
    target_ip = next(a["address"] for a in node_ip if a["type"] == "InternalIP")
    profile["apiOrigin"] = f"https://{target_ip}:6443"
    profile["apiCaFile"] = "/run/ok258/profile/api-ca.pem"
    profile["credentialFile"] = "/run/ok258/target/token"
    write("deployed-profile.json", profile)
    write("api-origin.json", {"apiOrigin": profile["apiOrigin"]})
    write("gateway-target-token", credential)
    pod("primary", PYTHON, 8443, {"server.pem": "primary.pem", "server.key": "primary.key",
        "peer.pem": "peer.pem", "peer.key": "peer.key", "ca.pem": "ca.pem", "api-ca.pem": "api-ca.pem",
        "gateway.json": "api-origin.json", "ownership.json": "ownership.json", "foreign-ownership.json": "foreign-ownership.json",
        "catalogue-mode": "catalogue-mode", "observer.token": "observer.token"},
        env={"LAB_ROOT": "/fixture", "PYTHONUNBUFFERED": "1", "LAB_PRIMARY_HOST": "0.0.0.0", "LAB_PRIMARY_PORT": "8443",
             "LAB_PRODUCER_SOURCE": "/code", "LAB_OUTBOUND_URL": receiver, "OK_OBSERVER_RECEIVER_CA_FILE": "/fixture/ca.pem",
             "OK_OBSERVER_TLS_CERT_FILE": "/fixture/peer.pem", "OK_OBSERVER_TLS_KEY_FILE": "/fixture/peer.key"},
        command=["python", "/code/observer.py"],
        configs={"observer.py": lab.SCRIPTS / "observer.py", **{name: lab.PRODUCER / name for name in
                 ("app.py", "workload_inventory.py", "virtual_machine_inventory.py")}})

    write("enrollment.json", {"chart": {"archive": "https://example.invalid/chart.tgz",
          "image": "example.invalid/producer@sha256:" + "0" * 64, "sha256": "0" * 64},
          "terminal": {"clientId": "ok258-lab", "jwks": issuer + "/jwks"},
          "outbound": {"url": receiver, "namespace": NS, "listenPort": 8788, "caFile": "/base/ca.pem"}})
    base_files = {name: name for name in ["ca.pem", "peer.pem", "peer.key", "enrollment.json"]}
    canonical_auth = {name: name for name in ["keys.json", "oidc-secret", "subjects.json", "pepper"]}
    write("excluded-accounts.json", {})
    apply(secret("ok258-base", base_files), secret("baseline-postgres", {"url": "app-url"}),
          secret("baseline-auth", canonical_auth),
          secret("baseline-receiver-tls", {"tls.crt": "canonical.pem", "tls.key": "canonical.key"}),
          secret("baseline-local-access", {"accounts.json": "excluded-accounts.json", "pepper": "pepper"}),
          secret("ok258-postgres", {"url": "candidate-url", "ca.crt": "ca.pem"}),
          secret("ok258-console-auth", {"keys.json": "candidate-keys.json", "pepper": "candidate-pepper",
                 "oidc-client-secret": "candidate-oidc-secret", "oidc-subjects.json": "subjects.json"}),
          secret("ok258-operator-ca", {"ca.crt": "ca.pem"}),
          secret("ok258-console-tls", {"tls.crt": "console.pem", "tls.key": "console.key"}), secret("ok258-access-profile", {"profile.json": "deployed-profile.json", "api-ca.pem": "api-ca.pem"}),
          secret("ok258-worker-client", {"ca.crt": "ca.pem", "tls.crt": "worker-client.pem", "tls.key": "worker-client.key"}),
          secret("ok258-worker-server", {"ca.crt": "ca.pem", "tls.crt": "worker.pem", "tls.key": "worker.key"}),
          secret("ok258-target-credential", {"token": "gateway-target-token"}))

    env = {"NODE_ENV": "production", "NODE_EXTRA_CA_CERTS": "/base/ca.pem", "OK_CONSOLE_BFF_HOST": "0.0.0.0",
           "OK_CONSOLE_BFF_PORT": "8787", "OK_CONSOLE_OBSERVED_STATE_MODE": "openkubes",
           "OK_CONSOLE_OBSERVED_STATE_URL": f"https://primary.{NS}.svc:8443/api/console-observed-state/v0alpha2",
           "OK_CONSOLE_OBSERVED_STATE_TIMEOUT_MS": "12000", "OK_CONSOLE_OBSERVED_STATE_CA_FILE": "/base/ca.pem", "OK_CONSOLE_OBSERVED_STATE_CLIENT_CERT_FILE": "/base/peer.pem",
           "OK_CONSOLE_OBSERVED_STATE_CLIENT_KEY_FILE": "/base/peer.key",
           "OK_CONSOLE_ORIGIN": origin, "OK_CONSOLE_OIDC_ENABLED": "true", "OK_CONSOLE_OIDC_ISSUER": issuer,
           "OK_CONSOLE_OIDC_PROVIDER_ID": "lab", "OK_CONSOLE_OIDC_CLIENT_ID": "ok258-lab",
           "OK_CONSOLE_OIDC_CLIENT_SECRET_FILE": "/canonical-auth/oidc-secret", "OK_CONSOLE_OIDC_SUBJECT_MAPPINGS_FILE": "/canonical-auth/subjects.json",
           "OK_CONSOLE_SESSION_STORE_MODE": "postgres", "OK_CONSOLE_POSTGRES_URL_FILE": "/database/url",
           "OK_CONSOLE_POSTGRES_CA_FILE": "/base/ca.pem", "OK_CONSOLE_SESSION_EPOCH": lab.NAME + "-canonical",
           "OK_CONSOLE_SESSION_ENVELOPE_PRIMARY_KEY_ID": "lab", "OK_CONSOLE_SESSION_ENVELOPE_KEYS_FILE": "/canonical-auth/keys.json",
           "OK_CONSOLE_AUTHORIZATION_REVISION": "lab-base", "OK_CONSOLE_LOCAL_ACCESS_PEPPER_FILE": "/local/pepper",
           "OK_CONSOLE_LOCAL_ACCESS_MODE": "breakglass", "OK_CONSOLE_LOCAL_ACCESS_ACCOUNTS_FILE": "/local/accounts.json",
           "OK_CONSOLE_ENVIRONMENT_ID": "lab", "OK_CONSOLE_TENANT_ID": "lab-tenant",
           "OK_CONSOLE_ENROLLMENT_FILE": "/base/enrollment.json", "OK_CONSOLE_LOCAL_TLS_CERT_FILE": "/receiver/tls.crt",
           "OK_CONSOLE_LOCAL_TLS_KEY_FILE": "/receiver/tls.key"}
    canonical_env = {**env, "OK_CONSOLE_ORIGIN": canonical_origin,
                     "OK_CONSOLE_SESSION_EPOCH": lab.NAME + "-canonical", "OK_CONSOLE_LOCAL_ACCESS_MODE": "disabled",
                     "OK_CONSOLE_POSTGRES_URL_FILE": "/base/app-url", "OK_CONSOLE_LOCAL_ACCESS_PEPPER_FILE": "/base/pepper",
                     "OK_CONSOLE_SESSION_ENVELOPE_KEYS_FILE": "/base/keys.json",
                     "OK_CONSOLE_OIDC_CLIENT_SECRET_FILE": "/base/oidc-secret", "OK_CONSOLE_OIDC_SUBJECT_MAPPINGS_FILE": "/base/subjects.json",
                     "OK_CONSOLE_LOCAL_TLS_CERT_FILE": "/base/canonical.pem", "OK_CONSOLE_LOCAL_TLS_KEY_FILE": "/base/canonical.key"}
    pod("canonical", IMAGE, 8788, {**base_files, **canonical_auth, **{name: name for name in ["app-url", "canonical.pem", "canonical.key"]}},
        env=canonical_env, mount_path="/base")
    for service_name, port in [("postgres", 5432), ("primary", 8443)]:
        apply({"apiVersion": "networking.k8s.io/v1", "kind": "NetworkPolicy",
               "metadata": {"name": service_name + "-ingress", "namespace": NS},
               "spec": {"podSelector": {"matchLabels": {"fixture": service_name}}, "policyTypes": ["Ingress"],
                        "ingress": [{"from": [{"podSelector": {"matchLabels": {"fixture": "canonical"}}},
                                              {"podSelector": {"matchLabels": {"app.kubernetes.io/name": "ok258-console"}}}],
                                     "ports": [{"protocol": "TCP", "port": port}]}]}})
    base = {"metadata": {"namespace": NS}, "spec": {"template": {"spec": {"dnsConfig": {"options": [{"name": "ndots", "value": "1"}]}, "securityContext": {
            "runAsUser": 1000, "runAsGroup": 1000, "fsGroup": 1000, "runAsNonRoot": True},
            "containers": [{"name": "console", "image": IMAGE, "env": [{"name": k, "value": v} for k, v in env.items()],
                            "ports": [{"containerPort": 8787}],
                            "readinessProbe": {"httpGet": {"scheme": "HTTPS", "path": "/health/ready", "port": 8787}},
                            "volumeMounts": [{"name": "base", "mountPath": "/base", "readOnly": True},
                                             {"name": "db", "mountPath": "/database", "readOnly": True},
                                             {"name": "auth", "mountPath": "/canonical-auth", "readOnly": True},
                                             {"name": "receiver-tls", "mountPath": "/receiver", "readOnly": True},
                                             {"name": "local-access", "mountPath": "/local", "readOnly": True}]}],
            "volumes": [{"name": "base", "secret": {"secretName": "ok258-base", "defaultMode": 288}},
                        {"name": "db", "secret": {"secretName": "baseline-postgres", "defaultMode": 288}},
                        {"name": "auth", "secret": {"secretName": "baseline-auth", "defaultMode": 288}},
                        {"name": "receiver-tls", "secret": {"secretName": "baseline-receiver-tls", "defaultMode": 288}},
                        {"name": "local-access", "secret": {"secretName": "baseline-local-access", "defaultMode": 288}}]}}}}
    settings = {"image": IMAGE, "consoleOrigin": origin, "gatewayOrigin": gateway, "operatorPin": pin("operator"),
                "consoleClientPin": pin("worker-client"), "epoch": lab.NAME, "targetCidr": target_ip + "/32", "targetPort": 6443,
                "gatewayEnabled": True, "oidcClientId": "ok258-personal", "databaseSelector": {"fixture": "postgres"},
                "producerSelector": {"fixture": "primary"},
                "oidcEgress": {"to": [{"podSelector": {"matchLabels": {"fixture": "oidc"}}}], "ports": [{"protocol": "TCP", "port": 9443}]}}
    write("baseline.json", base)
    write("settings.json", settings)

    def candidate():
        return json.loads(run(node + ["deploy/kubernetes/ok258-dev-candidate.mjs", str(root / "baseline.json"), str(root / "settings.json")]))["items"]

    items = candidate()
    apply(*items)
    policies = json.loads(k("get", "networkpolicies", "-o", "json"))["items"]
    assert {policy["metadata"]["name"] for policy in policies} == {
        "ok258-console-ingress", "ok258-console-egress", "ok258-target-worker-ingress", "ok258-target-worker-egress",
        "postgres-ingress", "primary-ingress",
    }
    k("rollout", "status", "deployment/ok258-console", "--timeout=60s", timeout=68)
    console = forward("console-forward", "ok258-console", console_port, 8787)
    wait_forward("console-forward")
    lab.wait_ready(origin, console)
    lab.wait_for(lambda: sql("SELECT activated_at IS NOT NULL AND outbound_observed_at IS NOT NULL FROM ok_console.cluster_enrollments;") == "t",
                 "Actual Outbound observation was not recorded.")
    assert sql("SET ROLE candidate; SELECT has_table_privilege('ok_console.cluster_enrollments', 'SELECT') AND NOT has_any_column_privilege('ok_console.cluster_enrollments', 'INSERT, UPDATE') AND NOT has_table_privilege('ok_console.cluster_enrollments', 'DELETE, TRUNCATE');") == "t"
    lab.ENV.update({"LAB_CONSOLE_ORIGIN": origin, "LAB_GATEWAY_ORIGIN": gateway,
                    "LAB_OIDC_BROWSER": f"https://127.0.0.1:{oidc_port}", "LAB_ROOT": str(root),
                    "LAB_CANONICAL_ORIGIN": canonical_origin, "NODE_EXTRA_CA_CERTS": str(root / "ca.pem")})
    canonical = forward("canonical-console-forward", "canonical", canonical_port, 8787)
    wait_forward("canonical-console-forward")
    lab.wait_ready(canonical_origin, canonical)
    canonical_selector = json.loads(k("get", "service/canonical", "-o", "json"))["spec"]["selector"]
    canonical_revision = k("get", "deployment/canonical", "-o", "jsonpath={.metadata.uid}:{.metadata.generation}")
    print(run(node + [str(lab.SCRIPTS / "kubernetesBrowser.mjs"), "canonical-oidc"], timeout=25), flush=True)
    canonical_epoch = lab.NAME + "-canonical"
    sql(f"""INSERT INTO ok_console.oidc_transactions (transaction_digest,payload_envelope,key_id,deployment_epoch,expires_at)
            VALUES ('{'t' * 43}','fixture','lab','{canonical_epoch}',clock_timestamp()+interval '10 minutes');""")
    assert sql(f"""SET ROLE candidate; WITH affected AS (
            UPDATE ok_console.sessions SET revoked_at=clock_timestamp() WHERE deployment_epoch='{canonical_epoch}' RETURNING 1),
          removed AS (DELETE FROM ok_console.oidc_transactions WHERE deployment_epoch='{canonical_epoch}' RETURNING 1)
          SELECT NOT EXISTS (SELECT FROM affected) AND NOT EXISTS (SELECT FROM removed)
            AND NOT EXISTS (SELECT FROM ok_console.sessions WHERE deployment_epoch='{canonical_epoch}')
            AND NOT EXISTS (SELECT FROM ok_console.oidc_transactions WHERE deployment_epoch='{canonical_epoch}')
            AND NOT EXISTS (SELECT FROM ok_identity.accounts WHERE username='lab-other-reader');""") == "t"
    assert sql(f"""SET ROLE console; SELECT EXISTS (SELECT FROM ok_console.sessions WHERE deployment_epoch='{canonical_epoch}' AND revoked_at IS NULL)
           AND EXISTS (SELECT FROM ok_console.oidc_transactions WHERE deployment_epoch='{canonical_epoch}')
           AND EXISTS (SELECT FROM ok_identity.accounts WHERE username='lab-other-reader');""") == "t"
    try:
        sql("SET ROLE candidate; UPDATE ok_identity.accounts SET revision=revision WHERE username='lab-operator';")
        raise AssertionError("Candidate role could update the approved account revision.")
    except RuntimeError as error:
        assert "row-level security policy" in str(error)
    assert sql("SET ROLE console; UPDATE ok_identity.accounts SET revision=revision WHERE username='lab-operator' RETURNING username;") == "lab-operator"
    print("PASS PostgreSQL separated canonical sessions, OIDC transactions and the unapproved Local account from the candidate", flush=True)
    print(run(node + [str(lab.SCRIPTS / "kubernetesBrowser.mjs"), "startup-outage"], timeout=25), flush=True)
    print("PASS Console and actual mTLS Outbound started while the gateway TLS Secret was absent", flush=True)
    apply(secret("ok258-browser-tls", {"ca.crt": "ca.pem", "tls.crt": "gateway.pem", "tls.key": "gateway.key"}))
    gateway_proc = forward_gateway("gateway-forward", timeout=95)
    assert lab.api(gateway + "/api") == 401
    print(run(node + [str(lab.SCRIPTS / "kubernetesBrowser.mjs")], timeout=75), flush=True)
    file = root / "operator.kubeconfig"
    token = json.loads(file.read_text())["users"][0]["user"]["token"]
    pods_path = "/api/v1/namespaces/ok258-lab/pods"
    result = json.loads(run(["kubectl", "--kubeconfig", str(file), "--request-timeout=8s", "get", "pods", "-o", "json"]))
    assert all(item["metadata"]["namespace"] == NS for item in result["items"])
    assert any(item["metadata"]["name"].startswith("openkubes-observer-") for item in result["items"])
    assert lab.api(gateway + "/api/v1/namespaces/ok258-other/pods", token=token) == 403
    assert lab.api(gateway + "/api/v1/namespaces/ok258-lab/secrets", token=token) == 403
    assert sql("SELECT EXISTS(SELECT 1 FROM ok_console.local_gateway_audit WHERE outcome='issued');") == "t"
    linked = set(sql("SELECT upstream_audit_id FROM ok_console.local_gateway_audit WHERE outcome='completed' AND upstream_audit_id IS NOT NULL;").splitlines())
    audit = [event for event in map(json.loads, (audit_directory / "audit.jsonl").read_text().splitlines())
             if event.get("impersonatedUser", {}).get("username") == prefixed_user]
    assert any(event.get("auditID") in linked and event.get("objectRef", {}).get("resource") == "pods"
               and event.get("user", {}).get("username") == profile["credentialSubject"] for event in audit)
    (lab.EVIDENCE / "correlated-audit.json").write_text(json.dumps([
        {"auditId": event["auditID"], "operation": event.get("verb"), "resource": event.get("objectRef", {}).get("resource"),
         "caller": event.get("user", {}).get("username"), "effectiveUser": prefixed_user}
        for event in audit if event.get("auditID") in linked], indent=2) + "\n")
    distinct = {entry["metadata"]["name"]: entry for entry in items if entry["kind"] == "Deployment"}
    assert "ok258-target-credential" not in [v.get("secret", {}).get("secretName") for v in distinct["ok258-console"]["spec"]["template"]["spec"]["volumes"]]
    print("PASS browser download works unchanged with kubectl, scoped denials and PostgreSQL/upstream audit", flush=True)

    previous_activation = activations()
    k("scale", "deployment/ok258-target-worker", "--replicas=0")
    previous_outbound = sql("SELECT outbound_observed_at FROM ok_console.cluster_enrollments;")
    print(run(node + [str(lab.SCRIPTS / "kubernetesBrowser.mjs"), "outage"], timeout=25), flush=True)
    assert lab.api(origin + "/health/ready") == 204
    lab.wait_for(lambda: sql("SELECT outbound_observed_at FROM ok_console.cluster_enrollments;") != previous_outbound,
                 "Outbound stopped during delegated worker outage.")
    assert lab.status(gateway + pods_path, token=token) in (None, 503)
    k("scale", "deployment/ok258-target-worker", "--replicas=1")
    k("rollout", "status", "deployment/ok258-target-worker", "--timeout=45s", timeout=50)
    stop(gateway_proc)
    gateway_proc = forward_gateway("worker-recovered-gateway-forward", previous_activation)
    # OK-261: user credentials are independent of gateway activations; recovery restores access with the same file.
    lab.wait_for(lambda: lab.status(gateway + pods_path, token=token) == 200, "Recovery did not restore the existing credential.")
    print("PASS separate worker outage left Console and Outbound healthy and recovery kept the user credential", flush=True)

    fresh = run(node + [str(lab.SCRIPTS / "kubernetesBrowser.mjs"), "recover"], timeout=25)
    print(fresh, flush=True)
    recovered = json.loads(file.read_text())["users"][0]["user"]["token"]
    assert lab.api(gateway + pods_path, token=recovered) == 200
    print(run(node + [str(lab.SCRIPTS / "kubernetesBrowser.mjs"), "logout"], timeout=15), flush=True)
    assert lab.api(gateway + pods_path, token=recovered) == 200
    print(run(node + [str(lab.SCRIPTS / "kubernetesBrowser.mjs"), "fresh-session"], timeout=25), flush=True)
    before_audit_failure = json.loads(file.read_text())["users"][0]["user"]["token"]
    assert lab.api(gateway + pods_path, token=before_audit_failure) == 200
    previous_activation = activations()
    sql("REVOKE INSERT ON ok_console.local_gateway_audit FROM candidate;")
    print(run(node + [str(lab.SCRIPTS / "kubernetesBrowser.mjs"), "outage"], timeout=25), flush=True)
    assert lab.api(origin + "/health/ready") == 204
    assert lab.status(gateway + pods_path, token=before_audit_failure) in (None, 503)
    sql("GRANT INSERT ON ok_console.local_gateway_audit TO candidate;")
    stop(gateway_proc)
    gateway_proc = forward_gateway("audit-recovered-gateway-forward", previous_activation)
    lab.wait_for(lambda: lab.status(gateway + pods_path, token=before_audit_failure) == 200, "Audit recovery did not restore the credential.")
    print("PASS unavailable gateway audit blocked issuance while Console stayed ready", flush=True)
    print(run(node + [str(lab.SCRIPTS / "kubernetesBrowser.mjs"), "fresh-session"], timeout=25), flush=True)
    before_audit_error = json.loads(file.read_text())["users"][0]["user"]["token"]
    assert lab.api(gateway + pods_path, token=before_audit_error) == 200
    previous_activation = activations()
    sql("""CREATE FUNCTION ok_console.reject_test_audit() RETURNS trigger LANGUAGE plpgsql AS $$
           BEGIN RAISE EXCEPTION 'disposable audit failure'; END; $$;
           CREATE TRIGGER reject_test_audit BEFORE INSERT ON ok_console.local_gateway_audit
           FOR EACH ROW WHEN (NEW.outcome = 'authorized') EXECUTE FUNCTION ok_console.reject_test_audit();""")
    assert lab.status(gateway + pods_path, token=before_audit_error) in (None, 503)
    sql("DROP TRIGGER reject_test_audit ON ok_console.local_gateway_audit; DROP FUNCTION ok_console.reject_test_audit();")
    stop(gateway_proc)
    gateway_proc = forward_gateway("after-single-audit-error-forward", previous_activation)
    assert lab.api(gateway + pods_path, token=before_audit_error) == 200
    print("PASS a single audit statement failure retired the activation; the user credential works after recovery", flush=True)
    print(run(node + [str(lab.SCRIPTS / "kubernetesBrowser.mjs"), "recover"], timeout=25), flush=True)
    restored = json.loads(file.read_text())["users"][0]["user"]["token"]
    assert lab.api(gateway + pods_path, token=restored) == 200

    # Keep the canonical receiver and the candidate's read-only Console through feature rollback.
    access_resources = json.loads(run(node + ["deploy/kubernetes/ok258-access-rbac.mjs", str(root / "gateway.json")]))["items"]
    impersonation_binding = next(entry for entry in access_resources if entry["kind"] == "ClusterRoleBinding")
    service_account = next(entry for entry in access_resources if entry["kind"] == "ServiceAccount")

    def impersonation_allowed():
        review = {"apiVersion": "authorization.k8s.io/v1", "kind": "SelfSubjectAccessReview",
                  "spec": {"resourceAttributes": {"verb": "impersonate", "group": "", "resource": "users", "name": prefixed_user}}}
        result = k("create", "--as=" + profile["credentialSubject"], "--raw", "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews",
                   "-f", "-", content=json.dumps(review))
        return json.loads(result)["status"]["allowed"]

    def target_credential_valid(token):
        review = {"apiVersion": "authentication.k8s.io/v1", "kind": "TokenReview",
                  "spec": {"token": token, "audiences": [profile["credentialAudience"]]}}
        result = k("create", "--raw", "/apis/authentication.k8s.io/v1/tokenreviews", "-f", "-", content=json.dumps(review))
        return json.loads(result)["status"].get("authenticated", False)

    assert impersonation_allowed() and target_credential_valid(credential)
    settings["gatewayEnabled"] = False
    write("settings.json", settings)
    # OK-261 rollback step: credentials outlive activations, so the migration owner revokes them explicitly.
    sql("UPDATE ok_console.local_gateway_credentials SET revoked_at=clock_timestamp(), revoke_reason='Revoked' WHERE revoked_at IS NULL;")
    stop(console)
    stop(gateway_proc)
    apply(*candidate())
    k("delete", "deployment/ok258-target-worker", "service/ok258-target-worker",
      "networkpolicy/ok258-target-worker-ingress", "networkpolicy/ok258-target-worker-egress", "--timeout=45s", timeout=50)
    k("delete", "clusterrolebinding/" + impersonation_binding["metadata"]["name"],
      "serviceaccount/" + service_account["metadata"]["name"], "secret/ok258-target-credential", "--timeout=25s", timeout=30)
    assert not impersonation_allowed()
    lab.wait_for(lambda: not target_credential_valid(credential), "The previous target credential still authenticates.")
    k("rollout", "status", "deployment/ok258-console", "--timeout=45s", timeout=50)
    console = forward("rollback-console-forward", "ok258-console", console_port, 8787)
    wait_forward("rollback-console-forward")
    lab.wait_ready(origin, console)
    print(run(node + [str(lab.SCRIPTS / "kubernetesBrowser.mjs"), "disabled"], timeout=15), flush=True)
    assert json.loads(k("get", "service/ok258-console", "-o", "json"))["spec"]["ports"][0]["port"] == 8787
    assert len(json.loads(k("get", "service/ok258-console", "-o", "json"))["spec"]["ports"]) == 1
    assert not k("get", "deployment/ok258-target-worker", "service/ok258-target-worker", "--ignore-not-found", "-o", "name")
    probe = forward("rollback-gateway-probe", "ok258-console", gateway_port, 8791)
    wait_forward("rollback-gateway-probe")
    assert lab.status(gateway + pods_path, token=restored) is None
    stop(probe)
    previous_outbound = sql("SELECT outbound_observed_at FROM ok_console.cluster_enrollments;")
    lab.wait_for(lambda: sql("SELECT outbound_observed_at FROM ok_console.cluster_enrollments;") != previous_outbound,
                 "Canonical Outbound stopped during candidate rollback.")
    assert sql("SELECT cluster_uid FROM ok_console.cluster_enrollments;") == profile["clusterUid"]
    assert json.loads(k("get", "service/canonical", "-o", "json"))["spec"]["selector"] == canonical_selector
    assert k("get", "deployment/canonical", "-o", "jsonpath={.metadata.uid}:{.metadata.generation}") == canonical_revision
    print(run(node + [str(lab.SCRIPTS / "kubernetesBrowser.mjs"), "canonical-oidc"], timeout=25), flush=True)
    stop(console)
    stop(oidc_forward)
    k("scale", "deployment/oidc", "--replicas=0")
    lab.wait_for(lambda: not k("get", "pods", "-l", "fixture=oidc", "-o", "name"),
                 "The OIDC fixture was still running after its Kubernetes termination grace period.", timeout=50)
    apply(service_account, impersonation_binding)
    assert impersonation_allowed()
    fresh_credential = k("create", "token", "gateway", "--duration=2400s", "--audience=" + profile["credentialAudience"])
    assert target_credential_valid(fresh_credential) and not target_credential_valid(credential)
    write("gateway-target-token", fresh_credential)
    apply(secret("ok258-target-credential", {"token": "gateway-target-token"}))
    apply(*items)
    k("rollout", "status", "deployment/ok258-console", "--timeout=45s", timeout=50)
    console = forward("reenabled-console-forward", "ok258-console", console_port, 8787)
    wait_forward("reenabled-console-forward")
    gateway_proc = forward_gateway("reenabled-gateway-forward")
    lab.wait_for(lambda: lab.status(gateway + pods_path, token=restored) == 403, "Re-enable revived a token.")
    console_identity = k("get", "pod", "-l", "app.kubernetes.io/name=ok258-console", "-o",
                         "jsonpath={.items[0].metadata.uid}:{.items[0].status.containerStatuses[0].restartCount}")
    print(run(node + [str(lab.SCRIPTS / "kubernetesBrowser.mjs"), "no-oidc"], timeout=25), flush=True)
    assert lab.api(gateway + pods_path, token=json.loads(file.read_text())["users"][0]["user"]["token"]) == 200
    print("PASS Local sign-in and issuance survive OIDC discovery failure without a federated fallback", flush=True)
    k("scale", "deployment/oidc", "--replicas=1")
    k("rollout", "status", "deployment/oidc", "--timeout=45s", timeout=50)
    forward("recovered-oidc-forward", "oidc", oidc_port, 9443)
    wait_forward("recovered-oidc-forward")
    print(run(node + [str(lab.SCRIPTS / "kubernetesBrowser.mjs"), "oidc-recovered"], timeout=25), flush=True)
    assert console_identity == k("get", "pod", "-l", "app.kubernetes.io/name=ok258-console", "-o",
                                 "jsonpath={.items[0].metadata.uid}:{.items[0].status.containerStatuses[0].restartCount}")
    print("PASS rollback revoked target impersonation and stopped the worker while canonical OIDC and Outbound continued", flush=True)

    before_rotation = json.loads(file.read_text())["users"][0]["user"]["token"]
    profile["ownerApproval"] = "ok258/disposable/rotated"
    write("deployed-profile.json", profile)
    apply(secret("ok258-access-profile", {"profile.json": "deployed-profile.json", "api-ca.pem": "api-ca.pem"}))
    stop(console)
    stop(gateway_proc)
    for deployment in ("ok258-console", "ok258-target-worker"):
        k("rollout", "restart", "deployment/" + deployment)
    for deployment in ("ok258-console", "ok258-target-worker"):
        k("rollout", "status", "deployment/" + deployment, "--timeout=50s", timeout=55)
    console = forward("rotated-console-forward", "ok258-console", console_port, 8787)
    wait_forward("rotated-console-forward")
    forward_gateway("rotated-gateway-forward")
    assert lab.api(gateway + pods_path, token=before_rotation) == 403
    print(run(node + [str(lab.SCRIPTS / "kubernetesBrowser.mjs"), "fresh-session"], timeout=25), flush=True)
    assert lab.api(gateway + pods_path, token=json.loads(file.read_text())["users"][0]["user"]["token"]) == 200
    revision = k("exec", "deployment/ok258-target-worker", "--", "/nodejs/bin/node", "--input-type=module", "-e",
                 "import {loadAccessProfile} from './access-gateway/profile.mjs';"
                 "const profile=await loadAccessProfile(process.env.OK_CONSOLE_LOCAL_GATEWAY_PROFILE_FILE);"
                 "if(profile.ownerApproval!=='ok258/disposable/rotated') process.exit(1); console.log(profile.revision);")
    assert sql("SELECT profile_revision FROM ok_console.local_gateway_audit WHERE outcome='issued' ORDER BY recorded_at DESC LIMIT 1;") == revision
    print("PASS coordinated profile rotation recovered with a new grant and rejected the previous grant", flush=True)


def ready_postgres(k):
    try:
        return bool(k("exec", "deploy/postgres", "--", "pg_isready", "-h", "127.0.0.1", "-U", "postgres", timeout=5))
    except RuntimeError:
        return False


def qualify(*args):
    scoped = args[4]
    try:
        fixture(*args)
    except Exception:
        for arguments in [
            ["get", "pods", "-o", "wide"], ["get", "events", "--sort-by=.lastTimestamp"],
            ["logs", "deploy/ok258-console", "--tail=30"], ["logs", "deploy/ok258-target-worker", "--tail=30"],
            ["logs", "deploy/canonical", "--tail=20"],
            ["logs", "deploy/primary", "--tail=20"], ["logs", "deploy/oidc", "--tail=20"], ["logs", "deploy/postgres", "--tail=20"],
        ]:
            try:
                print(lab.run(scoped + arguments, timeout=5), flush=True)
            except RuntimeError as error:
                print(error, flush=True)
        raise


if __name__ == "__main__":
    lab.qualify_runtime = qualify
    lab.main()
