# Thunderbolt Helm Chart

Helm chart for deploying Thunderbolt to any Kubernetes cluster. The chart is
self-contained: Postgres, PowerSync, Keycloak, backend, frontend, and ingress
all come up from a single `helm install`.

For production / on-prem detail beyond the local quick-start, see the
[main deployment guide](../README.md#2-kubernetes-with-helm-local-or-on-prem).

## Quick Start (Local)

This walkthrough takes you from "no cluster" to a working Thunderbolt at
`http://localhost:8080` using [`kind`](https://kind.sigs.k8s.io/) (Kubernetes-in-Docker).
Total time: ~5 minutes.

### 1. Get a local cluster

`kubectl` is the CLI to talk to a cluster — it doesn't create one. Pick a tool
to spin up a cluster locally. We recommend `kind`:

```bash
brew install kind helm   # or your platform's equivalent
```

Other options that work with this chart: Docker Desktop's built-in Kubernetes,
`minikube`, `k3d`. The rest of this guide assumes `kind`.

Create a cluster:

```bash
kind create cluster --name thunderbolt
```

### 2. Install Traefik

Run this from the repository root:

```bash
helm upgrade --install traefik traefik \
  --repo https://traefik.github.io/charts --version 42.4.1 \
  --namespace traefik --create-namespace --skip-crds \
  -f deploy/config/traefik-values.yaml
```

### 3. Generate the required secrets

`backend.betterAuthSecretBase64` and `backend.secretsEncryptionKeyBase64` are the only required
values with no default — the chart fails to template without them. Generate them:

```bash
BETTER_AUTH_SECRET=$(openssl rand -base64 32 | tr -d '\n' | base64)
SECRETS_ENCRYPTION_KEY=$(openssl rand -base64 32 | tr -d '\n' | base64)
```

Keep `SECRETS_ENCRYPTION_KEY` with your database backups: without it, stored secrets cannot be read.

### 4. Install Thunderbolt

```bash
helm install thunderbolt deploy/k8s \
  -n thunderbolt --create-namespace \
  --set ingress.className=traefik-nginx \
  --set appUrl=http://localhost:8080 \
  --set backend.betterAuthSecretBase64="$BETTER_AUTH_SECRET" \
  --set backend.secretsEncryptionKeyBase64="$SECRETS_ENCRYPTION_KEY"
```

The chart's default image repos point at the public images at
`ghcr.io/thunderbird/thunderbolt/*` — no pull secret needed.

### 5. Watch pods come up

```bash
kubectl get pods -n thunderbolt -w
```

First boot takes 1–2 minutes. Expected sequence:

1. `postgres-0` ready first (StatefulSet + PVC)
2. `keycloak`, `frontend`, `marketing` all ready next
3. `backend` and `powersync` may **show one or two restarts** — they race
   postgres on the first deploy. They self-heal once postgres accepts
   connections. End state: every pod `1/1 Running`.

### 6. Sign in

```bash
kubectl port-forward -n traefik svc/traefik 8080:80
```

Open `http://localhost:8080` in a private window. Click sign-in. You'll be redirected
to Keycloak. Demo credentials: `demo@thunderbolt.io` / `demo`. That account comes
from `keycloak.demoUserEnabled`, which production deploys should turn off — see
[Values](#values).

After onboarding, drop in an AI provider key in app settings to start chatting.

> **Heads-up:** browser-direct calls to `api.anthropic.com` from a BYO key flow
> are subject to Anthropic's CORS policy. Production deploys should set
> `backend.aiSecrets.anthropicApiKeyBase64` (or another provider's key) so the
> backend handles inference instead of the browser. See [Values](#values).

## Cleanup

```bash
helm uninstall thunderbolt -n thunderbolt
kubectl delete namespace thunderbolt
kind delete cluster --name thunderbolt
```

## Values

See [values.yaml](values.yaml) for all configurable options. Key values:

| Value                                      | Default                                                 | Description                                                                                                                                                                                                                                          |
| ------------------------------------------ | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `backend.betterAuthSecretBase64`           | `""` (REQUIRED)                                         | Base64-encoded auth signing secret                                                                                                                                                                                                                   |
| `backend.secretsEncryptionKeyBase64`       | `""` (REQUIRED)                                         | Base64 of the `SECRETS_ENCRYPTION_KEY` (itself base64 of 32 random bytes)                                                                                                                                                                            |
| `backend.secretsDecryptionKeysBase64`      | `""`                                                    | Optional base64 of comma-separated retired keys, read only, for rotation                                                                                                                                                                             |
| `appUrl`                                   | `http://localhost`                                      | Base URL for CORS, auth callbacks, redirects                                                                                                                                                                                                         |
| `frontend.image.repository`                | `ghcr.io/thunderbird/thunderbolt/thunderbolt-frontend`  | Frontend image                                                                                                                                                                                                                                       |
| `backend.image.repository`                 | `ghcr.io/thunderbird/thunderbolt/thunderbolt-backend`   | Backend image                                                                                                                                                                                                                                        |
| `backend.env.minAppVersion`                | `""`                                                    | Minimum compatible app semver                                                                                                                                                                                                                        |
| `backend.env.cliDeviceRegistrationEnabled` | `"false"`                                               | Server-owned CLI device registration gate                                                                                                                                                                                                            |
| `backend.env.branding`                     | `""`                                                    | Operator branding JSON (docs/self-hosting/configuration.md#branding). Pass with `--set-file backend.env.branding=branding.json`; `--set` mangles commas and braces                                                                                   |
| `marketing.image.repository`               | `ghcr.io/thunderbird/thunderbolt/thunderbolt-marketing` | Marketing site image                                                                                                                                                                                                                                 |
| `imagePullSecrets`                         | `[]`                                                    | Registry pull secrets (leave empty for the public images)                                                                                                                                                                                            |
| `nodeSelector`                             | `{}`                                                    | Node selector applied to every pod, to pin workloads to a node pool (e.g. `kubernetes.io/arch: amd64`)                                                                                                                                               |
| `ingress.enabled`                          | `true`                                                  | Create Ingress resource                                                                                                                                                                                                                              |
| `ingress.host`                             | `""`                                                    | Set to your hostname for production                                                                                                                                                                                                                  |
| `postgres.storage`                         | `5Gi`                                                   | Postgres PVC size                                                                                                                                                                                                                                    |
| `postgres.storageClassName`                | `""` (uses cluster default)                             | StorageClass for the Postgres PVC. Set explicitly on clusters with a node-local default or node churn; `"-"` binds a PV you provisioned yourself. New installs only, see below                                                                       |
| `postgres.sslmode`                         | `disable`                                               | TLS mode, wired into both the backend's `DATABASE_URL` and PowerSync's replication/storage config. `disable` matches the in-cluster StatefulSet, which ships without TLS; use `require` (or stricter) against a TLS-terminating Postgres such as RDS |
| `powersync.jwt.secretBase64`               | built-in dev secret                                     | PowerSync JWT signing secret, **base64url**-encoded                                                                                                                                                                                                  |
| `keycloak.demoUserEnabled`                 | `true`                                                  | Include the `demo@thunderbolt.io` user in the imported realm                                                                                                                                                                                         |
| `backend.aiSecrets.anthropicApiKeyBase64`  | `""`                                                    | Server-side Anthropic key (avoids browser CORS)                                                                                                                                                                                                      |
| `keycloak.enabled`                         | `true`                                                  | Deploy the bundled Keycloak. Set `false` when using an external `oidc.issuer`                                                                                                                                                                        |
| `oidc.issuer`                              | `""`                                                    | External IdP issuer URL (leave empty to use the bundled Keycloak)                                                                                                                                                                                    |
| `oidc.discoveryUrl`                        | `""`                                                    | Override the discovery document URL when it differs from `<issuer>/.well-known/openid-configuration`                                                                                                                                                 |
| `oidc.clientId`                            | `""`                                                    | External IdP client ID                                                                                                                                                                                                                               |
| `oidc.clientSecretBase64`                  | `""`                                                    | Base64-encoded external IdP client secret                                                                                                                                                                                                            |
| `admin.enabled`                            | `true`                                                  | Deploy the admin server: the backend image in admin mode, behind the ClusterIP Service `thunderbolt-admin` on port 8001, with no route on the main Ingress                                                                                           |
| `admin.publicUrl`                          | `""`                                                    | The admin server URL in admins' browsers, ending in `/v1`. Sets the backend's `ADMIN_API_URL`; empty leaves the admin screens unconfigured                                                                                                           |
| `admin.ingress.enabled`                    | `false`                                                 | An Ingress for the admin server alone, on `admin.ingress.host` (required). Restrict who reaches it; behind it the admin server trusts `admin.trustedProxy`                                                                                           |
| `podAnnotations`                           | `{}`                                                    | Annotations applied to every pod in the chart                                                                                                                                                                                                        |
| `<component>.podAnnotations`               | `{}`                                                    | Per-component annotations, merged over `podAnnotations` (per-component keys win)                                                                                                                                                                     |
| `<component>.resources`                    | `{}`                                                    | Requests/limits for that component's container                                                                                                                                                                                                       |

`<component>` is one of `frontend`, `marketing`, `backend`, `admin`, `postgres`,
`powersync`, `keycloak`. The admin server runs the backend's image, so it has
no `image` values of its own.

The PowerSync secret must be **base64url** (RFC 7518), not standard base64: the
same string is used as the HS256 signing secret and as the JWK `k` field
PowerSync verifies tokens against, and the JWK parser rejects the `+/=`
characters `openssl rand -base64` can emit. The decoded value must be at least
32 characters — the backend refuses to start otherwise
([`backend/src/config/settings.ts:176`](../../backend/src/config/settings.ts)).
Generate one with `openssl rand 32 | basenc --base64url --wrap=0`, or
`openssl rand -base64 32 | tr '+/' '-_' | tr -d '='`.

Set `keycloak.demoUserEnabled=false` for production. The flag is rendered into
the realm JSON held in the `keycloak-realm` ConfigMap
([`templates/configmaps.yaml`](templates/configmaps.yaml)), which Keycloak reads
at startup — [`templates/keycloak.yaml`](templates/keycloak.yaml) runs
`start-dev --import-realm`. Changing it therefore only takes effect once the
Keycloak pod is replaced, and `helm upgrade` rewrites the ConfigMap without
touching the Deployment's pod template, so it does not roll Keycloak on its own:

```bash
kubectl rollout restart deployment/keycloak -n thunderbolt
```

The chart gives Keycloak no persistent volume — the Postgres StatefulSet owns
the only PVC — so the dev-mode Keycloak database lives in the pod's filesystem.
The restart re-imports the realm from scratch, which drops the demo user, but
also discards anything else configured in Keycloak since the pod started.

The bundled realm has self-registration turned off. A realm created by an
earlier release keeps registration on until you turn it off; see
[Existing bundled realms](../../docs/self-hosting/authentication.md#existing-bundled-realms).

See the [CLI device rollout guide](../../docs/self-hosting/configuration.md#command-line-client-rollout) before enabling registration.

### Changing Postgres storage after install

`postgres.storage` and `postgres.storageClassName` both render into the
StatefulSet's `volumeClaimTemplates`, which Kubernetes will not let you change
on an existing object, so `helm upgrade` fails outright. The two need very
different remedies, and only one of them touches your data.

**Resizing the volume (`postgres.storage`) is not destructive.** Delete the
StatefulSet while leaving its pod and claim in place, then upgrade: the claim
keeps its identity and the data stays where it is.

```bash
kubectl delete statefulset postgres -n thunderbolt --cascade=orphan
helm upgrade thunderbolt deploy/k8s -n thunderbolt --reuse-values --set postgres.storage=10Gi
```

That updates the template. On a StorageClass with `allowVolumeExpansion: true`,
which is the default on the major clouds, grow the existing disk too:

```bash
kubectl patch pvc pg-data-postgres-0 -n thunderbolt \
  -p '{"spec":{"resources":{"requests":{"storage":"10Gi"}}}}'
```

**Changing the StorageClass is destructive**, because the new class provisions a
new volume and nothing copies the old one across. Budget downtime, and treat the
dump as your only copy.

```bash
# 1. Stop anything that writes, then dump, then verify the dump is readable.
kubectl scale -n thunderbolt deploy/backend deploy/powersync --replicas=0
kubectl exec -n thunderbolt postgres-0 -- \
  pg_dump -U postgres -Fc postgres > thunderbolt.dump
pg_restore --list thunderbolt.dump > /dev/null && echo "dump OK"

# 2. Keep the old volume even if the class reclaims it, as a fallback.
kubectl patch pv "$(kubectl get pvc pg-data-postgres-0 -n thunderbolt \
  -o jsonpath='{.spec.volumeName}')" \
  -p '{"spec":{"persistentVolumeReclaimPolicy":"Retain"}}'

# 3. Remove the StatefulSet and its claim. The orphaned pod still mounts the
#    volume, so it has to go before the claim will delete rather than hang.
kubectl delete statefulset postgres -n thunderbolt --cascade=orphan
kubectl delete pod postgres-0 -n thunderbolt
kubectl delete pvc pg-data-postgres-0 -n thunderbolt

# 4. Recreate on the new class, with the writers still down. The upgrade resets
#    both replica counts, so pin them to 0 here.
helm upgrade thunderbolt deploy/k8s -n thunderbolt --reuse-values \
  --set postgres.storageClassName=<class> \
  --set backend.replicas=0 --set powersync.replicas=0

# 5. Wait for the new volume to bind and Postgres to finish initialising.
#    Provisioning takes a minute or two on a cloud StorageClass.
kubectl rollout status statefulset/postgres -n thunderbolt --timeout=10m

# 6. Restore, and only bring the writers back if it succeeded. Step 4 saved
#    replicas=0 into the release, so --reuse-values alone would leave them
#    stopped: pass the counts you were running before.
kubectl exec -i -n thunderbolt postgres-0 -- \
  pg_restore -U postgres -d postgres --clean --if-exists < thunderbolt.dump
helm upgrade thunderbolt deploy/k8s -n thunderbolt --reuse-values \
  --set postgres.storageClassName=<class> \
  --set backend.replicas=1 --set powersync.replicas=1
```

Do not skip step 5. `helm upgrade` returns as soon as the objects are accepted,
long before the volume is bound, and a `pg_restore` against a pod that is still
starting fails in ways that are easy to miss.

The sync service's own `powersync_storage` database is deliberately not in the
dump. It rebuilds itself from the application database, so after this every
client does one full re-sync.

### Using an external identity provider

Set `keycloak.enabled=false` and the `oidc.*` values instead. Whatever OIDC
provider you use, register this callback URL with it:

```
<appUrl>/v1/api/auth/sso/callback/sso
```

```bash
helm upgrade thunderbolt deploy/k8s -n thunderbolt \
  --reuse-values \
  --set keycloak.enabled=false \
  --set oidc.issuer=https://idp.example.com/application/o/thunderbolt/ \
  --set oidc.clientId=<client-id> \
  --set-string oidc.clientSecretBase64="$(printf %s '<client-secret>' | base64 | tr -d '\n')"
```

GNU coreutils `base64` (the default on Linux) wraps its output every 76
characters; an external IdP's client secret is often long enough to wrap,
and an unquoted `$(...)` then passes the wrapped lines to `helm` as
separate arguments. `tr -d '\n'` strips the wrapping and the quotes keep
the result as one argument; `--set-string` keeps a base64 value that
happens to look numeric from being coerced. For a real deployment, put
`oidc.clientSecretBase64` in a values file or an external secret manager
instead of `--set` — it otherwise ends up in shell history and in the
process list.

## Testing the chart

```bash
helm lint deploy/k8s --set backend.betterAuthSecretBase64=dGVzdA== --set backend.secretsEncryptionKeyBase64=bW9WcExpbnltOU5aY1BXYjJKVnh5eU1FREZEbVJFM0F4TUw0SmlrendlYz0=
helm unittest deploy/k8s
```

The suites live in [`tests/`](tests/) and run in CI whenever the chart changes. Plugin setup, how to write a test, and how to simulate `helm upgrade --reuse-values` are in [Helm chart tests](../../docs/internals/development/testing.md#helm-chart-tests).

## Templates

| Template          | Resources                      | Purpose                                                                          |
| ----------------- | ------------------------------ | -------------------------------------------------------------------------------- |
| `secrets.yaml`    | Secret                         | OIDC, Keycloak, PowerSync JWT, Postgres, Better Auth credentials                 |
| `configmaps.yaml` | ConfigMaps                     | PowerSync config, Keycloak realm, Postgres init SQL                              |
| `postgres.yaml`   | StatefulSet + Service          | PostgreSQL with WAL replication + PVC; hosts app DB and PowerSync bucket storage |
| `backend.yaml`    | Deployment + Service           | Bun API with health probes                                                       |
| `admin.yaml`      | Deployment + Service           | Admin server, cluster-internal; optional Ingress of its own                      |
| `frontend.yaml`   | Deployment + Service           | nginx SPA                                                                        |
| `marketing.yaml`  | Deployment + Service           | Astro site: marketing, blog and docs                                             |
| `keycloak.yaml`   | Deployment + Service           | OIDC provider with realm import                                                  |
| `powersync.yaml`  | Deployment + Service + CronJob | Real-time sync engine and its daily compaction                                   |
| `ingress.yaml`    | Ingress                        | Path-based routing                                                               |
