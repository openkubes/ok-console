# App contract `catalog.openkubes.io/v0alpha1`

An App Catalog source is a Git repository. Each app is one directory `apps/<name>/` with the file
`openkubes-app.yaml`. The Console reads a source at one exact commit, validates every app on its own and shows
invalid apps with their problems instead of hiding them. The Console never changes the repository: to change an
app, change Git.

Design: [docs/architecture/app-catalog-git-connector.md](../../../docs/architecture/app-catalog-git-connector.md).
Example: [examples/app-catalog-reference](../../../examples/app-catalog-reference).

## Fields

```yaml
apiVersion: catalog.openkubes.io/v0alpha1
kind: App
metadata:
  name: argo-cd                 # must equal the directory name; DNS label
  title: Argo CD                # optional, ≤ 80 characters
  description: GitOps continuous delivery for Kubernetes.   # optional, ≤ 300 characters
  categories: [gitops, delivery]                            # optional, ≤ 8 short lowercase names
spec:
  chart:                        # exactly one of external or local
    external:
      repository: https://argoproj.github.io/argo-helm      # https:// or oci://
      name: argo-cd
      version: 10.20.14         # exact version, no ranges
      digest: sha256:<64 hex>   # required: external charts are pinned by digest
    # local:
    #   path: chart             # a directory in the app with Chart.yaml
  values: [values.yaml]         # ≤ 10 files in the app directory, applied in order
  environments:                 # optional, ≤ 10; each adds files on top of values
    dev: [values-dev.yaml]
  install:
    releaseName: argo-cd        # DNS label, ≤ 53 characters
    namespace: argocd           # a namespace, or "selectable" (Namespaced apps only)
    scope: Cluster              # Namespaced or Cluster
  requires:
    kubernetes: ">=1.30"        # optional, informational in M1
```

Unknown keys are refused. Every referenced file must exist at the same commit and lie inside the app directory.

## YAML subset

`openkubes-app.yaml` is read by a small strict parser, not by a general YAML library:

- block mappings, block lists of scalars, flow lists `[a, b]` and flow maps `{k: v}` of scalars;
- plain, `"double"` and `'single'` quoted scalars, and `#` comments;
- only `true`, `false` and `null` are typed; every other value is text (`1.30`, `no` and `on` stay text);
- refused: anchors, aliases, tags, block scalars (`|`, `>`), multiple documents, duplicate keys, tabs, complex
  keys, nested flow collections, nesting deeper than 8 levels, files over 64 KiB.

Values files (`values.yaml`, environment files) are shown as text with their SHA-256 digest; M1 does not parse them.

## Limits

A source shows at most 200 apps. A file shown in the Console is at most 256 KiB; binary files are refused.
A fetched commit is bounded to 20,000 files and 128 MiB of objects.
