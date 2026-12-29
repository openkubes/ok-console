#!/usr/bin/env python3
"""Continuity verdicts from the recorded evidence: continuity-analyze.py <OUT>. Prints PASS/FAIL/INFO lines."""
import json, sys
out = sys.argv[1]
a, b = (json.load(open(f'{out}/target-{x}.json')) for x in ('before', 'after'))
same = lambda key: a[key] == b[key]
print(('PASS' if same('secrets') else 'FAIL') + ' enrollment trust on the target unchanged (Producer Secrets: UIDs and data digests)')
print(('PASS' if same('pods') else 'FAIL') + ' Producer pods not restarted or replaced')
print(('PASS' if same('rbac') else 'FAIL') + ' Producer RBAC unchanged (UIDs, resourceVersions)')
marks = json.load(open(f'{out}/marks.json'))
samples = [json.loads(line) for line in open(f'{out}/probe.jsonl')]
start, done = marks['upgrade-start'], marks['upgrade-done']
phase = lambda s: 'before' if s['t'] < start else 'during' if s['t'] < done else 'after'
current = lambda s: s['status'] == 200 and s.get('freshness') == 'Current'
summary = {}
for name in ('before', 'during', 'after'):
    group = [s for s in samples if phase(s) == name]
    summary[name] = {'samples': len(group), 'current': sum(map(current, group)),
                     'unreachable': sum(s['status'] == 0 for s in group),
                     'other': sorted({f"{s['status']}/{s.get('freshness')}" for s in group if s['status'] != 0 and not current(s)})}
# Interruption: the span from the first non-Current sample to the next Current one.
gaps, open_at = [], None
for s in samples:
    if not current(s) and open_at is None: open_at = s['t']
    if current(s) and open_at is not None: gaps.append(round((s['t'] - open_at) / 1000, 1)); open_at = None
after = [s for s in samples if s['t'] >= done]
from datetime import datetime
ready = [json.loads(line) for line in open(f'{out}/console-ready.jsonl')]
app_up = lambda t: any('true' in r['ready'] and abs(r['t'] - t) <= 3000 for r in ready)
unreachable = [s for s in samples if s['status'] == 0]
summary['unreachableWhileConsoleReady'] = sum(app_up(s['t']) for s in unreachable)  # test transport (port-forward)
summary['unreachableWhileConsoleNotReady'] = len(unreachable) - summary['unreachableWhileConsoleReady']  # application
down = [r['t'] for r in ready if 'true' not in r['ready']]
summary['consoleNotReadySeconds'] = round((max(down) - min(down)) / 1000 + 2, 1) if down else 0
summary['portForwardStarts'] = len(open(f'{out}/port-forward-starts.txt').read().split())
ms = lambda iso: datetime.fromisoformat(iso.replace('Z', '+00:00')).timestamp() * 1000 if iso else None
first_current = next((s for s in after if current(s)), None)
recovery = round((first_current['t'] - done) / 1000, 1) if first_current else None
newer = next((s for s in after if current(s) and (ms(s.get('observedAt')) or 0) > done), None)
before_rev = {s.get('revision') for s in samples if phase(s) == 'before'}
summary.update({'upgradeSeconds': round((done - start) / 1000, 1), 'interruptionsSeconds': gaps, 'unrecovered': open_at is not None,
                'currentSecondsAfterUpgrade': recovery,
                'observationNewerThanUpgradeSecondsAfterUpgrade': round((newer['t'] - done) / 1000, 1) if newer else None,
                'revisionsBefore': len(before_rev), 'revisionsAfter': len({s.get('revision') for s in after}),
                'newRevisionAfterUpgrade': bool({s.get('revision') for s in after if current(s)} - before_rev)})
json.dump(summary, open(f'{out}/freshness-summary.json', 'w'), indent=1)
print(json.dumps(summary))
print(('PASS' if summary['before']['current'] == summary['before']['samples'] > 0 else 'FAIL') + ' Current throughout before the upgrade')
print(('PASS' if recovery is not None and recovery <= 120 else 'FAIL') + f' Current within 120 s after the upgrade ({recovery} s)')
print(('PASS' if newer and (newer['t'] - done) <= 120_000 else 'FAIL') + f" an observation newer than the upgrade is Current within 120 s ({summary['observationNewerThanUpgradeSecondsAfterUpgrade']} s)")
print(f"INFO observation revisions: {summary['revisionsBefore']} before, {summary['revisionsAfter']} after, new after upgrade: {summary['newRevisionAfterUpgrade']}")
print(('PASS' if not summary['unrecovered'] and all(current(s) for s in after[-6:]) else 'FAIL') + ' Current at the end (last 30 s)')
ids = {s.get('id') for s in samples if s.get('id')}
print(('PASS' if len(ids) == 1 else 'FAIL') + f' cluster identity unchanged ({len(ids)} id)')
reachable = [s for s in samples if s['sessionStatus'] == 200]
print(('PASS' if reachable and all(s.get('sessionSame') for s in reachable) else 'FAIL') + ' the pre-upgrade session kept its subject and permissions')
print(('PASS' if any(s['sessionStatus'] == 200 for s in after) else 'FAIL') + ' the pre-upgrade session still works after the upgrade')
end = json.load(open(f'{out}/probe-end.json'))
print(('PASS' if end['sameAuthorization'] and end['sameCluster'] else 'FAIL') + ' a fresh sign-in sees the same authorization and cluster')
