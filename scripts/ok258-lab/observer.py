"""Wire the unchanged Producer to the disposable API and the lab receiver."""
import json
import os
import ssl
import sys
from dataclasses import replace
from pathlib import Path
from http.server import ThreadingHTTPServer
from threading import Thread
from urllib.parse import urlsplit

sys.path.insert(0, os.environ["LAB_PRODUCER_SOURCE"])
from app import (  # noqa: E402
    KubernetesApiClient, ObservedStateProducer, ProducerConfig, handler_for, outbound_publisher,
)

root = os.environ["LAB_ROOT"]
with open(f"{root}/gateway.json", encoding="utf-8") as file:
    target = urlsplit(json.load(file)["apiOrigin"])
client = KubernetesApiClient(target.hostname, target.port, f"{root}/observer.token", f"{root}/api-ca.pem")
config = ProducerConfig(
    source_mode="hosting-cluster", namespace="ok258-lab", environment_id="lab",
    environment_name="OK-258 lab", management_name="catalogue", hosting_name="ok258-target",
    hosting_namespace="ok258-lab", hosting_deployment="openkubes-observer",
    hosting_profile="Kubernetes observation", cluster_identity_enabled=True,
    ownership_file=f"{root}/ownership.json",
)
target_producer = ObservedStateProducer(client, config)
# The catalogue contains a different name. The actual target is activated only by the mTLS Outbound receiver.
primary = ObservedStateProducer(client, replace(config, hosting_name="lab-primary"))
reused = ObservedStateProducer(client, config)
foreign = ObservedStateProducer(client, replace(config, ownership_file=f"{root}/foreign-ownership.json"))


class LabCatalogue:
    def snapshot_v2(self, **options):
        mode = Path(f"{root}/catalogue-mode").read_text().strip()
        return {"primary": primary, "reused": reused, "foreign": foreign}[mode].snapshot_v2(**options)


server = ThreadingHTTPServer((os.environ.get("LAB_PRIMARY_HOST", "127.0.0.1"), int(os.environ["LAB_PRIMARY_PORT"])),
                             handler_for(LabCatalogue(), require_client_identity=False))
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain(f"{root}/server.pem", f"{root}/server.key")
context.verify_mode = ssl.CERT_REQUIRED
context.load_verify_locations(f"{root}/ca.pem")
server.socket = context.wrap_socket(server.socket, server_side=True)
publisher = outbound_publisher(os.environ["LAB_OUTBOUND_URL"], target_producer)
Thread(target=publisher, daemon=True).start()
server.serve_forever()
