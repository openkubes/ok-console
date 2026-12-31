# OpenKubes Console

**See it. Learn it. Deploy it.**

Explore your Kubernetes fleet, inspect workloads and review operational evidence in one web interface.
Connect existing clusters for observation while retaining control of their lifecycle.
With App Catalog enabled, deploy supported applications from Git using your Kubernetes identity.

[Product page](https://openkubes.org/console/) · [Operator Trainer](https://trainer.openkubes.org/) · [Releases](https://github.com/openkubes/ok-console/releases)

## See it

[![OpenKubes Console v1.2.5 showing fleet readiness, virtual machines, Kubernetes resources, observability and audit evidence](docs/images/openkubes-console-v1.2.5.gif)](https://openkubes.org/console/)

[Watch the 30-second walkthrough with playback controls](https://openkubes.org/console/)

| Explore | What you can do |
| --- | --- |
| Platform Overview and Clusters | Check fleet readiness and inspect observations for each cluster you can access. |
| Virtual Machines | Browse read-only inventory when collection and visibility are enabled. VM visibility defaults to off. |
| Resource Explorer and Resource Map | Browse resources and trace declared relationships between Services, workloads, Pods and storage. |
| Observability and Security Posture | Inspect events, workload health and observed security indicators. |
| Evidence & Audit | Review observations, recorded outcomes and access decisions. |
| Users and Console access | Give single sign-on users read access to chosen clusters and namespaces, managed and audited in the Console. |
| Native Access on every cluster | Set up Local, Pull and Outbound clusters from the Console with the owner's attended script, and give Local and single sign-on users kubeconfigs for named clusters. |
| App Catalog | Preview, install, upgrade and uninstall supported Git-defined applications. |

**App Catalog M2 is an opt-in Preview.** Deployments require [Native Access](docs/install/access-setup.md)
and Kubernetes permissions on the target. Console administration alone grants no deployment rights.
See the [reference catalog](examples/app-catalog-reference/) and [v1.4.1 limits](https://github.com/openkubes/ok-console/releases/tag/console-v1.4.1).

## Learn it

Open the **[OpenKubes Operator Trainer](https://trainer.openkubes.org/)** and choose **Lesson 10.1 — Try the OpenKubes Console locally**.
Follow the English or German guide for installation, first sign-in and Helm deployment.

## Deploy it

Choose one installation path. Neither requires a BYOH installation.

### One-Line Installer

On macOS or Linux, start Docker and make sure kind, Helm and kubectl are available.
[Review the installer](https://get.openkubes.ai/ok-console) before running it.

```sh
curl -fsSL https://get.openkubes.ai/ok-console | sh
```

The installer creates or reuses the local kind cluster `ok-console` with its own kubeconfig.
Running it again can upgrade that installation. It currently installs Console 1.2.7. For 1.4.1, use Helm below.

### Install with Helm

For a fresh installation on an existing Kubernetes cluster, check your current kubectl context first.
Bundled PostgreSQL requires a default StorageClass.

```sh
helm install ok-console oci://ghcr.io/openkubes/charts/ok-console \
  --version 1.4.1 \
  --namespace openkubes --create-namespace \
  --wait --timeout 10m
```

[Helm configuration](deploy/helm/openkubes-console/README.md) · [Local cluster access](docs/install/local-cluster-native-access.md) · [Upgrade notes](https://github.com/openkubes/ok-console/releases/tag/console-v1.4.1) · [Native Access onboarding](docs/install/native-access-onboarding.md)

## Engineering

- [Local development](docs/development/local-dev.md) · [Runtime and verification](docs/development/runtime-and-verification.md) · [Development workflow](docs/development/workflow.md)
- [Architecture](docs/architecture/README.md) · [Security](docs/security/) · [Contracts](contracts/) · [Evidence](docs/evidence/)

**Open Source. Contracts First. Human Controlled.**
