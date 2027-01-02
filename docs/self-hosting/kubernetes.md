# Kubernetes

One `helm install` brings up the whole stack: the app, the API, the admin server, PostgreSQL, the sync service, Keycloak, and an Ingress that routes between them. Nothing outside the cluster is required except registry egress for the images, an AI provider if you configure one, and, if [branding](./configuration.md#branding) sets fonts or a logo, egress to Google Fonts and the logo host. Keycloak is the default identity provider, and you can [point the chart at your own](#your-own-identity-provider) instead.

If you only want to see Thunderbolt working, we recommend [Docker Compose](./docker-compose.md) or the [local cluster walkthrough](#try-it-on-a-local-cluster) below.

## What the chart deploys

| Workload             | Runs as     | Notes                                                                                                     |
| -------------------- | ----------- | --------------------------------------------------------------------------------------------------------- |
| Frontend             | Deployment  | The chat app, served as static files.                                                                     |
| Backend              | Deployment  | The API. Health-probed, migrates the database on startup.                                                 |
| Admin server         | Deployment  | The admin API, run from the backend image. Cluster-internal only, see [Admin server](#admin-server).      |
| PostgreSQL           | StatefulSet | One instance with a persistent volume. Holds the app and sync databases.                                  |
| PowerSync            | Deployment  | The sync service that keeps devices in agreement.                                                         |
| PowerSync compaction | CronJob     | Compacts the sync service's storage daily.                                                                |
| Keycloak             | Deployment  | Identity provider, unless `keycloak.enabled=false`. Its sign-in configuration is imported when it starts. |
| Marketing            | Deployment  | The landing page and these docs. Deployed unconditionally.                                                |
| Ingress              | Ingress     | Routes every path to the right service.                                                                   |

Replica counts are configurable for `frontend`, `backend` and `marketing`. PostgreSQL is fixed at one instance and the chart has no high-availability database option. Keycloak and PowerSync expose a `replicas` value but must stay at one: the bundled Keycloak keeps its database inside the pod, so each replica would hold a different one, and PowerSync runs the `unified` role with a single replicator.

The `powersync-compact` CronJob compacts the sync service's storage daily at 03:00 in the cluster's controller time zone (usually UTC). Run it now with `kubectl create job --from=cronjob/powersync-compact compact-manual-1 -n thunderbolt`, using a new job name each time and not near 03:00, since a manual run ignores the overlap guard.

## Prerequisites

| You need               | Detail                                                                                                                      |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| A cluster              | Any conformant cluster serving `networking.k8s.io/v1` Ingress (Kubernetes 1.21 or newer, for `batch/v1` CronJob).           |
| Helm and kubectl       | Helm 3.8 or newer, which is where installing a chart straight from OCI became stable.                                       |
| An ingress controller  | Use a maintained controller that supports the PowerSync path rewrite. The examples use Traefik on Kubernetes 1.30 or newer. |
| A default StorageClass | PostgreSQL claims a 5 GiB volume on install.                                                                                |

No CPU or memory requests are set by default, so the scheduler treats every pod as best-effort. Set `resources` per component before you run this anywhere real.

## Generate the secrets

Three values need generating. `BETTER_AUTH_SECRET` and `SECRETS_ENCRYPTION_KEY` have no default and the chart refuses to render without them.

```bash
BETTER_AUTH_SECRET=$(openssl rand -base64 32 | tr -d '\n' | base64)
SECRETS_ENCRYPTION_KEY=$(openssl rand -base64 32 | tr -d '\n' | base64)
POWERSYNC_JWT_SECRET=$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')
```

The sync secret must be **base64url** encoded, not standard base64. The same string is used to sign sync tokens and to verify them, and the verifier rejects the `+`, `/` and `=` characters that `openssl rand -base64` can emit. The decoded value must be at least 32 characters or the API will not start.

The chart ships a working default for the sync secret, the two database passwords, the Keycloak administrator login, and the OpenID Connect (OIDC) client secret that Thunderbolt uses to authenticate against Keycloak.

> Every one of those defaults is published openly in the project's source. Override all of them before anyone outside your team can reach the deployment.

## Install

```bash
git clone https://github.com/thunderbird/thunderbolt.git
cd thunderbolt

helm upgrade --install traefik traefik \
  --repo https://traefik.github.io/charts --version 42.4.1 \
  --namespace traefik --create-namespace --skip-crds \
  -f deploy/config/traefik-values.yaml

helm install thunderbolt deploy/k8s \
  -n thunderbolt --create-namespace \
  --set appUrl="https://thunderbolt.example.com" \
  --set ingress.className=traefik-nginx \
  --set ingress.host="thunderbolt.example.com" \
  --set backend.betterAuthSecretBase64="$BETTER_AUTH_SECRET" \
  --set backend.secretsEncryptionKeyBase64="$SECRETS_ENCRYPTION_KEY" \
  --set powersync.jwt.secretBase64="$POWERSYNC_JWT_SECRET" \
  --set keycloak.demoUserEnabled=false
```

Each release also publishes the chart to `oci://ghcr.io/thunderbird/charts/thunderbolt`, so you can install without cloning. Every image the chart pulls is public and no pull secret is needed: the app, the API and the landing page come from `ghcr.io/thunderbird/thunderbolt/`, while PostgreSQL, Keycloak and the sync service come from their projects' own registries. Don't depend on a deployment running `latest`: the tag is rebuilt continuously. Pin `<component>.image.tag` to a published version instead. See [Upgrading](./upgrading.md).

The supplied Traefik configuration watches the `thunderbolt` namespace. If you install Thunderbolt in another namespace, set `providers.kubernetesIngressNGINX.watchNamespace` to that namespace when installing Traefik.

Past a handful of flags we recommend copying the chart's `values.yaml`, which documents every option, and passing it with `-f`.

For an existing community `ingress-nginx` installation, follow the [Traefik migration guide](https://doc.traefik.io/traefik/migrate/nginx-to-traefik/). The values above create the separate `traefik-nginx` class. Switch Thunderbolt to that class and retire the old controller once the new endpoint is serving traffic. While the old controller is reachable, set `use-http2: "false"` in its ConfigMap to mitigate the two HTTP/2 CVEs.

## Verify the deployment

```bash
kubectl get pods -n thunderbolt -w
```

First boot takes one to two minutes. `postgres-0` becomes ready first, then `keycloak`, `frontend` and `marketing`. `backend` and `powersync` may restart once or twice: they race PostgreSQL on the first install and recover on their own once it accepts connections. End state is every pod `1/1 Running`.

```bash
curl https://thunderbolt.example.com/v1/health
```

Deeper probes covering the database, the sync service, email and the model catalog are available behind a bearer token, described in the [configuration reference](./configuration.md#health-checks). If a pod is stuck, start with `kubectl logs -n thunderbolt deploy/backend`.

## Routing

The Ingress routes by path under a single hostname. Set `ingress.enabled=false` if you front the cluster with your own gateway.

| Path            | Goes to   |
| --------------- | --------- |
| `/v1/`          | Backend   |
| `/realms/`      | Keycloak  |
| `/resources/`   | Keycloak  |
| `/powersync/`   | PowerSync |
| Everything else | Frontend  |

Leave `ingress.host` empty and the path rules apply to any hostname that reaches the controller, which is how the local walkthrough works on `localhost`. The two Keycloak paths, and the `auth` hostname below, exist only while the bundled Keycloak is deployed.

> The `/powersync/` rule strips its prefix correctly, but sync still does not work through it: the chart sets `POWERSYNC_URL` to the in-cluster `http://powersync:8080` and offers no value to change it, so that is the address the browser is handed. Multi-device sync needs `ingress.hostnames.powersync` below.

If you would rather give each service its own hostname, set any of the five keys under `ingress.hostnames`:

```yaml
ingress:
  host: app.example.com
  hostnames:
    marketing: example.com
    app: app.example.com
    api: api.example.com
    auth: auth.example.com
    powersync: powersync.example.com
```

Host rules win for the hostnames you list, and the path rules always render as a fallback for everything else, so you can move one service onto its own hostname without rewriting the rest.

## Admin server

The admin screens call a second API, the admin server, which the chart runs from the backend image with the backend's full environment and secrets, deliberately: it reads the same settings. It gets a ClusterIP Service, `thunderbolt-admin` on port `8001`, and no route on the chart's Ingress, so nothing outside the cluster reaches it by default.

Give admins a private way in, then set `admin.publicUrl` to the address their browsers use:

- **Internal Ingress or load balancer.** Set `admin.ingress.enabled=true` with `admin.ingress.host` and `admin.ingress.className`, which must name an internal ingress class: the chart refuses to fall back to the public `ingress.className`. Terminate TLS there, and set `admin.trustedProxy` to that proxy, for example `"1"` for a single ingress hop. Or expose `thunderbolt-admin` some other way on a network only admins reach.
- **Port-forward.** `kubectl port-forward svc/thunderbolt-admin 8001` with `admin.publicUrl=http://localhost:8001/v1` works for one admin at a time.

`admin.publicUrl` must be `https://` unless it is on `localhost` or `appUrl` itself is plain HTTP; otherwise the servers refuse to start. [Admin server](./configuration.md#admin-server) has the rules and the browser's one-time prompt for a private address.

## TLS

The chart does not render a TLS section on the Ingress. Terminate TLS in front of it:

- Give your ingress controller a default certificate, or
- Terminate at a cloud load balancer that fronts the controller, or
- Add a `tls` block to the Ingress yourself after install.

We recommend the first, with cert-manager issuing the certificate. It keeps renewal out of the chart and out of your upgrade path.

Whichever you choose, set `appUrl` to the `https://` URL. It decides which browser origins are allowed to call the API, where sign-in returns the user to, and the return addresses registered with Keycloak. An `appUrl` that does not match the address users actually visit produces sign-in loops rather than a clear error. Changing `appUrl` on a later upgrade restarts the API and Keycloak by itself, and Keycloak re-imports its sign-in configuration at the new address. Expect a brief interruption to sign-in while that happens.

## Values that matter

| Value                                    | Default                 | What it controls                                                                                                                                                                                                                                                                                                   |
| ---------------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `backend.betterAuthSecretBase64`         | none, **required**      | Base64 of the secret that signs sessions.                                                                                                                                                                                                                                                                          |
| `backend.secretsEncryptionKeyBase64`     | none, **required**      | Base64 of the key that seals stored provider keys and SSO client secrets (itself base64 of 32 random bytes). Back it up with the database. `backend.secretsDecryptionKeysBase64` holds retired keys while rotating; see [Secrets at rest](./configuration.md#secrets-at-rest).                                     |
| `appUrl`                                 | `http://localhost`      | Public base URL. CORS, auth callbacks, Keycloak redirect URIs.                                                                                                                                                                                                                                                     |
| `ingress.enabled`                        | `true`                  | Whether the chart creates an Ingress at all.                                                                                                                                                                                                                                                                       |
| `ingress.host`                           | empty                   | Hostname for the path-based rules. Empty means any host.                                                                                                                                                                                                                                                           |
| `ingress.className`                      | `nginx`                 | Defaults to `nginx` for existing installations. Set `traefik-nginx` when using the supplied Traefik configuration.                                                                                                                                                                                                 |
| `ingress.hostnames`                      | empty                   | Per-service hostnames. See [Routing](#routing).                                                                                                                                                                                                                                                                    |
| `powersync.jwt.secretBase64`             | a published dev secret  | Base64url of the sync signing secret. Replace it.                                                                                                                                                                                                                                                                  |
| `postgres.storage`                       | `5Gi`                   | Size of the database volume. Set it before install, not after.                                                                                                                                                                                                                                                     |
| `postgres.credentials.passwordBase64`    | base64 of `postgres`    | Database password. Replace it.                                                                                                                                                                                                                                                                                     |
| `postgres.sslmode`                       | `disable`               | `require` or stricter when the database terminates TLS.                                                                                                                                                                                                                                                            |
| `keycloak.admin.password`                | `admin`                 | Keycloak admin password. Replace it.                                                                                                                                                                                                                                                                               |
| `keycloak.oidc.clientSecretBase64`       | a published dev secret  | Base64 of the sign-in client secret. Replace it.                                                                                                                                                                                                                                                                   |
| `powersync.db.passwordBase64`            | a published dev secret  | Base64 of the sync service's database password. Replace it.                                                                                                                                                                                                                                                        |
| `keycloak.demoUserEnabled`               | `true`                  | Whether `demo@thunderbolt.io` exists. Set `false` for real deployments.                                                                                                                                                                                                                                            |
| `keycloak.enabled`                       | `true`                  | Whether the chart deploys Keycloak. `false` requires `oidc.issuer`.                                                                                                                                                                                                                                                |
| `oidc.issuer`                            | empty                   | Issuer URL of [your own identity provider](#your-own-identity-provider).                                                                                                                                                                                                                                           |
| `backend.aiSecrets.*`                    | empty                   | Base64 provider keys: `anthropicApiKeyBase64`, `fireworksApiKeyBase64`, `exaApiKeyBase64`, `thunderboltInferenceApiKeyBase64`. Read once: the first start that sees a key imports it, and from then on it is turned off or changed under **Admin → Connections**. Emptying it later doesn't turn the provider off. |
| `backend.env.rateLimitEnabled`           | `"false"`               | Per-client rate limiting on the API.                                                                                                                                                                                                                                                                               |
| `backend.env.minAppVersion`              | empty                   | Reject clients older than this version. Empty disables the check.                                                                                                                                                                                                                                                  |
| `backend.env.orgPrivateModelUrlsEnabled` | `"true"`                | Let an org admin point a model provider connection at a private-network address, over plain `http` there. Set `"false"` when admins are tenants, not operators.                                                                                                                                                    |
| `backend.env.bootstrapAdminEmails`       | empty                   | Comma-separated [first admins](./configuration.md#first-admin). `--set` splits on commas, even quoted ones: escape each (`--set 'backend.env.bootstrapAdminEmails=a@x.com\,b@x.com'`) or use a values file                                                                                                         |
| `backend.env.openSignupEnabled`          | `"false"`               | `"true"` lets any address that verifies its email in, without the waitlist.                                                                                                                                                                                                                                        |
| `backend.env.branding`                   | empty                   | [Branding](./configuration.md#branding) as a JSON string. Pass it with `--set-file`, see below.                                                                                                                                                                                                                    |
| `admin.enabled`                          | `true`                  | Whether the chart deploys the [admin server](#admin-server).                                                                                                                                                                                                                                                       |
| `admin.publicUrl`                        | empty                   | The admin server's URL as admins' browsers reach it, ending in `/v1`. Empty leaves the admin screens unconfigured.                                                                                                                                                                                                 |
| `admin.ingress.enabled`                  | `false`                 | An Ingress for the admin server alone. Needs `admin.ingress.host` and an internal `admin.ingress.className`.                                                                                                                                                                                                       |
| `admin.trustedProxy`                     | empty                   | Proxy trust for the admin server's own proxy, never the backend's. Empty trusts only the socket address.                                                                                                                                                                                                           |
| `<component>.image.repository`           | public GHCR / upstream  | Point at a mirror. Pair with `imagePullSecrets` if it is private.                                                                                                                                                                                                                                                  |
| `<component>.image.tag`                  | `latest` for our images | Pin this. See [Install](#install).                                                                                                                                                                                                                                                                                 |
| `<component>.replicas`                   | `1`                     | Copies of that workload. Not available for PostgreSQL.                                                                                                                                                                                                                                                             |
| `<component>.resources`                  | empty                   | Requests and limits for that container.                                                                                                                                                                                                                                                                            |
| `<component>.podAnnotations`             | empty                   | Merged over the chart-wide `podAnnotations`.                                                                                                                                                                                                                                                                       |
| `imagePullSecrets`                       | empty                   | Only needed if you mirror the images to a private registry.                                                                                                                                                                                                                                                        |

`<component>` is one of `frontend`, `marketing`, `backend`, `postgres`, `powersync`, `keycloak`. `admin` takes `replicas`, `resources` and `podAnnotations` too, and runs the backend's image.

Secret values ending in `Base64` are base64 of the raw value, not the raw value: `echo -n "your-key" | base64`.

Pass branding from a file with `--set-file backend.env.branding=branding.json`. `--set` treats commas as separators and braces as list syntax, so a JSON value given that way arrives mangled.

> Don't put `@`, `:`, `/`, `?` or `#` in the database password. It silently corrupts the connection string and the API never reaches the database.

Provider keys set here are held by the API, so the browser never holds them and never calls a provider directly. Users can still bring their own keys in the app instead, but we recommend a server-side key: some providers reject browser-origin requests outright. Every setting the API understands is in the [configuration reference](./configuration.md).

## Try it on a local cluster

Use [kind](https://kind.sigs.k8s.io/) and Helm to run Thunderbolt locally at `http://localhost:8080`.

```bash
kind create cluster --name thunderbolt
git clone https://github.com/thunderbird/thunderbolt.git
cd thunderbolt

helm upgrade --install traefik traefik \
  --repo https://traefik.github.io/charts --version 42.4.1 \
  --namespace traefik --create-namespace --skip-crds \
  -f deploy/config/traefik-values.yaml

helm install thunderbolt deploy/k8s \
  -n thunderbolt --create-namespace \
  --set ingress.className=traefik-nginx \
  --set appUrl=http://localhost:8080 \
  --set backend.betterAuthSecretBase64="$(openssl rand -base64 32 | tr -d '\n' | base64)" \
  --set backend.secretsEncryptionKeyBase64="$(openssl rand -base64 32 | tr -d '\n' | base64)"

kubectl port-forward -n traefik svc/traefik 8080:80
```

Open `http://localhost:8080` in a private window. Sign-in redirects to Keycloak. The demo credentials are `demo@thunderbolt.io` / `demo`. Add an AI provider key in settings to start chatting.

Tear it down with:

```bash
helm uninstall thunderbolt -n thunderbolt
kubectl delete namespace thunderbolt
kind delete cluster --name thunderbolt
```

## Before you put it in front of users

- Set `keycloak.demoUserEnabled=false`, and rotate the Keycloak admin password, the OIDC client secret, the database password and the sync secret.
- Serve over HTTPS and set `appUrl` to that URL.
- Set `resources` on every component.
- Back up the PostgreSQL volume. It holds accounts, sessions and the server copy of synced data.
- Decide how users reach a model: a provider key on the server, or each user's own key.

**Don't use the bundled Keycloak past evaluation.** It runs in development mode with its database inside the pod and no persistent volume, so anything you configure in its admin console is lost when the pod restarts, and the sign-in configuration is re-imported from scratch. Point Thunderbolt at [your own identity provider](#your-own-identity-provider) instead.

The database is always the one the chart deploys. There is no value for pointing at an external PostgreSQL such as RDS: `postgres.sslmode` exists for a database that terminates TLS, but the connection target itself is fixed to the in-cluster instance.

## Your own identity provider

Register `<appUrl>/v1/api/auth/sso/callback/sso` as the callback URL with your provider, then turn the bundled Keycloak off and point the chart at it:

```yaml
keycloak:
  enabled: false
oidc:
  issuer: https://idp.example.com/application/o/thunderbolt/
  clientId: <client-id>
  clientSecretBase64: <base64 of the client secret>
```

`issuer` must match the `issuer` field of the provider's discovery document exactly, or sign-in fails with `issuer_mismatch`. Set `oidc.discoveryUrl` only when the API reaches the provider at a different hostname than browsers do. The chart refuses to render a half-configured provider, such as `keycloak.enabled=false` without `oidc.issuer`, or an issuer without its own client ID and secret.

Encode the secret with `printf %s '<secret>' | base64 | tr -d '\n'`, because GNU `base64` wraps long output. The [chart README](../../deploy/k8s/README.md#using-an-external-identity-provider) has the equivalent `helm upgrade` command.

## Upgrades and rollbacks

```bash
helm upgrade thunderbolt deploy/k8s -n thunderbolt -f my-values.yaml
helm rollback thunderbolt -n thunderbolt
```

Upgrading rolls each workload whose settings changed and runs any pending database migrations when the API starts. `keycloak.demoUserEnabled` is the exception: it alters only the sign-in configuration Keycloak reads at boot, and nothing about the Keycloak pod itself, so the pod is never replaced and the change does not take effect on its own. Apply it by hand:

```bash
kubectl rollout restart deployment/keycloak -n thunderbolt
```

That restart also discards anything configured in the Keycloak admin console since its pod started.

`helm uninstall` leaves the PostgreSQL volume behind. Delete the namespace to remove the data with it.

## Related

- [Configuration](./configuration.md): every setting the API reads, with defaults.
- [AWS with Pulumi](./pulumi.md): builds a cluster and installs this same chart, or runs the stack on Fargate instead.
- [Docker Compose](./docker-compose.md): the same stack on one machine.
