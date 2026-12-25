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
{{- if .Values.registration.enabled -}}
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
{{- if and (eq .Values.postgresql.mode "external") (not .Values.postgresql.external.existingSecret) -}}
{{- fail "postgresql.external.existingSecret is required in external mode" -}}
{{- end -}}
{{- if .Values.identity.oidc.enabled -}}
{{- range $key := list "providerId" "issuer" "clientId" "existingSecret" -}}
{{- if not (index $.Values.identity.oidc $key) -}}{{- fail (printf "identity.oidc.%s is required when OIDC is enabled" $key) -}}{{- end -}}
{{- end -}}
{{- end -}}
{{- if and .Values.producer.enabled (not .Values.producer.clientTlsSecret) -}}
{{- fail "producer.clientTlsSecret is required when the Producer is enabled" -}}
{{- end -}}
{{- if .Values.registration.enabled -}}
{{- $r := .Values.registration -}}
{{- if not .Values.identity.local.enabled -}}{{- fail "registration requires identity.local.enabled (the Console serves the receiver over HTTPS)" -}}{{- end -}}
{{- if not .Values.producer.enabled -}}{{- fail "registration requires the primary Producer (producer.enabled)" -}}{{- end -}}
{{- if not (regexMatch "^https://[^/@?#]+/[^?#]+$" $r.producerChart.archive) -}}{{- fail "registration.producerChart.archive must be an HTTPS URL" -}}{{- end -}}
{{- if not (regexMatch "^[0-9a-f]{64}$" $r.producerChart.sha256) -}}{{- fail "registration.producerChart.sha256 must be 64 lowercase hex characters" -}}{{- end -}}
{{- if not (regexMatch "^[A-Za-z0-9./:_-]+@sha256:[a-f0-9]{64}$" $r.producerChart.image) -}}{{- fail "registration.producerChart.image must be digest-pinned (repository@sha256:...)" -}}{{- end -}}
{{- if not (regexMatch "^https://[a-z0-9.-]+(:[0-9]{1,5})?/api/cluster-connection/v0alpha1/observations$" $r.outbound.url) -}}{{- fail "registration.outbound.url must be https://<host>[:<port>]/api/cluster-connection/v0alpha1/observations" -}}{{- end -}}
{{- if or (lt ($r.outbound.listenPort | int) 1024) (eq ($r.outbound.listenPort | int) 8787) -}}{{- fail "registration.outbound.listenPort must be 1024-65535 and differ from 8787" -}}{{- end -}}
{{- if and .Values.identity.oidc.enabled (not (and $r.terminal.clientId $r.terminal.jwks)) -}}{{- fail "registration.terminal.clientId and registration.terminal.jwks are required with OIDC" -}}{{- end -}}
{{- end -}}
{{- if and .Values.accessProfiles.existingSecret (not .Values.registration.enabled) -}}
{{- fail "accessProfiles requires registration.enabled" -}}
{{- end -}}
{{- range $role := list .Values.postgresql.runtimeRole .Values.postgresql.identityOwnerRole .Values.postgresql.database -}}
{{- if not (regexMatch "^[a-z_][a-z0-9_]{0,62}$" $role) -}}{{- fail "PostgreSQL role and database names must be lowercase identifiers" -}}{{- end -}}
{{- end -}}
{{- end -}}

{{- define "okc.environmentId" -}}
{{- if .Values.console.environmentId -}}
{{ .Values.console.environmentId }}
{{- else if .Values.producer.enabled -}}
{{- fail "console.environmentId is required with the Producer (the Producer's environmentId)" -}}
{{- else -}}
community-preview
{{- end -}}
{{- end -}}
