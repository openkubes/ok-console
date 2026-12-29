#!/usr/bin/env python3
"""Upgrade matrix snapshots: identities, versions and SHA-256 digests only. Never prints Secret values.

  snapshot.py take <namespace> <release> <out.json>     (uses kubectl from the environment)
  snapshot.py prune-check <namespace> <release> <dry-run.json>   (helm get manifest vs a --dry-run=server render)
  snapshot.py expect <before.json> <after.json> <rule>...
"""
import hashlib
import json
import os
import subprocess
import sys

RBAC = ('ClusterRole', 'ClusterRoleBinding', 'Role', 'RoleBinding')


def kubectl(*args):
    return json.loads(subprocess.run(['kubectl', '--request-timeout=30s', *args, '-o', 'json'], check=True,
                                     capture_output=True, text=True).stdout)


def digest(data):
    return {k: hashlib.sha256(v.encode()).hexdigest() for k, v in sorted((data or {}).items())}


def take(ns, release):
    secrets = {s['metadata']['name']: {'uid': s['metadata']['uid'], 'data': digest(s.get('data')),
                                       'annotations': {k: v for k, v in (s['metadata'].get('annotations') or {}).items()
                                                       if k.startswith('openkubes.io/')}}
               for s in kubectl('-n', ns, 'get', 'secrets')['items'] if s.get('type') != 'helm.sh/release.v1'}
    workloads = {}
    for kind in ('deployments', 'statefulsets'):
        for w in kubectl('-n', ns, 'get', kind)['items']:
            meta = w['spec']['template']['metadata']
            workloads[f"{w['kind']}/{w['metadata']['name']}"] = {
                'uid': w['metadata']['uid'], 'checksum/pki': (meta.get('annotations') or {}).get('checksum/pki'),
                'ready': w['status'].get('readyReplicas', 0)}
    pods = {p['metadata']['name']: {'uid': p['metadata']['uid'], 'restarts': sum(c.get('restartCount', 0) for c in p['status'].get('containerStatuses', [])),
                                    'ready': all(c.get('ready') for c in p['status'].get('containerStatuses', []))}
            for p in kubectl('-n', ns, 'get', 'pods')['items'] if p['status'].get('phase') == 'Running'}
    rbac = {}
    for item in kubectl('get', 'clusterroles,clusterrolebindings')['items'] + kubectl('get', 'roles,rolebindings', '-A')['items']:
        name = item['metadata']['name']
        if f'{ns}-' in name or item['metadata'].get('namespace') == ns or name.startswith(release):
            rbac[f"{item['kind']}/{item['metadata'].get('namespace', '')}/{name}"] = {
                'uid': item['metadata']['uid'], 'resourceVersion': item['metadata']['resourceVersion'],
                'managedBy': (item['metadata'].get('labels') or {}).get('app.kubernetes.io/managed-by')}
    pvcs = {p['metadata']['name']: p['metadata']['uid'] for p in kubectl('-n', ns, 'get', 'pvc')['items']}
    history = json.loads(subprocess.run(['helm', '-n', ns, 'history', release, '-o', 'json'], check=True,
                                        capture_output=True, text=True).stdout)
    return {'secrets': secrets, 'workloads': workloads, 'pods': pods, 'rbac': rbac, 'pvcs': pvcs,
            'revision': history[-1]['revision'], 'status': history[-1]['status'], 'chart': history[-1]['chart']}


def objects(stream):
    import yaml  # PyYAML
    return {(d['kind'], d['metadata'].get('namespace', ''), d['metadata']['name'])
            for d in yaml.safe_load_all(stream) if d}


def prune_check(ns, release, dry_run_json):
    # Approved historical RBAC preflight (gate 5.1): no RBAC object in the current release may be missing from the
    # candidate render, or Helm would delete it.
    manifest = subprocess.run(['helm', '-n', ns, 'get', 'manifest', release], check=True, capture_output=True, text=True).stdout
    current = {o for o in objects(manifest) if o[0] in RBAC}
    candidate = {o for o in objects(json.load(open(dry_run_json))['manifest']) if o[0] in RBAC}
    removed = sorted(current - candidate)
    print(json.dumps({'rbacInRelease': len(current), 'rbacInCandidate': len(candidate), 'wouldBeDeleted': removed}))
    return 1 if removed else 0


def expect(before, after, rules):
    failures = []
    def check(name, ok):
        print(('PASS ' if ok else 'FAIL ') + name)
        if not ok:
            failures.append(name)
    tls = os.environ.get('RELEASE', 'ok') + '-tls'  # the internal PKI Secret, never an Ingress Secret such as customer-tls
    for rule in rules:
        if rule == 'tls-bytes':
            check(f'{tls} data unchanged', before['secrets'][tls]['data'] == after['secrets'][tls]['data'])
            check(f'{tls} UID unchanged', before['secrets'][tls]['uid'] == after['secrets'][tls]['uid'])
        elif rule == 'tls-annotations':
            check(f'{tls} annotations unchanged', before['secrets'][tls]['annotations'] == after['secrets'][tls]['annotations'])
        elif rule == 'tls-names-recorded':
            a = after['secrets'][tls]['annotations']
            check(f'{tls} records pki-names and keeps pki-inputs',
                  'openkubes.io/pki-names' in a and a.get('openkubes.io/pki-inputs') == before['secrets'][tls]['annotations'].get('openkubes.io/pki-inputs'))
        elif rule == 'other-secrets':
            for name, s in before['secrets'].items():
                if name != tls:
                    check(f'secret {name} data unchanged', after['secrets'].get(name, {}).get('data') == s['data'])
        elif rule == 'pki-checksums':
            for name, w in before['workloads'].items():
                if w['checksum/pki'] is not None:
                    check(f'{name} checksum/pki unchanged', after['workloads'][name]['checksum/pki'] == w['checksum/pki'])
        elif rule == 'postgresql-not-restarted':
            for name, p in before['pods'].items():
                if 'postgresql' in name:
                    check(f'pod {name} not restarted', after['pods'].get(name, {}).get('uid') == p['uid'])
        elif rule == 'rbac-untouched':
            check('RBAC objects unchanged (UIDs and resourceVersions)', before['rbac'] == after['rbac'])
        elif rule == 'rbac-uids':
            check('RBAC objects kept (UIDs)', {k: v['uid'] for k, v in before['rbac'].items()} == {k: v['uid'] for k, v in after['rbac'].items()})
        elif rule == 'pvcs':
            check('PVCs unchanged', before['pvcs'] == after['pvcs'])
        elif rule == 'ready':
            check('all workloads ready', all(w['ready'] >= 1 for w in after['workloads'].values()))
        elif rule == 'same-revision':
            check('release revision unchanged (refused upgrade changed nothing)', before['revision'] == after['revision'] and before == after)
        elif rule == 'new-revision':
            check('release upgraded', after['revision'] > before['revision'] and after['status'] == 'deployed')
        else:
            raise SystemExit(f'unknown rule {rule}')
    return 1 if failures else 0


if __name__ == '__main__':
    command = sys.argv[1]
    if command == 'take':
        json.dump(take(sys.argv[2], sys.argv[3]), open(sys.argv[4], 'w'), indent=1, sort_keys=True)
    elif command == 'prune-check':
        sys.exit(prune_check(sys.argv[2], sys.argv[3], sys.argv[4]))
    elif command == 'expect':
        sys.exit(expect(json.load(open(sys.argv[2])), json.load(open(sys.argv[3])), sys.argv[4:]))
    else:
        raise SystemExit(__doc__)
