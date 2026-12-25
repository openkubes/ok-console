"""Federated lab Producer: the unchanged OpenKubes Producer for one disposable kind cluster.

Serves two mTLS endpoints on loopback: the Console's primary catalogue and the cluster's UID-pinned Pull route.
Both require the Console's SPIFFE client identity. Test-owned; started and stopped by run.mjs.
"""
import json
import os
import ssl
import sys
import threading
from dataclasses import replace
from http.server import ThreadingHTTPServer

sys.path.insert(0, os.environ["LAB_PRODUCER_SOURCE"])
from app import KubernetesApiClient, ObservedStateProducer, ProducerConfig, handler_for  # noqa: E402

root = os.environ["LAB_ROOT"]
with open(f"{root}/api.json", encoding="utf-8") as file:
    api = json.load(file)
client = KubernetesApiClient(api["host"], api["port"], f"{root}/observer.token", f"{root}/api-ca.pem")
config = ProducerConfig(
    source_mode="hosting-cluster", namespace=os.environ["LAB_HOSTING_NAMESPACE"], environment_id=os.environ["LAB_ENVIRONMENT_ID"],
    environment_name="Federated lab", management_name="catalogue", hosting_name=os.environ["LAB_CLUSTER_NAME"],
    hosting_namespace=os.environ["LAB_HOSTING_NAMESPACE"], hosting_deployment="openkubes-observer",
    hosting_profile="Kubernetes observation", cluster_identity_enabled=True, ownership_file=f"{root}/ownership.json",
)
identity = os.environ["LAB_CLIENT_IDENTITY"]


def serve(port, producer, name):
    server = ThreadingHTTPServer(("127.0.0.1", port), handler_for(producer, expected_client_identity=identity))
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(f"{root}/{name}.pem", f"{root}/{name}.key")
    context.verify_mode = ssl.CERT_REQUIRED
    context.load_verify_locations(f"{root}/ca.pem")
    server.socket = context.wrap_socket(server.socket, server_side=True)
    threading.Thread(target=server.serve_forever, daemon=True).start()


serve(int(os.environ["LAB_PRIMARY_PORT"]), ObservedStateProducer(client, replace(config, hosting_name="lab-primary")), "primary")
# R1: the route also observes the configured workload Deployments (namespace -> names).
inventory = {namespace: tuple(names) for namespace, names in json.loads(os.environ.get("LAB_INVENTORY", "{}")).items()}
serve(int(os.environ["LAB_ROUTE_PORT"]), ObservedStateProducer(client, replace(config, inventory_namespaces=inventory or None)), "route")
print("producer ready", flush=True)
threading.Event().wait()
