# Thunderbolt Backend

This is the REST API backend that powers Thunderbolt's AI inference, tool calls, and cloud features.

## Getting Started

### Prerequisites

- [Bun](https://bun.sh/) >= 1.0.0

### Installation

```bash
# Install dependencies
bun install

# Copy environment configuration
cp .env.example .env

# Edit .env with your configuration
```

### Documentation via Swagger

- API documentation is available at `/v1/swagger` when `SWAGGER_ENABLED=true` is set
- All routes are automatically documented with OpenAPI/Swagger
- TypeScript provides inline documentation and type checking

### Development

```bash
# Start development server with hot reload
bun run dev

# Run migrations
bun run db migrate

# Type checking
bun run type-check

# Run Postgres (serves data from .pglite/data)
bun run db:dev
```

Tests have their own scripts at the repository root — see [Testing](#testing).

### Database

The project uses Drizzle with PGLite for development and tests (files in .pglite/data) and Postgres in production.

PowerSync tables that hold default data (settings, models, tasks, prompts) use composite primary keys `(id/key, user_id)` so each user can have their own row with the same default ID. See [composite-primary-keys-and-default-data.md](../docs/internals/architecture/composite-primary-keys-and-default-data.md).

```bash
# Run Postgres via PGLite (serves data from .pglite/data)
bun run db:dev

# Run any drizzle-kit command
bun db <drizzle-kit command>

# Generate a new migration after changing schema.ts
bun db generate

# run migrations
bun db migrate
```

### Production

```bash
# Build the application (bun build bakes NODE_ENV into ./server)
NODE_ENV=production bun run build

# Start production server
bun run start
```

The build passes `--no-compile-autoload-bunfig` so `./server` does not read `bunfig.toml` from where it starts. Its preload would load the instrumentation from disk, where a Bun 1.4 binary cannot resolve `@elysiajs/opentelemetry`. Bun 1.2 ignores the flag.

## Email Templates

Email templates are built with [React Email](https://react.email) and live in `src/emails/`. They're sent via [Resend](https://resend.com).

```bash
# Preview templates in the browser at http://localhost:3000
bun run email
```

Templates are React components that accept typed props and are passed directly to Resend's `react` option — no hosted templates or template IDs needed.

## OpenTelemetry

OpenTelemetry integration is available for distributed tracing and observability. To enable:

1. Set `OTEL_EXPORTER_OTLP_ENDPOINT` in your `.env` file
2. (Optional) Set `OTEL_EXPORTER_OTLP_TOKEN` for authenticated backends

### Supported Backends

- BetterStack
- Jaeger
- Zipkin
- New Relic
- Grafana Cloud
- Any OpenTelemetry-compatible backend

### Example: BetterStack

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=https://your-instance.betterstackdata.com/v1/traces
OTEL_EXPORTER_OTLP_TOKEN=your_betterstack_token
```

### Example: Local Jaeger

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318/v1/traces
```

OpenTelemetry will automatically:

- Collect span data for all requests
- Group lifecycle hooks together
- Measure function execution time
- Instrument HTTP requests/responses
- Collect errors and exceptions

## Testing

Run the suite from the repository root, which owns the sanctioned scripts:

```bash
# Run all backend tests
bun run test:backend

# Watch mode
bun run test:backend:watch

# The segregated WebSocket/Haystack suites (see below)
bun run test:backend:ws
```

`test:backend` is `cd backend && bun test --timeout 5000 --randomize`. Both flags matter. The 5s
per-test timeout is pinned rather than inherited from Bun's default, so a test waiting on an event
that never arrives fails instead of stalling the run; `--randomize` runs tests in random order so
they cannot quietly depend on each other's leftover database state. CI raises the timeout to an
effectively-disabled `3600000` — `bun --timeout 0` hangs async tests — because the 10-minute step
cap is the real ceiling there and PGlite contention makes otherwise-fine tests slow; see the
comment on the backend test step in `.github/workflows/ci.yml`.

`src/proxy/ws-e2e.test.ts`, `src/haystack/routes.test.ts` and `src/org/agent-ws.test.ts` wait on
same-process Bun WebSocket close/message events that Bun drops or delays under load. CI runs
everything else with `--rerun-each 5` and runs these three once through a retry wrapper (`.github/workflows/ci.yml`), so
an intermittent event drop self-heals while a genuine break still fails the job.
`test:backend:ws` is the local equivalent of that isolated run.

To narrow to one file, pass its path from inside `backend/` and keep the timeout:

```bash
cd backend
bun test src/index.test.ts --timeout 5000
bun test --coverage --timeout 5000
```

Initialization (database setup) happens in the `[test] preload` hook configured in
`backend/bunfig.toml`, so it sits outside the per-test timeout and individual tests stay fast.
