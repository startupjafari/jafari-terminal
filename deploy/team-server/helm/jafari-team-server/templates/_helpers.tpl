{{/* Chart name, optionally overridden. */}}
{{- define "jafari-team-server.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{/* Fully qualified name of the release's objects. */}}
{{- define "jafari-team-server.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "jafari-team-server.selectorLabels" -}}
app.kubernetes.io/name: {{ include "jafari-team-server.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "jafari-team-server.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{ include "jafari-team-server.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{- define "jafari-team-server.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "jafari-team-server.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{/* Name of the Secret with the database URL and the server secret. */}}
{{- define "jafari-team-server.secretName" -}}
{{- default (include "jafari-team-server.fullname" .) .Values.secrets.existingSecret -}}
{{- end -}}

{{/* Image reference: digest wins over tag; tag defaults to appVersion. */}}
{{- define "jafari-team-server.image" -}}
{{- if .Values.image.digest -}}
{{- printf "%s@%s" .Values.image.repository .Values.image.digest -}}
{{- else -}}
{{- printf "%s:%s" .Values.image.repository (default .Chart.AppVersion .Values.image.tag) -}}
{{- end -}}
{{- end -}}

{{/* Environment shared by the server and the migration Job. */}}
{{- define "jafari-team-server.secretEnv" -}}
- name: JAFARI_TEAM_DATABASE_URL
  valueFrom:
    secretKeyRef:
      name: {{ include "jafari-team-server.secretName" . }}
      key: {{ .Values.secrets.keys.databaseUrl }}
- name: JAFARI_TEAM_SECRET
  valueFrom:
    secretKeyRef:
      name: {{ include "jafari-team-server.secretName" . }}
      key: {{ .Values.secrets.keys.serverSecret }}
{{- end -}}
