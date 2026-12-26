/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import * as aws from '@pulumi/aws'
import * as pulumi from '@pulumi/pulumi'
import { adminPort } from './admin'
import { createBackendEmail, type EmailConfig } from './email'

type Images = {
  frontend: string
  backend: string
  postgres: string
  keycloak: string
  powersync: string
  marketing: string
}

type Secrets = {
  postgresPassword: pulumi.Output<string>
  keycloakAdminPassword: pulumi.Output<string>
  oidcClientSecret: pulumi.Output<string>
  powersyncJwtSecret: pulumi.Output<string>
  betterAuthSecret: pulumi.Output<string>
  secretsEncryptionKey: pulumi.Output<string>
  powersyncDbPassword: pulumi.Output<string>
  anthropicApiKey: pulumi.Output<string>
  fireworksApiKey: pulumi.Output<string>
  thunderboltInferenceApiKey: pulumi.Output<string>
  exaApiKey: pulumi.Output<string>
  tinfoilApiKey: pulumi.Output<string>
}

type ServiceArgs = {
  name: string
  cluster: aws.ecs.Cluster
  logGroup: aws.cloudwatch.LogGroup
  privateSubnetIds: pulumi.Input<string>[]
  servicesSgId: pulumi.Input<string>
  efsId: pulumi.Input<string>
  pgAccessPointId: pulumi.Input<string>
  images: Images
  secrets: Secrets
  ghcrToken?: pulumi.Output<string>
  /**
   * Per-service public URLs (including scheme). Each service's URL is used for
   * the URL-related env vars it needs (OIDC redirects, CORS origins, WebSocket
   * endpoints, etc.).
   *
   * For enterprise stacks without subdomain routing, all five URLs will be the
   * raw ALB hostname (`http://tb-....elb.amazonaws.com`) and routing will fall
   * back to path-based rules on the ALB.
   *
   * For preview stacks, each is a distinct Cloudflare subdomain
   * (e.g. `https://app-pr-123.preview.thunderbolt.io`).
   */
  publicUrls: {
    marketing: pulumi.Input<string>
    app: pulumi.Input<string>
    api: pulumi.Input<string>
    auth: pulumi.Input<string>
    powersync: pulumi.Input<string>
  }
  /** URL for the Thunderbolt inference gateway (env: THUNDERBOLT_INFERENCE_URL). Optional. */
  thunderboltInferenceUrl?: pulumi.Input<string>
  /** URL for the Tinfoil confidential-inference enclave (env: TINFOIL_ENCLAVE_URL). Optional. */
  tinfoilEnclaveUrl?: pulumi.Input<string>
  /** Minimum compatible app semver enforced before CLI device registration is enabled. */
  minAppVersion: string
  /** Enables server-owned CLI device registration after compatible app clients ship. */
  cliDeviceRegistrationEnabled: boolean
  /** Lets a personal access token reach the confidential (Tinfoil) routes. */
  confidentialApiKeysEnabled: boolean
  /** One-time seed for Admin → Branding (env: BRANDING), ignored once stored. Empty ships the default look. */
  branding: string
  /** Optional transactional email delivery, configured per stack. */
  email?: EmailConfig
  /**
   * When true, backend runs behind a proxy whose X-Forwarded-* headers we trust
   * for client IP extraction (Cloudflare edge for preview stacks).
   */
  behindCloudflareProxy?: boolean
  /**
   * The private admin server. It has no ALB target: it is reachable only on
   * the admin port through `sgId` (see `adminAllowedCidrs`), and at
   * `admin.thunderbolt.local` inside the VPC.
   */
  admin: {
    sgId: pulumi.Input<string>
    /** Browser-facing admin API URL (env: ADMIN_API_URL on the backend). Empty leaves the admin screens unconfigured. */
    apiUrl: string
    /** TRUSTED_PROXY for the TLS proxy the operator puts in front of it (`adminTrustedProxy`); empty trusts the socket address. */
    trustedProxy: string
  }
  albListener: aws.lb.Listener
  targetGroups: {
    frontend: aws.lb.TargetGroup
    backend: aws.lb.TargetGroup
    keycloak: aws.lb.TargetGroup
    powersync: aws.lb.TargetGroup
    marketing: aws.lb.TargetGroup
  }
  discoveryServices: Record<string, aws.servicediscovery.Service>
}

