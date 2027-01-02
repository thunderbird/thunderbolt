{{/*
Environment for the PowerSync service and its compaction CronJob, which run the
same image against the same config and storage.

Usage:
  {{- include "thunderbolt.powersyncEnv" . | nindent 12 }}
*/}}
{{- define "thunderbolt.powersyncEnv" -}}
- name: POWERSYNC_CONFIG_PATH
  value: /config/config.yaml
- name: PS_JWT_SECRET_B64
  valueFrom:
    secretKeyRef:
      name: thunderbolt-secrets
      key: powersync-jwt-secret-b64
- name: POWERSYNC_DB_PASSWORD
  valueFrom:
    secretKeyRef:
      name: thunderbolt-secrets
      key: powersync-db-password
# The passwords must precede the URIs that interpolate them with `$(VAR)`.
# Bare `POSTGRES_PASSWORD` would be auto-consumed by libpq tools
# (psql, pg_dump) running in these pods, so we namespace it.
- name: THUNDERBOLT_POSTGRES_PASSWORD
  valueFrom:
    secretKeyRef:
      name: thunderbolt-secrets
      key: postgres-password
- name: PS_PG_URI
  value: "postgresql://powersync_role:$(POWERSYNC_DB_PASSWORD)@postgres:5432/{{ .Values.postgres.credentials.database }}"
- name: PS_STORAGE_URI
  value: "postgresql://{{ .Values.postgres.credentials.user }}:$(THUNDERBOLT_POSTGRES_PASSWORD)@postgres:5432/powersync_storage"
{{- end }}
