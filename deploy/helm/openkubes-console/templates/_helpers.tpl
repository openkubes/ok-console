{{/* Names. Every resource is prefixed with the release name. */}}
{{- define "okc.console" -}}{{ .Release.Name }}-console{{- end -}}
{{- define "okc.postgresql" -}}{{ .Release.Name }}-postgresql{{- end -}}
{{- define "okc.generated" -}}{{ .Release.Name }}-generated{{- end -}}
{{- define "okc.tls" -}}{{ .Release.Name }}-tls{{- end -}}
{{- define "okc.consoleDatabase" -}}{{ .Release.Name }}-console-database{{- end -}}

{{- define "okc.labels" -}}
app.kubernetes.io/name: openkubes-console
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/part-of: openkubes
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version }}
{{- end -}}

{{/* Selector labels for one component: include "okc.selector" (list $ "console") */}}
{{- define "okc.selector" -}}
{{- $root := index . 0 -}}
app.kubernetes.io/name: openkubes-console
app.kubernetes.io/instance: {{ $root.Release.Name }}
app.kubernetes.io/component: {{ index . 1 }}
{{- end -}}

{{- define "okc.image" -}}
{{- $image := .Values.image -}}
{{- if and $image.digest $image.tag -}}{{- fail "image: set exactly one of digest or tag" -}}{{- end -}}
{{- if $image.digest -}}
{{- if not (regexMatch "^sha256:[a-f0-9]{64}$" $image.digest) -}}{{- fail "image.digest must be sha256:<64 hex>" -}}{{- end -}}
{{ $image.repository }}@{{ $image.digest }}
{{- else if $image.tag -}}
{{ $image.repository }}:{{ $image.tag }}
{{- else -}}
{{ $image.repository }}:{{ .Chart.AppVersion }}
{{- end -}}
{{- end -}}

{{- define "okc.origin" -}}
{{- /* Default: the Ingress host, or https://localhost:8443 for kubectl port-forward (see NOTES). */ -}}
{{- $origin := .Values.console.origin | default (ternary (printf "https://%s" .Values.ingress.host) "https://localhost:8443" (and .Values.ingress.enabled (ne .Values.ingress.host ""))) -}}
{{- if not (regexMatch "^https://[a-z0-9.-]+(:[0-9]{1,5})?$" $origin) -}}
{{- fail "console.origin must be an exact HTTPS origin such as https://console.example.com" -}}
{{- end -}}
{{ $origin }}
{{- end -}}

{{/* The Console serves HTTPS itself when Local identity is enabled; otherwise HTTP behind TLS-terminating ingress. */}}
{{- define "okc.scheme" -}}{{ ternary "HTTPS" "HTTP" .Values.identity.local.enabled }}{{- end -}}

{{- define "okc.dbHost" -}}
{{- if eq .Values.postgresql.mode "bundled" -}}
{{ include "okc.postgresql" . }}.{{ .Release.Namespace }}.svc
{{- else -}}
{{ required "postgresql.external.host is required in external mode" .Values.postgresql.external.host }}
{{- end -}}
{{- end -}}

{{/* Host of the Outbound receiver URL (registration), empty when registration is off. */}}
{{- define "okc.receiverHost" -}}
{{- if and .Values.registration.enabled .Values.registration.outbound.url -}}
{{ regexReplaceAll "^https://([a-z0-9.-]+).*$" .Values.registration.outbound.url "${1}" }}
{{- end -}}
{{- end -}}

{{- define "okc.dbPort" -}}
{{- if eq .Values.postgresql.mode "bundled" -}}5432{{- else -}}{{ .Values.postgresql.external.port }}{{- end -}}
{{- end -}}

