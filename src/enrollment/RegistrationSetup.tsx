// Register Existing Cluster on an installation without the enrollment service (registration.enabled=false). Shown only
// to sessions the server authorizes to register (GET /api/console/v0/enrollment answers { configured: false }). Static:
// it starts nothing and shows no sample cluster. Enabling is a declarative Helm (or GitOps) change.
const VALUES = `registration:
  enabled: true
  outbound:
    url: https://<host>:<port>/api/cluster-connection/v0alpha1/observations
    service:
      type: NodePort        # or LoadBalancer; ClusterIP behind your own TLS passthrough route
      nodePort: <port>      # NodePort only`

export function RegistrationSetup() {
  return <section className="registration-observation registration-setup" aria-labelledby="register-existing-cluster-setup">
    <header className="page-title">
      <div><span className="eyebrow">Fleet</span><h1 id="register-existing-cluster-setup">Register Existing Cluster</h1>
        <p>Connect any conformant Kubernetes cluster for read-only observation. Its owner keeps lifecycle control.</p></div>
    </header>
    <ol className="stepper registration-stepper" aria-label="Registration steps">
      {['Connect', 'Install', 'Verify'].map((name, index) => <li key={name}><span>{index + 1}</span><strong>{name}</strong></li>)}
    </ol>
    <section className="panel" aria-labelledby="registration-setup-status">
      <div className="panel-title"><h2 id="registration-setup-status">Cluster registration</h2><span className="ownership-badge">Not configured</span></div>
      <p>This installation does not run the enrollment service yet, so no cluster can be connected. Once it does, this page
        guides you through Connect (a one-time enrollment), Install (the OpenKubes Producer, installed from your terminal
        with your own access to the target cluster) and Verify (its first observation).</p>
    </section>
    <section className="panel" aria-labelledby="registration-setup-steps">
      <h2 id="registration-setup-steps">Set up registration (Super Admin)</h2>
      <p>Registered clusters push observations over mutual TLS to a separate receiver port of the Console. Expose that port,
        name the address the clusters use to reach it, and upgrade the Console release with these values:</p>
      <pre className="registration-setup-values"><code>{VALUES}</code></pre>
      <ul>
        <li>The receiver <code>&lt;host&gt;</code> must be reachable from every cluster you register. It is added to the Console certificate. Without shared DNS, also set <code>registration.outbound.receiverAddress</code> to its IPv4 address.</li>
        <li>Registration needs Local identity (<code>identity.local.enabled</code>, the default). With OIDC sign-in as well, also set <code>registration.terminal.clientId</code> and <code>registration.terminal.jwks</code>.</li>
        <li>The release pins the Producer chart and image; nothing else is required. Apply the values with <code>helm upgrade</code> or your GitOps tool.</li>
        <li>The chart README, section “Register Existing Cluster”, describes every value.</li>
      </ul>
    </section>
  </section>
}
