#!/usr/bin/env bash
# One disposable single-container k3s cluster for the upgrade matrix (not a kind cluster, so it does not count against a
# kind-cluster budget). It bundles Traefik (Ingress, P5) and local-path storage (bundled PostgreSQL).
#   cluster.sh up <name> <kubeconfig out> [api port]   |   cluster.sh down <name>
set -euo pipefail
action=${1:?up|down}; name=${2:?container name}
case $action in
  up)
    out=${3:?kubeconfig path}; port=${4:-26543}
    docker run -d --restart=no --privileged --name "$name" --hostname "$name" --memory 4g \
      -p "127.0.0.1:$port:6443" rancher/k3s:v1.31.4-k3s1 server --tls-san 127.0.0.1 --disable metrics-server >/dev/null
    for _ in $(seq 1 60); do docker exec "$name" test -s /etc/rancher/k3s/k3s.yaml 2>/dev/null && break; sleep 2; done
    umask 077
    docker exec "$name" cat /etc/rancher/k3s/k3s.yaml | sed "s#https://127.0.0.1:6443#https://127.0.0.1:$port#" > "$out"
    for _ in $(seq 1 90); do
      KUBECONFIG=$out kubectl get nodes 2>/dev/null | grep -q ' Ready' && KUBECONFIG=$out kubectl -n kube-system get deploy traefik >/dev/null 2>&1 && break
      sleep 2
    done
    KUBECONFIG=$out kubectl -n kube-system rollout status deploy/traefik --timeout=180s >/dev/null
    KUBECONFIG=$out kubectl get nodes -o wide
    ;;
  down) docker rm -f "$name" >/dev/null && echo "removed $name" ;;
  *) echo "usage: cluster.sh up|down <name> …" >&2; exit 64 ;;
esac
