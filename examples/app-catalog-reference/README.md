# OpenKubes reference app catalog

A Git repository the OpenKubes Console App Catalog can register as a source. Git is the single source of truth for
the application definitions, chart pins and configuration; the Console discovers, shows and (from M2) installs them.
It is not a Helm values editor: change configuration here, through review.

Layout: one directory per app under `apps/`, each with an `openkubes-app.yaml`
(contract `catalog.openkubes.io/v0alpha1`, see the Console's `contracts/catalog/v0alpha1/README.md`), its values files
and an optional `README.md`. External charts are pinned by exact version and sha256 digest.

No secrets in this repository: charts generate them in the cluster or reference existing Secrets.

This directory is the staged content of the future public reference repository (decision 5); it is also the test
fixture of the Console's Git Connector.
