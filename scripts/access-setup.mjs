#!/usr/bin/env node
// Prints the access-setup objects a cluster owner applies with their own credential (docs/install/access-setup.md):
//   node scripts/access-setup.mjs [--super-admin-cluster-admin] [--protected kube-system,openkubes-*,…] [--console-namespace ns] [--audience aud] | kubectl apply -f -
// --audience (OK-275): the cluster API server's own token audience, when it is not the in-cluster default; the Console's
// profile for this cluster must carry the same value.
// The protected list defaults to the Console's (OK_CONSOLE_PROTECTED_NAMESPACES / OK_CONSOLE_NAMESPACE, else the ADR
// default) and must match the Console installation's setting.
import { accessSetupDocuments } from '../bff/accessAssignments/accessSetup.mjs'
import { protectedNamespacesFrom } from '../bff/accessAssignments/protectedNamespaces.mjs'

const args = process.argv.slice(2)
const value = (flag) => {
  const index = args.indexOf(flag)
  return index >= 0 ? args[index + 1] : undefined
}
const known = new Set(['--super-admin-cluster-admin', '--protected', '--console-namespace', '--audience'])
for (let i = 0; i < args.length; i++) {
  if (!known.has(args[i])) { console.error(`Unknown argument: ${args[i]}`); process.exit(2) }
  if (args[i] !== '--super-admin-cluster-admin') i++
}
const env = { ...process.env }
if (value('--protected') !== undefined) env.OK_CONSOLE_PROTECTED_NAMESPACES = value('--protected')
if (value('--console-namespace') !== undefined) env.OK_CONSOLE_NAMESPACE = value('--console-namespace')
process.stdout.write(accessSetupDocuments({ protectedNamespaces: protectedNamespacesFrom(env),
  superAdminClusterAdmin: args.includes('--super-admin-cluster-admin'), ...(value('--audience') !== undefined ? { audience: value('--audience') } : {}) }))