{{- define "okc.validate" -}}
{{- if not (has .Values.postgresql.mode (list "bundled" "external")) -}}
{{- fail "postgresql.mode must be bundled or external" -}}
{{- end -}}
{{- if eq .Values.postgresql.mode "external" -}}
{{- $x := .Values.postgresql.external -}}
{{- if and $x.existingSecret (or $x.adminSecret $x.caSecret) -}}
{{- fail "Use either postgresql.external.existingSecret or postgresql.external.adminSecret with caSecret, not both" -}}
{{- end -}}
{{- if not (or $x.existingSecret (and $x.adminSecret $x.caSecret)) -}}
{{- fail "postgresql.external.existingSecret (or adminSecret and caSecret) is required in external mode" -}}
{{- end -}}
{{- range $key := list "adminUsernameKey" "adminPasswordKey" "caKey" -}}
{{- if not (regexMatch "^[-._a-zA-Z0-9]{1,253}$" (toString (index $x $key))) -}}{{- fail (printf "postgresql.external.%s must be a Secret key name" $key) -}}{{- end -}}
{{- end -}}
{{- end -}}
{{- $replicas := .Values.replicaCount -}}
{{- if not (regexMatch "^[0-9]{1,3}$" (toString $replicas)) -}}
{{- fail "replicaCount must be a whole number (0 or more)" -}}
{{- end -}}
{{- if and .Values.accessProfiles.existingSecret (gt (int $replicas) 1) -}}
{{- fail "Native access (accessProfiles) requires replicaCount: 1 in this release: its issuer renewal and Kubernetes writes are serialized per Console process" -}}
{{- end -}}
{{- with .Values.service.externalTrafficPolicy -}}
{{- if not (has . (list "Cluster" "Local")) -}}{{- fail "service.externalTrafficPolicy must be Cluster or Local" -}}{{- end -}}
{{- if not (has $.Values.service.type (list "LoadBalancer" "NodePort")) -}}{{- fail "service.externalTrafficPolicy requires service.type LoadBalancer or NodePort" -}}{{- end -}}
{{- end -}}
{{- $pdb := .Values.podDisruptionBudget -}}
{{- if $pdb.enabled -}}
{{- $min := $pdb.minAvailable -}}
{{- $max := $pdb.maxUnavailable -}}
{{- if not (or (kindIs "invalid" $min) (kindIs "invalid" $max)) -}}
{{- fail "Set either podDisruptionBudget.minAvailable or podDisruptionBudget.maxUnavailable, not both" -}}
{{- end -}}
{{- range $name, $v := dict "minAvailable" $min "maxUnavailable" $max -}}
{{- if not (kindIs "invalid" $v) -}}
{{- if not (regexMatch "^[1-9][0-9]{0,2}$" (toString $v)) -}}
{{- fail (printf "podDisruptionBudget.%s must be a whole number of at least 1 (percentages are not supported)" $name) -}}
{{- end -}}
{{- if ge (int $v) (int $replicas) -}}
{{- fail (printf "podDisruptionBudget.%s (%d) must be lower than replicaCount (%d) so that a node drain can evict a Console pod; raise replicaCount to at least %d" $name (int $v) (int $replicas) (add (int $v) 1)) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- if .Values.identity.oidc.enabled -}}
{{- range $key := list "providerId" "issuer" "clientId" "existingSecret" -}}
{{- if not (index $.Values.identity.oidc $key) -}}{{- fail (printf "identity.oidc.%s is required when OIDC is enabled" $key) -}}{{- end -}}
{{- end -}}
{{- end -}}
{{- if and .Values.producer.enabled .Values.observer.enabled -}}
{{- fail "Use either the bundled observer (observer.enabled) or an external Producer (producer.enabled), not both. To keep an external Producer, set observer.enabled=false" -}}
{{- end -}}
{{- if and .Values.observer.enabled (ne .Values.observer.tls.existingSecret "ok-console-observer-tls") -}}
{{- fail "observer.tls.existingSecret is generated by this chart: keep ok-console-observer-tls" -}}
{{- end -}}
{{- if and .Values.producer.enabled (not .Values.producer.clientTlsSecret) -}}
{{- fail "producer.clientTlsSecret is required when the Producer is enabled" -}}
{{- end -}}
{{- if .Values.registration.enabled -}}
{{- $r := .Values.registration -}}
{{- if not .Values.identity.local.enabled -}}{{- fail "registration requires identity.local.enabled (the Console serves the receiver over HTTPS)" -}}{{- end -}}
{{- if not (include "okc.observed" .) -}}{{- fail "registration requires the primary Producer (observer.enabled or producer.enabled)" -}}{{- end -}}
{{- if not (regexMatch "^https://[^/@?#]+/[^?#]+$" $r.producerChart.archive) -}}{{- fail "registration.producerChart.archive must be an HTTPS URL" -}}{{- end -}}
{{- if not (regexMatch "^[0-9a-f]{64}$" $r.producerChart.sha256) -}}{{- fail "registration.producerChart.sha256 must be 64 lowercase hex characters" -}}{{- end -}}
{{- if not (regexMatch "^[A-Za-z0-9./:_-]+@sha256:[a-f0-9]{64}$" ($r.producerChart.image | default .Values.observer.image)) -}}{{- fail "registration.producerChart.image must be digest-pinned (repository@sha256:...)" -}}{{- end -}}
{{- if or $r.outbound.url (not ($r.pull | default dict).routes) -}}
{{- if not (regexMatch "^https://[a-z0-9.-]+(:[0-9]{1,5})?/api/cluster-connection/v0alpha1/observations$" $r.outbound.url) -}}{{- fail "registration.outbound.url must be https://<host>[:<port>]/api/cluster-connection/v0alpha1/observations" -}}{{- end -}}
{{- if or (lt ($r.outbound.listenPort | int) 1024) (eq ($r.outbound.listenPort | int) 8787) -}}{{- fail "registration.outbound.listenPort must be 1024-65535 and differ from 8787" -}}{{- end -}}
{{- end -}}
{{- if and .Values.identity.oidc.enabled (not (and $r.terminal.clientId $r.terminal.jwks)) -}}{{- fail "registration.terminal.clientId and registration.terminal.jwks are required with OIDC" -}}{{- end -}}
{{- end -}}
{{- /* Native access serves registered clusters (registration) and/or the Local Cluster (the bundled observer pinned to the
hosting cluster's kube-system UID with producer.clusterUid). */ -}}
{{- if and .Values.accessProfiles.existingSecret (not .Values.registration.enabled) (not (and .Values.observer.enabled .Values.producer.clusterUid)) -}}
{{- fail "accessProfiles requires registration.enabled, or the bundled observer with producer.clusterUid (Local Cluster)" -}}
{{- end -}}
{{- range $role := list .Values.postgresql.runtimeRole .Values.postgresql.identityOwnerRole .Values.postgresql.database -}}
{{- if not (regexMatch "^[a-z_][a-z0-9_]{0,62}$" $role) -}}{{- fail "PostgreSQL role and database names must be lowercase identifiers" -}}{{- end -}}
{{- end -}}
{{- end -}}

