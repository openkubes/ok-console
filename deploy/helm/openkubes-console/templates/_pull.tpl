{{/* Translate the public route declarations into the Console v0.1.1 enrollment contract.
Only the chart chooses file paths. Secret data is never read by Helm. */}}
{{- define "okc.pull" -}}
{{- $cfg := .config | default (dict "routes" (list) "lifecycleBindings" (list)) -}}
{{- if omit $cfg "routes" "lifecycleBindings" }}{{ fail "unknown registration.pull field" }}{{ end -}}
{{- $label := "^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$" -}}
{{- $uid := "^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$" -}}
{{- $ids := dict -}}
{{- $names := dict -}}
{{- $endpoints := dict -}}
{{- $uids := dict -}}
{{- $routes := list -}}
{{- if or (not (kindIs "slice" $cfg.routes)) (gt (len $cfg.routes) 16) (not (kindIs "slice" $cfg.lifecycleBindings)) (gt (len $cfg.lifecycleBindings) 16) -}}
  {{- fail "registration.pull expects at most 16 routes and 16 lifecycleBindings" -}}
{{- end -}}
{{- range $index, $r := $cfg.routes -}}
  {{- range $field := list "id" "clusterName" "namespace" -}}
    {{- if not (regexMatch $label (get $r $field)) }}{{ fail (printf "invalid Pull route %s" $field) }}{{ end -}}
  {{- end -}}
  {{- if or (eq $r.clusterName "unobserved-management") (not (regexMatch $uid (default "" $r.expectedClusterUid))) -}}
    {{- fail "Pull requires a cluster name and a pinned expectedClusterUid" -}}
  {{- end -}}
  {{- $endpoint := default "" $r.endpoint -}}
  {{- if not (regexMatch "^https://[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[1-9][0-9]{0,4})?/api/console-observed-state/v0alpha2$" $endpoint) -}}
    {{- fail "Pull endpoint must be an exact HTTPS v0alpha2 URL" -}}
  {{- end -}}
  {{- $port := trimPrefix ":" (regexFind ":[0-9]+" $endpoint) -}}
  {{- if gt (int $port) 65535 }}{{ fail "invalid Pull endpoint port" }}{{ end -}}
  {{- $canonical := replace ":443/" "/" $endpoint -}}
  {{- if or (hasKey $ids $r.id) (hasKey $names $r.clusterName) (hasKey $endpoints $canonical) (hasKey $uids $r.expectedClusterUid) -}}
    {{- fail "duplicate Pull route id, cluster name, endpoint or UID" -}}
  {{- end -}}
  {{- $_ := set $ids $r.id $r -}}
  {{- $_ := set $names $r.clusterName true -}}
  {{- $_ := set $endpoints $canonical true -}}
  {{- $_ := set $uids $r.expectedClusterUid true -}}
  {{- if or (not (regexMatch "^spiffe://[A-Za-z0-9._/-]{1,240}$" (default "" $r.clientIdentity))) (not (regexMatch "^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$" (default "" $r.existingSecret))) -}}
    {{- fail "Pull requires clientIdentity and existingSecret" -}}
  {{- end -}}
  {{- if and (hasKey $r "stableEvidenceId") (not (regexMatch $label $r.stableEvidenceId)) }}{{ fail "invalid stableEvidenceId" }}{{ end -}}
  {{- if or (not (kindIs "slice" $r.ingressPeers)) (gt (len $r.ingressPeers) 8) }}{{ fail "Pull requires ingressPeers (at most eight)" }}{{ end -}}
  {{- range $peer := $r.ingressPeers -}}
    {{- if or (not $peer) (omit $peer "ipBlock" "namespaceSelector" "podSelector") }}{{ fail "invalid Pull ingress peer" }}{{ end -}}
    {{- range $key, $value := $peer -}}
      {{- if or (not (kindIs "map" $value)) (empty $value) }}{{ fail "empty Pull ingress selector" }}{{ end -}}
      {{- if and (eq $key "ipBlock") (or (ne (len $peer) 1) (not $value.cidr) (hasSuffix "/0" $value.cidr)) }}{{ fail "expected a scoped Pull ingress CIDR" }}{{ end -}}
    {{- end -}}
  {{- end -}}
  {{- if hasKey $r "workloadInventory" -}}
    {{- if or (not (kindIs "map" $r.workloadInventory)) (gt (len $r.workloadInventory) 3) }}{{ fail "invalid Pull workloadInventory" }}{{ end -}}
    {{- range $ns, $names := $r.workloadInventory -}}
      {{- if not (regexMatch $label $ns) }}{{ fail "invalid inventory namespace" }}{{ end -}}
      {{- include "okc.pullNames" (list $names 8 $label) -}}
    {{- end -}}
  {{- end -}}
  {{- if hasKey $r "vmInventory" -}}
    {{- if omit $r.vmInventory "namespaces" }}{{ fail "invalid Pull vmInventory" }}{{ end -}}
    {{- include "okc.pullNames" (list $r.vmInventory.namespaces 16 $label) -}}
  {{- end -}}
  {{- if and (hasKey $r "hosting") (not (kindIs "map" $r.hosting)) }}{{ fail "invalid Pull hosting" }}{{ end -}}
  {{- $route := pick $r "id" "clusterName" "namespace" "expectedClusterUid" "endpoint" "clientIdentity" "ingressPeers" "stableEvidenceId" "hosting" "workloadInventory" "vmInventory" -}}
  {{- if ne (len $r) (add1 (len $route) | int) }}{{ fail "unknown Pull route field" }}{{ end -}}
  {{- $dir := printf "/run/secrets/ok-console/pull/%d" $index -}}
  {{- $_ := set $route "clientCaFile" (printf "%s/ca.crt" $dir) -}}
  {{- $_ := set $route "clientCertificateFile" (printf "%s/tls.crt" $dir) -}}
  {{- $_ := set $route "clientKeyFile" (printf "%s/tls.key" $dir) -}}
  {{- $routes = append $routes $route -}}
{{- end -}}
{{- if $routes }}{{ $_ := set .enrollment "routes" $routes }}{{ end -}}
{{- $targets := dict -}}
{{- $resources := dict -}}
{{- range $b := $cfg.lifecycleBindings -}}
  {{- $source := get $ids $b.sourceRouteId -}}
  {{- $target := get $ids $b.targetRouteId -}}
  {{- if or (not $source) (not $target) (eq $b.sourceRouteId $b.targetRouteId) (not $target.stableEvidenceId) -}}
    {{- fail "lifecycle binding requires distinct Pull routes and a target stableEvidenceId" -}}
  {{- end -}}
  {{- $resource := printf "%s/%s/%s" $b.sourceRouteId $b.namespace $b.name -}}
  {{- if or (ne (len $b) 5) (not (regexMatch $label $b.namespace)) (not (regexMatch $label $b.name)) (not (regexMatch $uid $b.uid)) (hasKey $targets $b.targetRouteId) (hasKey $resources $resource) -}}
    {{- fail "invalid or duplicate lifecycle binding" -}}
  {{- end -}}
  {{- $_ := set $targets $b.targetRouteId true -}}
  {{- $_ := set $resources $resource true -}}
{{- end -}}
{{- if $targets }}{{ $_ := set .enrollment "lifecycleBindings" $cfg.lifecycleBindings }}{{ end -}}
{{- end -}}

{{- define "okc.pullNames" -}}
{{- $names := index . 0 -}}
{{- if or (not (kindIs "slice" $names)) (empty $names) (gt (len $names) (index . 1)) (ne (len $names) (len (uniq $names))) }}{{ fail "invalid Pull inventory scope" }}{{ end -}}
{{- range $name := $names -}}
  {{- if not (regexMatch (index $ 2) $name) }}{{ fail "invalid Pull inventory name" }}{{ end -}}
{{- end -}}
{{- end -}}
