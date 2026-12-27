# Argo CD

Argo CD for an OpenKubes management cluster: the first App Catalog dogfood. The server is reachable inside the cluster
only. The chart generates the initial admin credential in the cluster; no secret is stored here.

Scope: Cluster (CRDs, ClusterRoles). Installing it needs a Super Admin whose access the cluster owner has bound.
After installation, Argo CD can take over reconciliation of this catalog's apps (App Catalog M4).
