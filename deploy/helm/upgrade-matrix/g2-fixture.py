#!/usr/bin/env python3
"""Fixture post-renderer for the upgrade matrix only (the ok-infra g2 shape): drops cluster-scoped objects and RBAC in
namespaces other than G2_NAMESPACE, so a namespace-scoped deployer can install chart 1.2.6. Never used by the chart."""
import os
import sys

import yaml

namespace = os.environ['G2_NAMESPACE']
kept = []
for doc in yaml.safe_load_all(sys.stdin):
    if not doc:
        continue
    kind, ns = doc['kind'], doc['metadata'].get('namespace', namespace)
    if kind.startswith('Cluster') or (kind in ('Role', 'RoleBinding') and ns != namespace):
        continue
    kept.append(doc)
yaml.safe_dump_all(kept, sys.stdout, sort_keys=False)
