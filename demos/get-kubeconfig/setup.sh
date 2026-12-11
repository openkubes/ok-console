#!/usr/bin/env bash
set -euo pipefail
umask 077
if [[ $# != 1 || ! -d "$1" || "$(basename "$1")" != ok-kubeconfig-poc.* || -n "$(ls -A "$1")" ]]; then
  printf '%s\n' 'Pass an empty, private, disposable directory named ok-kubeconfig-poc.*' >&2
  exit 2
fi
cd "$1"
chmod 700 .
if [[ -z "${DOCKER_CONTEXT:-}" || "$(docker context show)" != "$DOCKER_CONTEXT" ]]; then
  printf '%s\n' 'Set DOCKER_CONTEXT explicitly to an isolated disposable Docker context.' >&2
  exit 2
fi
if kind get clusters 2>/dev/null | grep -q .; then
  printf '%s\n' 'The Docker context must contain no existing kind clusters.' >&2
  exit 2
fi
suffix=${PWD##*.}
suffix=$(printf %s "$suffix" | tr '[:upper:]' '[:lower:]')
lab="ok-oidc-poc-$suffix"
realm="oidc-poc-$suffix"
export lab realm
[[ "$suffix" =~ ^[a-z0-9]+$ ]]
api_port=$(python3 -c 'import socket; s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])')
idp_port=$(python3 -c 'import socket; s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])')
export api_port idp_port
printf '%s\n' "$lab" > lab-name
docker ps -a --format '{{.Names}}' | sort > containers-before
kind get clusters | sort > clusters-before
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=OK OIDC PoC CA' -keyout ca.key -out ca.crt 2>/dev/null
openssl req -new -newkey rsa:2048 -nodes -subj '/CN=127.0.0.1' -keyout issuer.key -out issuer.csr 2>/dev/null
printf 'subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n' > issuer.ext
openssl x509 -req -in issuer.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 1 -extfile issuer.ext -out issuer.crt 2>/dev/null
python3 - <<'PY'
import os, json, secrets, uuid
realm=os.environ["realm"]
users=[dict(id=str(uuid.uuid4()),username=u,enabled=True,emailVerified=True,email=u+"@example.invalid",firstName=u,lastName="Test",credentials=[dict(type="password",value=secrets.token_urlsafe(24),temporary=False)]) for u in ["reader","denied"]]
client=dict(clientId="ok-console-kubelogin-poc",protocol="openid-connect",publicClient=True,standardFlowEnabled=True,directAccessGrantsEnabled=False,redirectUris=["http://127.0.0.1:8000","http://127.0.0.1:8000/"],attributes={"pkce.code.challenge.method":"S256"})
with open("realm.json","w") as f: json.dump(dict(realm=realm,enabled=True,sslRequired="all",accessTokenLifespan=300,clients=[client],users=users),f)
PY
chmod 644 ca.crt issuer.crt
chmod 600 issuer.key realm.json
cat > kind.yaml <<YAML
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
networking:
  apiServerAddress: 127.0.0.1
  apiServerPort: $api_port
nodes:
- role: control-plane
  extraPortMappings:
  - containerPort: $idp_port
    hostPort: $idp_port
    listenAddress: 127.0.0.1
  extraMounts:
  - hostPath: $PWD/ca.crt
    containerPath: /etc/kubernetes/pki/oidc-poc-ca.crt
    readOnly: true
kubeadmConfigPatches:
- |
  apiVersion: kubeadm.k8s.io/v1beta4
  kind: ClusterConfiguration
  apiServer:
    extraArgs:
    - name: oidc-issuer-url
      value: https://127.0.0.1:$idp_port/realms/$realm
    - name: oidc-client-id
      value: ok-console-kubelogin-poc
    - name: oidc-ca-file
      value: /etc/kubernetes/pki/oidc-poc-ca.crt
    - name: oidc-username-claim
      value: sub
    - name: oidc-username-prefix
      value: "oidc:"
YAML
cleanup_failed() {
  docker rm -f "$lab-idp" >/dev/null 2>&1 || true
  kind delete cluster --name "$lab" >/dev/null 2>&1 || true
}
trap cleanup_failed ERR
trap 'cleanup_failed; exit 124' TERM INT
kind create cluster --name "$lab" --config kind.yaml --image kindest/node:v1.36.4@sha256:099e049362a1526b2db71494e1947aae99bd16290d7c895f2b7ea312e3cbfaed --kubeconfig "$PWD/admin" --wait 120s
# Keycloak runs as UID 1000. Copy the private inputs with matching ownership instead of widening host file permissions.
docker create --name "$lab-idp" --network "container:$lab-control-plane" --user 1000:0 \
  quay.io/keycloak/keycloak:26.6.4@sha256:0aae0de7fca85525f727d3354df17896092de8bb26ae4c12d89c77e5df8cbce4 \
  start-dev --import-realm --hostname="https://127.0.0.1:$idp_port" --https-port="$idp_port" \
  --https-certificate-file=/tmp/kubeconfig-issuer.crt --https-certificate-key-file=/tmp/kubeconfig-issuer.key \
  --http-enabled=false >/dev/null
python3 - <<'PYTAR' | docker cp --archive - "$lab-idp:/"
import sys
import tarfile
from pathlib import Path

with tarfile.open(fileobj=sys.stdout.buffer, mode="w|") as archive:
    folder = tarfile.TarInfo("opt/keycloak/data/import")
    folder.type = tarfile.DIRTYPE
    folder.uid = 1000
    folder.mode = 0o750
    archive.addfile(folder)
    for source, target in [
        ("issuer.key", "tmp/kubeconfig-issuer.key"),
        ("issuer.crt", "tmp/kubeconfig-issuer.crt"),
        ("realm.json", "opt/keycloak/data/import/realm.json"),
    ]:
        info = tarfile.TarInfo(target)
        info.uid = 1000
        info.mode = 0o600
        info.size = Path(source).stat().st_size
        with open(source, "rb") as file:
            archive.addfile(info, file)
PYTAR
docker start "$lab-idp" >/dev/null
for attempt in $(seq 1 50); do
  if curl -fsS --max-time 2 --cacert ca.crt "https://127.0.0.1:$idp_port/realms/$realm/.well-known/openid-configuration" > discovery.json 2>/dev/null; then break; fi
  sleep 2
done
python3 - <<'PY'
import base64, json, os, subprocess
from pathlib import Path
admin=json.loads(subprocess.check_output(["kubectl","--kubeconfig","admin","config","view","--raw","-o","json"]))
cluster=admin["clusters"][0]["cluster"]
issuer=f'https://127.0.0.1:{os.environ["idp_port"]}/realms/{os.environ["realm"]}'
disc=json.loads(Path("discovery.json").read_text())
assert disc["issuer"]==issuer
assert "S256" in disc["code_challenge_methods_supported"]
Path("api-ca.crt").write_bytes(base64.b64decode(cluster["certificate-authority-data"]))
Path("descriptor.json").write_text(json.dumps(dict(server=cluster["server"],apiCa=cluster["certificate-authority-data"],issuer=issuer,issuerCa=base64.b64encode(Path("ca.crt").read_bytes()).decode(),clientId="ok-console-kubelogin-poc")))
realm=json.loads(Path("realm.json").read_text())
Path("reader-sub").write_text(realm["users"][0]["id"])
PY
api_status=$(curl --cacert api-ca.crt --max-time 5 -sS -o /dev/null -w '%{http_code}' "https://127.0.0.1:$api_port/version")
test "$api_status" = 200
kubectl --kubeconfig admin create namespace oidc-poc
kubectl --kubeconfig admin -n oidc-poc run sample --image=registry.k8s.io/pause:3.10 --restart=Never
kubectl --kubeconfig admin -n oidc-poc create role pod-reader --verb=get,list --resource=pods
kubectl --kubeconfig admin -n oidc-poc create rolebinding pod-reader --role=pod-reader --user="oidc:$(cat reader-sub)"
printf 'Lab endpoint and issuer TLS verified\n'