{{/* Observation from the bundled observer or an external Producer: "true" or empty. */}}
{{- define "okc.observed" -}}{{ ternary "true" "" (or .Values.producer.enabled .Values.observer.enabled) }}{{- end -}}
{{- define "okc.producerService" -}}{{ ternary .Values.observer.nameOverride .Values.producer.serviceName .Values.observer.enabled }}{{- end -}}
{{- define "okc.producerPort" -}}{{ ternary 8443 .Values.producer.port .Values.observer.enabled }}{{- end -}}
{{- define "okc.producerClientSecret" -}}{{ ternary (printf "%s-observer-client" .Release.Name) .Values.producer.clientTlsSecret .Values.observer.enabled }}{{- end -}}

{{- define "okc.environmentId" -}}
{{- if .Values.console.environmentId -}}
{{ .Values.console.environmentId }}
{{- else if .Values.observer.enabled -}}
{{ .Values.observer.environmentId }}
{{- else if .Values.producer.enabled -}}
{{- fail "console.environmentId is required with the Producer (the Producer's environmentId)" -}}
{{- else -}}
community-preview
{{- end -}}
{{- end -}}

{{- /*
Certificate names of the chart PKI. Their hash is the PKI input: when it changes the whole set is re-issued with a new
CA (secrets.yaml), so the bundled PostgreSQL and the Console roll with it (pod annotation checksum/pki); otherwise
PostgreSQL keeps serving a certificate of the previous CA and the new Console cannot connect.
*/ -}}
{{- define "okc.pkiNames" -}}
{{- $ns := .Release.Namespace -}}
{{- $console := include "okc.console" . -}}
{{- $originHost := regexReplaceAll ":[0-9]+$" (trimPrefix "https://" (include "okc.origin" .)) "" -}}
{{- $consoleDns := list $console (printf "%s.%s" $console $ns) (printf "%s.%s.svc" $console $ns) (printf "%s.%s.svc.cluster.local" $console $ns) -}}
{{- $consoleIps := list -}}
{{- if regexMatch "^[0-9.]+$" $originHost -}}
{{- $consoleIps = append $consoleIps $originHost -}}
{{- else -}}
{{- $consoleDns = append $consoleDns $originHost -}}
{{- end -}}
{{- $receiver := include "okc.receiverHost" . -}}
{{- if and $receiver (not (has $receiver $consoleDns)) (not (has $receiver $consoleIps)) -}}
{{- if regexMatch "^[0-9.]+$" $receiver -}}
{{- $consoleIps = append $consoleIps $receiver -}}
{{- else -}}
{{- $consoleDns = append $consoleDns $receiver -}}
{{- end -}}
{{- end -}}
{{- $pg := include "okc.postgresql" . -}}
{{- $pgDns := list $pg (printf "%s.%s" $pg $ns) (printf "%s.%s.svc" $pg $ns) (printf "%s.%s.svc.cluster.local" $pg $ns) -}}
{{- dict "console" $consoleDns "consoleIps" $consoleIps "postgresql" (ternary $pgDns (list) (eq .Values.postgresql.mode "bundled")) | toJson -}}
{{- end -}}

{{- define "okc.pkiInputs" -}}{{- include "okc.pkiNames" . | sha256sum -}}{{- end -}}