/** Container health check for the admin server, which has no load balancer to check it. */
const adminHealthCheck = {
  command: [
    'CMD',
    'bun',
    '-e',
    `fetch('http://localhost:${adminPort}/v1/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))`,
  ],
  interval: 30,
  timeout: 5,
  retries: 3,
  // It serves only once the backend has applied the latest migration, waiting up to 5 minutes (ECS's maximum).
  startPeriod: 300,
}

export const createServices = (args: ServiceArgs) => {
  const { name, cluster, logGroup, privateSubnetIds, servicesSgId, efsId, pgAccessPointId } = args
  const region = aws.getRegionOutput().region

  // --- IAM roles ---
  const execRoleInstance = new aws.iam.Role(`${name}-exec-role`, {
    assumeRolePolicy: JSON.stringify({
      Version: '2012-10-17',
      Statement: [{ Effect: 'Allow', Principal: { Service: 'ecs-tasks.amazonaws.com' }, Action: 'sts:AssumeRole' }],
    }),
    managedPolicyArns: ['arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy'],
    tags: { Name: `${name}-exec-role` },
  })

  const taskRoleInstance = new aws.iam.Role(`${name}-task-role`, {
    assumeRolePolicy: JSON.stringify({
      Version: '2012-10-17',
      Statement: [{ Effect: 'Allow', Principal: { Service: 'ecs-tasks.amazonaws.com' }, Action: 'sts:AssumeRole' }],
    }),
    tags: { Name: `${name}-task-role` },
  })

  // EFS IAM authorization for volume mounts (defense-in-depth alongside security groups)
  new aws.iam.RolePolicy(`${name}-task-efs-policy`, {
    role: taskRoleInstance.name,
    policy: pulumi.jsonStringify({
      Version: '2012-10-17',
      Statement: [{
        Effect: 'Allow',
        Action: ['elasticfilesystem:ClientMount', 'elasticfilesystem:ClientWrite'],
        Resource: [pulumi.interpolate`arn:aws:elasticfilesystem:${region}:*:file-system/${efsId}`],
      }],
    }),
  })

  // --- GHCR registry auth (for pulling private images) ---
  const repositoryCredentials = (() => {
    if (!args.ghcrToken) return undefined

    const ghcrSecret = new aws.secretsmanager.Secret(`${name}-ghcr-creds`, {
      tags: { Name: `${name}-ghcr-creds` },
    })

    new aws.secretsmanager.SecretVersion(`${name}-ghcr-creds-version`, {
      secretId: ghcrSecret.id,
      secretString: pulumi.interpolate`{"username":"oauth2","password":"${args.ghcrToken}"}`,
    })

    new aws.iam.RolePolicy(`${name}-exec-secrets-policy`, {
      role: execRoleInstance.name,
      policy: pulumi.jsonStringify({
        Version: '2012-10-17',
        Statement: [{
          Effect: 'Allow',
          Action: ['secretsmanager:GetSecretValue'],
          Resource: [ghcrSecret.arn],
        }],
      }),
    })

    return { credentialsParameter: ghcrSecret.arn }
  })()

  const execRoleArn = execRoleInstance.arn
  const taskRoleArn = taskRoleInstance.arn

  const logConfig = (container: string) => ({
    logDriver: 'awslogs' as const,
    options: {
      'awslogs-group': logGroup.name,
      'awslogs-region': region,
      'awslogs-stream-prefix': container,
    },
  })

  // --- Postgres ---
  // Created before the task definition so the container can pull POSTGRES_PASSWORD
  // and POWERSYNC_DB_PASSWORD from Secrets Manager at task start (vs. embedding them
  // cleartext in the task def, where anyone with `ecs:DescribeTaskDefinition` could
  // read them).
  const postgresPasswordSecret = new aws.secretsmanager.Secret(`${name}-postgres-password`, {
    tags: { Name: `${name}-postgres-password` },
  })
  new aws.secretsmanager.SecretVersion(`${name}-postgres-password-secret-version`, {
    secretId: postgresPasswordSecret.id,
    secretString: args.secrets.postgresPassword,
  })

  // POWERSYNC_DB_PASSWORD is read by the postgres init script (01-powersync.sh) on
  // first boot to set the powersync_role login password. The PowerSync container also
  // uses this password in its PS_PG_URI to authenticate replication.
  const powersyncDbPasswordSecret = new aws.secretsmanager.Secret(`${name}-powersync-db-password`, {
    tags: { Name: `${name}-powersync-db-password` },
  })
  new aws.secretsmanager.SecretVersion(`${name}-powersync-db-password-secret-version`, {
    secretId: powersyncDbPasswordSecret.id,
    secretString: args.secrets.powersyncDbPassword,
  })

  const pgTaskDef = new aws.ecs.TaskDefinition(`${name}-pg-task`, {
    family: `${name}-postgres`,
    requiresCompatibilities: ['FARGATE'],
    networkMode: 'awsvpc',
    cpu: '1024',
    memory: '2048',
    executionRoleArn: execRoleArn,
    taskRoleArn,
    volumes: [
      {
        name: 'pg-data',
        efsVolumeConfiguration: {
          fileSystemId: efsId,
          transitEncryption: 'ENABLED',
          authorizationConfig: { accessPointId: pgAccessPointId, iam: 'ENABLED' },
        },
      },
    ],
    containerDefinitions: pulumi.jsonStringify([
      {
        name: 'postgres',
        image: args.images.postgres,
        essential: true,
        // `-m fast` flushes WAL + checkpoints on shutdown. stopTimeout of 120s
        // (Fargate max) gives postgres time to complete the checkpoint before
        // SIGKILL arrives. Without this, rolling updates can corrupt WAL.
        command: ['postgres', '-c', 'wal_level=logical'],
        stopTimeout: 120,
        environment: [
          { name: 'POSTGRES_USER', value: 'postgres' },
          { name: 'POSTGRES_DB', value: 'postgres' },
          // Pin PGDATA to the legacy `/data/pgdata` subdir so existing EFS volumes (created
          // before the v17→v18 image bump) keep working. postgres:18's strict-mode error
          // ("These Docker images are configured to store database data...") only fires when
          // PGDATA is unset *and* legacy data is detected at /var/lib/postgresql/data — by
          // pinning PGDATA we opt out of the auto-discovery and use the existing layout.
          { name: 'PGDATA', value: '/var/lib/postgresql/data/pgdata' },
        ],
        secrets: [
          { name: 'POSTGRES_PASSWORD', valueFrom: postgresPasswordSecret.arn },
          { name: 'POWERSYNC_DB_PASSWORD', valueFrom: powersyncDbPasswordSecret.arn },
        ],
        portMappings: [{ containerPort: 5432 }],
        // Mount EFS at /var/lib/postgresql/data (the legacy path) so existing stacks'
        // data volumes continue resolving to the same on-disk location after the v18 bump.
        mountPoints: [{ sourceVolume: 'pg-data', containerPath: '/var/lib/postgresql/data' }],
        logConfiguration: logConfig('postgres'),
        ...(repositoryCredentials && { repositoryCredentials }),
      },
    ]),
  })

  const pgService = new aws.ecs.Service(`${name}-pg-svc`, {
    cluster: cluster.arn,
    taskDefinition: pgTaskDef.arn,
    desiredCount: 1,
    launchType: 'FARGATE',
    // Stop the old task completely before starting a new one. Postgres with a
    // single EFS-backed volume can't have two replicas running simultaneously —
    // overlap causes WAL corruption. Trade small downtime (~30s) for data safety.
    deploymentMinimumHealthyPercent: 0,
    deploymentMaximumPercent: 100,
    networkConfiguration: {
      subnets: privateSubnetIds,
      securityGroups: [servicesSgId],
    },
    serviceRegistries: { registryArn: args.discoveryServices['postgres'].arn },
  })

  // --- PowerSync ---
  const psTaskDef = new aws.ecs.TaskDefinition(`${name}-ps-task`, {
    family: `${name}-powersync`,
    requiresCompatibilities: ['FARGATE'],
    networkMode: 'awsvpc',
    cpu: '512',
    memory: '1024',
    executionRoleArn: execRoleArn,
    taskRoleArn,
    containerDefinitions: pulumi.jsonStringify([
      {
        name: 'powersync',
        image: args.images.powersync,
        essential: true,
        environment: [
          { name: 'PS_PG_URI', value: pulumi.interpolate`postgresql://powersync_role:${args.secrets.powersyncDbPassword}@postgres.thunderbolt.local:5432/postgres` },
          { name: 'PS_STORAGE_URI', value: pulumi.interpolate`postgresql://postgres:${args.secrets.postgresPassword}@postgres.thunderbolt.local:5432/powersync_storage` },
          // Base64 of POWERSYNC_JWT_SECRET. Read by powersync-config.yaml's
          // `client_auth.jwks.keys[].k: !env PS_JWT_KEY_BASE64` to verify
          // the JWT signatures the backend issues. Must match the secret the backend
          // signs with — both come from the same `args.secrets.powersyncJwtSecret`.
          // The PS_ prefix is mandatory: PowerSync's YAML loader rejects !env vars
          // that don't start with it.
          { name: 'PS_JWT_KEY_BASE64', value: args.secrets.powersyncJwtSecret.apply((s) => Buffer.from(s).toString('base64')) },
          // Label paired with PS_JWT_KEY_BASE64. Must match the backend's
          // POWERSYNC_JWT_KID so PowerSync can find the right key when validating.
          { name: 'PS_JWT_KID', value: 'enterprise-powersync' },
        ],
        portMappings: [{ containerPort: 8080 }],
        logConfiguration: logConfig('powersync'),
        ...(repositoryCredentials && { repositoryCredentials }),
      },
    ]),
  })

  const psService = new aws.ecs.Service(`${name}-ps-svc`, {
    cluster: cluster.arn,
    taskDefinition: psTaskDef.arn,
    desiredCount: 1,
    launchType: 'FARGATE',
    healthCheckGracePeriodSeconds: 120,
    networkConfiguration: {
      subnets: privateSubnetIds,
      securityGroups: [servicesSgId],
    },
    serviceRegistries: { registryArn: args.discoveryServices['powersync'].arn },
    loadBalancers: [
      { targetGroupArn: args.targetGroups.powersync.arn, containerName: 'powersync', containerPort: 8080 },
    ],
  }, { dependsOn: [args.albListener, pgService] })

  // --- Keycloak ---
  const kcTaskDef = new aws.ecs.TaskDefinition(`${name}-kc-task`, {
    family: `${name}-keycloak`,
    requiresCompatibilities: ['FARGATE'],
    networkMode: 'awsvpc',
    cpu: '1024',
    memory: '2048',
    executionRoleArn: execRoleArn,
    taskRoleArn,
    containerDefinitions: pulumi.jsonStringify([
      {
        name: 'keycloak',
        image: args.images.keycloak,
        essential: true,
        command: ['start-dev', '--import-realm'],
        environment: [
          { name: 'KC_BOOTSTRAP_ADMIN_USERNAME', value: 'admin' },
          { name: 'KC_BOOTSTRAP_ADMIN_PASSWORD', value: args.secrets.keycloakAdminPassword },
          { name: 'KC_HTTP_PORT', value: '8080' },
          // Keycloak 26 hostname v2: full URL in KC_HOSTNAME, scheme (https) inferred from it.
          // Both frontchannel and backchannel URLs are built from this — issuer,
          // token_endpoint, etc. all get the https scheme.
          { name: 'KC_HOSTNAME', value: args.publicUrls.auth },
          // Trust X-Forwarded-Proto from Cloudflare/ALB for client-facing protocol detection.
          { name: 'KC_PROXY_HEADERS', value: 'xforwarded' },
          // Also set in the image; repeated here so stacks pinned to an older `version` get it.
          { name: 'JDK_JAVA_OPTIONS', value: '-XX:-UseBASE64Intrinsics' },
          // Realm import substitutes ${OIDC_REDIRECT_URI} / ${OIDC_WEB_ORIGIN} so the
          // baked-in realm JSON works for both local dev (defaults) and Fargate (real URLs).
          // Redirect URI = backend OAuth callback (BETTER_AUTH_URL = publicUrls.api).
          // Callback path is the @better-auth/sso plugin's standard
          // `/sso/callback/<providerId>` (post-THU-461 SSO migration). The
          // legacy genericOAuth path was `/oauth2/callback/oidc`; both are
          // documented here in case anything still references it.
          { name: 'OIDC_REDIRECT_URI', value: pulumi.interpolate`${args.publicUrls.api}/v1/api/auth/sso/callback/sso` },
          { name: 'OIDC_WEB_ORIGIN', value: args.publicUrls.app },
        ],
        portMappings: [{ containerPort: 8080 }],
        logConfiguration: logConfig('keycloak'),
        ...(repositoryCredentials && { repositoryCredentials }),
      },
    ]),
  })

  const kcService = new aws.ecs.Service(`${name}-kc-svc`, {
    cluster: cluster.arn,
    taskDefinition: kcTaskDef.arn,
    desiredCount: 1,
    launchType: 'FARGATE',
    // Keycloak dev-mode cold start is ~50s. Give ECS 5 min before it starts
    // killing tasks that haven't passed ALB health checks yet.
    healthCheckGracePeriodSeconds: 300,
    networkConfiguration: {
      subnets: privateSubnetIds,
      securityGroups: [servicesSgId],
    },
    serviceRegistries: { registryArn: args.discoveryServices['keycloak'].arn },
    loadBalancers: [
      { targetGroupArn: args.targetGroups.keycloak.arn, containerName: 'keycloak', containerPort: 8080 },
    ],
  }, { dependsOn: [args.albListener] })

  // --- Backend secrets (stored in Secrets Manager, not as cleartext env vars) ---
  const backendSecrets = {
    oidcClientSecret: new aws.secretsmanager.Secret(`${name}-oidc-secret`, {
      tags: { Name: `${name}-oidc-secret` },
    }),
    betterAuthSecret: new aws.secretsmanager.Secret(`${name}-better-auth-secret`, {
      tags: { Name: `${name}-better-auth-secret` },
    }),
    secretsEncryptionKey: new aws.secretsmanager.Secret(`${name}-secrets-encryption-key`, {
      tags: { Name: `${name}-secrets-encryption-key` },
    }),
    powersyncJwtSecret: new aws.secretsmanager.Secret(`${name}-powersync-jwt-secret`, {
      tags: { Name: `${name}-powersync-jwt-secret` },
    }),
    databaseUrl: new aws.secretsmanager.Secret(`${name}-database-url`, {
      tags: { Name: `${name}-database-url` },
    }),
    // postgresPassword and powersyncDbPassword secrets are created earlier (above the
    // postgres task) so the task definition can reference their ARNs. We re-export
    // them here so the policy block below grants read access to the shared exec role.
    postgresPassword: postgresPasswordSecret,
    powersyncDbPassword: powersyncDbPasswordSecret,
    // AI provider keys. Created unconditionally; empty values are accepted by
    // backend zod schema (`.default('')`). Enterprise deploys pass empty strings;
    // preview deploys get real values via `pulumi config set --secret` in CI.
    anthropicApiKey: new aws.secretsmanager.Secret(`${name}-anthropic-api-key`, {
      tags: { Name: `${name}-anthropic-api-key` },
    }),
    fireworksApiKey: new aws.secretsmanager.Secret(`${name}-fireworks-api-key`, {
      tags: { Name: `${name}-fireworks-api-key` },
    }),
    thunderboltInferenceApiKey: new aws.secretsmanager.Secret(`${name}-tb-inference-api-key`, {
      tags: { Name: `${name}-tb-inference-api-key` },
    }),
    exaApiKey: new aws.secretsmanager.Secret(`${name}-exa-api-key`, {
      tags: { Name: `${name}-exa-api-key` },
    }),
    tinfoilApiKey: new aws.secretsmanager.Secret(`${name}-tinfoil-api-key`, {
      tags: { Name: `${name}-tinfoil-api-key` },
    }),
  }

  new aws.secretsmanager.SecretVersion(`${name}-oidc-secret-version`, {
    secretId: backendSecrets.oidcClientSecret.id,
    secretString: args.secrets.oidcClientSecret,
  })
  new aws.secretsmanager.SecretVersion(`${name}-better-auth-secret-version`, {
    secretId: backendSecrets.betterAuthSecret.id,
    secretString: args.secrets.betterAuthSecret,
  })
  new aws.secretsmanager.SecretVersion(`${name}-secrets-encryption-key-version`, {
    secretId: backendSecrets.secretsEncryptionKey.id,
    secretString: args.secrets.secretsEncryptionKey,
  })
  new aws.secretsmanager.SecretVersion(`${name}-powersync-jwt-secret-version`, {
    secretId: backendSecrets.powersyncJwtSecret.id,
    secretString: args.secrets.powersyncJwtSecret,
  })
  new aws.secretsmanager.SecretVersion(`${name}-database-url-version`, {
    secretId: backendSecrets.databaseUrl.id,
    secretString: pulumi.interpolate`postgresql://postgres:${args.secrets.postgresPassword}@postgres.thunderbolt.local:5432/postgres`,
  })
  new aws.secretsmanager.SecretVersion(`${name}-anthropic-api-key-version`, {
    secretId: backendSecrets.anthropicApiKey.id,
    secretString: args.secrets.anthropicApiKey,
  })
  new aws.secretsmanager.SecretVersion(`${name}-fireworks-api-key-version`, {
    secretId: backendSecrets.fireworksApiKey.id,
    secretString: args.secrets.fireworksApiKey,
  })
  new aws.secretsmanager.SecretVersion(`${name}-tb-inference-api-key-version`, {
    secretId: backendSecrets.thunderboltInferenceApiKey.id,
    secretString: args.secrets.thunderboltInferenceApiKey,
  })
  new aws.secretsmanager.SecretVersion(`${name}-exa-api-key-version`, {
    secretId: backendSecrets.exaApiKey.id,
    secretString: args.secrets.exaApiKey,
  })
  new aws.secretsmanager.SecretVersion(`${name}-tinfoil-api-key-version`, {
    secretId: backendSecrets.tinfoilApiKey.id,
    secretString: args.secrets.tinfoilApiKey,
  })

  new aws.iam.RolePolicy(`${name}-exec-backend-secrets-policy`, {
    role: execRoleInstance.name,
    policy: pulumi.jsonStringify({
      Version: '2012-10-17',
      Statement: [{
        Effect: 'Allow',
        Action: ['secretsmanager:GetSecretValue'],
        Resource: [
          backendSecrets.oidcClientSecret.arn,
          backendSecrets.betterAuthSecret.arn,
          backendSecrets.secretsEncryptionKey.arn,
          backendSecrets.powersyncJwtSecret.arn,
          backendSecrets.databaseUrl.arn,
          backendSecrets.postgresPassword.arn,
          backendSecrets.powersyncDbPassword.arn,
          backendSecrets.anthropicApiKey.arn,
          backendSecrets.fireworksApiKey.arn,
          backendSecrets.thunderboltInferenceApiKey.arn,
          backendSecrets.exaApiKey.arn,
          backendSecrets.tinfoilApiKey.arn,
        ],
      }],
    }),
  })

  // --- Backend ---
  const email = createBackendEmail(name, execRoleInstance.name, args.email)
  // The backend and the admin server run the same image with the same settings and secrets,
  // deliberately: the admin server reads the same configuration as the API it serves beside.
  const serverEnvironment = [
    ...email.environment,
    { name: 'NODE_ENV', value: 'production' },
    { name: 'AUTH_MODE', value: 'oidc' },
    { name: 'WAITLIST_ENABLED', value: 'false' },
    { name: 'DATABASE_DRIVER', value: 'postgres' },
    { name: 'OIDC_ISSUER', value: pulumi.interpolate`${args.publicUrls.auth}/realms/thunderbolt` },
    { name: 'OIDC_CLIENT_ID', value: 'thunderbolt-app' },
    // BETTER_AUTH_URL = where backend is served. Keycloak redirects OAuth
    // callbacks here; setting it to the app URL would route through the
    // frontend's nginx proxy (which requires different DNS config).
    { name: 'BETTER_AUTH_URL', value: args.publicUrls.api },
    { name: 'APP_URL', value: args.publicUrls.app },
    // The auth subdomain must be in TRUSTED_ORIGINS — Better Auth's SSO plugin
    // validates that the OIDC discovery URL's origin is trusted
    // before fetching the .well-known doc, so missing the auth host produces a
    // 400 on /v1/auth/sso/config and the SPA can't render the sign-in page.
    { name: 'TRUSTED_ORIGINS', value: pulumi.interpolate`${args.publicUrls.app},${args.publicUrls.marketing},${args.publicUrls.auth}` },
    { name: 'CORS_ORIGINS', value: pulumi.interpolate`${args.publicUrls.app},${args.publicUrls.marketing}` },
    { name: 'CORS_ORIGIN_REGEX', value: '' },
    { name: 'POWERSYNC_URL', value: args.publicUrls.powersync },
    { name: 'POWERSYNC_JWT_KID', value: 'enterprise-powersync' },
    { name: 'RATE_LIMIT_ENABLED', value: 'true' },
    { name: 'MIN_APP_VERSION', value: args.minAppVersion },
    { name: 'CLI_DEVICE_REGISTRATION_ENABLED', value: args.cliDeviceRegistrationEnabled ? 'true' : 'false' },
    { name: 'CONFIDENTIAL_API_KEYS_ENABLED', value: args.confidentialApiKeysEnabled ? 'true' : 'false' },
    { name: 'THUNDERBOLT_INFERENCE_URL', value: args.thunderboltInferenceUrl ?? '' },
    { name: 'TINFOIL_ENCLAVE_URL', value: args.tinfoilEnclaveUrl ?? '' },
    // Omitted when empty so the backend applies its own defaults.
    ...(args.branding ? [{ name: 'BRANDING', value: args.branding }] : []),
  ]
  const serverSecrets = [
    ...email.secrets,
    { name: 'DATABASE_URL', valueFrom: backendSecrets.databaseUrl.arn },
    { name: 'OIDC_CLIENT_SECRET', valueFrom: backendSecrets.oidcClientSecret.arn },
    { name: 'BETTER_AUTH_SECRET', valueFrom: backendSecrets.betterAuthSecret.arn },
    { name: 'SECRETS_ENCRYPTION_KEY', valueFrom: backendSecrets.secretsEncryptionKey.arn },
    { name: 'POWERSYNC_JWT_SECRET', valueFrom: backendSecrets.powersyncJwtSecret.arn },
    { name: 'ANTHROPIC_API_KEY', valueFrom: backendSecrets.anthropicApiKey.arn },
    { name: 'FIREWORKS_API_KEY', valueFrom: backendSecrets.fireworksApiKey.arn },
    { name: 'THUNDERBOLT_INFERENCE_API_KEY', valueFrom: backendSecrets.thunderboltInferenceApiKey.arn },
    { name: 'EXA_API_KEY', valueFrom: backendSecrets.exaApiKey.arn },
    { name: 'TINFOIL_API_KEY', valueFrom: backendSecrets.tinfoilApiKey.arn },
  ]

  const beTaskDef = new aws.ecs.TaskDefinition(`${name}-be-task`, {
    family: `${name}-backend`,
    requiresCompatibilities: ['FARGATE'],
    networkMode: 'awsvpc',
    cpu: '1024',
    memory: '2048',
    executionRoleArn: execRoleArn,
    taskRoleArn,
    containerDefinitions: pulumi.jsonStringify([
      {
        name: 'backend',
        image: args.images.backend,
        essential: true,
        environment: [
          ...serverEnvironment,
          { name: 'PORT', value: '8000' },
          // Cloudflare terminates TLS for preview stacks — trust its CF-Connecting-IP
          // header for rate limiting. Enterprise stacks leave this unset (direct socket IP).
          { name: 'TRUSTED_PROXY', value: args.behindCloudflareProxy ? 'cloudflare' : '1' },
          ...(args.admin.apiUrl ? [{ name: 'ADMIN_API_URL', value: args.admin.apiUrl }] : []),
        ],
        secrets: serverSecrets,
        portMappings: [{ containerPort: 8000 }],
        logConfiguration: logConfig('backend'),
        ...(repositoryCredentials && { repositoryCredentials }),
      },
    ]),
  }, { dependsOn: email.dependencies })

  const beService = new aws.ecs.Service(`${name}-be-svc`, {
    cluster: cluster.arn,
    taskDefinition: beTaskDef.arn,
    desiredCount: 1,
    launchType: 'FARGATE',
    // Backend runs Drizzle migrations on startup before the server listens.
    healthCheckGracePeriodSeconds: 120,
    networkConfiguration: {
      subnets: privateSubnetIds,
      securityGroups: [servicesSgId],
    },
    serviceRegistries: { registryArn: args.discoveryServices['backend'].arn },
    loadBalancers: [
      { targetGroupArn: args.targetGroups.backend.arn, containerName: 'backend', containerPort: 8000 },
    ],
  }, { dependsOn: [args.albListener] })

  // --- Admin server ---
  // Private: no ALB target group, its own security group, and private subnets only.
  const adminTaskDef = new aws.ecs.TaskDefinition(`${name}-admin-task`, {
    family: `${name}-admin`,
    requiresCompatibilities: ['FARGATE'],
    networkMode: 'awsvpc',
    cpu: '512',
    memory: '1024',
    executionRoleArn: execRoleArn,
    taskRoleArn,
    containerDefinitions: pulumi.jsonStringify([
      {
        name: 'admin',
        image: args.images.backend,
        essential: true,
        // The entrypoint's admin mode: no migrations, which the backend applies.
        command: ['admin'],
        environment: [
          ...serverEnvironment,
          { name: 'ADMIN_PORT', value: String(adminPort) },
          // Admins reach it through the operator's own TLS proxy, not the ALB, so it has its own setting.
          { name: 'TRUSTED_PROXY', value: args.admin.trustedProxy },
        ],
        secrets: serverSecrets,
        portMappings: [{ containerPort: adminPort }],
        healthCheck: adminHealthCheck,
        logConfiguration: logConfig('admin'),
        ...(repositoryCredentials && { repositoryCredentials }),
      },
    ]),
  }, { dependsOn: email.dependencies })

  const adminService = new aws.ecs.Service(`${name}-admin-svc`, {
    cluster: cluster.arn,
    taskDefinition: adminTaskDef.arn,
    desiredCount: 1,
    launchType: 'FARGATE',
    networkConfiguration: {
      subnets: privateSubnetIds,
      securityGroups: [args.admin.sgId],
      assignPublicIp: false,
    },
    serviceRegistries: { registryArn: args.discoveryServices['admin'].arn },
  }, { dependsOn: [beService] })

  // --- Frontend ---
  const feTaskDef = new aws.ecs.TaskDefinition(`${name}-fe-task`, {
    family: `${name}-frontend`,
    requiresCompatibilities: ['FARGATE'],
    networkMode: 'awsvpc',
    cpu: '256',
    memory: '512',
    executionRoleArn: execRoleArn,
    taskRoleArn,
    containerDefinitions: pulumi.jsonStringify([
      {
        name: 'frontend',
        image: args.images.frontend,
        essential: true,
        portMappings: [{ containerPort: 8080 }],
        logConfiguration: logConfig('frontend'),
        ...(repositoryCredentials && { repositoryCredentials }),
      },
    ]),
  })

  const feService = new aws.ecs.Service(`${name}-fe-svc`, {
    cluster: cluster.arn,
    taskDefinition: feTaskDef.arn,
    desiredCount: 1,
    launchType: 'FARGATE',
    networkConfiguration: {
      subnets: privateSubnetIds,
      securityGroups: [servicesSgId],
    },
    serviceRegistries: { registryArn: args.discoveryServices['frontend'].arn },
    loadBalancers: [
      { targetGroupArn: args.targetGroups.frontend.arn, containerName: 'frontend', containerPort: 8080 },
    ],
  }, { dependsOn: [args.albListener] })

  // --- Marketing (Astro static site: landing page, blog, docs) ---
  const mkTaskDef = new aws.ecs.TaskDefinition(`${name}-mk-task`, {
    family: `${name}-marketing`,
    requiresCompatibilities: ['FARGATE'],
    networkMode: 'awsvpc',
    cpu: '256',
    memory: '512',
    executionRoleArn: execRoleArn,
    taskRoleArn,
    containerDefinitions: pulumi.jsonStringify([
      {
        name: 'marketing',
        image: args.images.marketing,
        essential: true,
        portMappings: [{ containerPort: 8080 }],
        logConfiguration: logConfig('marketing'),
        ...(repositoryCredentials && { repositoryCredentials }),
      },
    ]),
  })

  const mkService = new aws.ecs.Service(`${name}-mk-svc`, {
    cluster: cluster.arn,
    taskDefinition: mkTaskDef.arn,
    desiredCount: 1,
    launchType: 'FARGATE',
    networkConfiguration: {
      subnets: privateSubnetIds,
      securityGroups: [servicesSgId],
    },
    serviceRegistries: { registryArn: args.discoveryServices['marketing'].arn },
    loadBalancers: [
      { targetGroupArn: args.targetGroups.marketing.arn, containerName: 'marketing', containerPort: 8080 },
    ],
  }, { dependsOn: [args.albListener] })

  return { pgService, psService, kcService, beService, adminService, feService, mkService }
}
