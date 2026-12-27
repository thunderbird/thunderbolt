#!/bin/sh

# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

set -e

# `admin` starts the admin server instead of the public API. Only the public API
# prepares the database and applies migrations, so admin mode just waits for it.
MODE="${1:-public}"
case "$MODE" in
  public | admin) ;;
  *)
    echo "Unknown mode '$MODE': expected 'public' (the default) or 'admin'" >&2
    exit 64
    ;;
esac

# Render preview deploys: append the preview URL to allowed CORS origins
if [ "$IS_PULL_REQUEST" = "true" ] && [ -n "$RENDER_EXTERNAL_URL" ]; then
  export CORS_ORIGINS="${CORS_ORIGINS:+${CORS_ORIGINS},}${RENDER_EXTERNAL_URL}"
fi

# When POSTGRES_ADMIN_URL is set (an admin URL on the server's default DB), we
# connect to admin first, ensure the DATABASE_URL database and its PowerSync
# storage DB (`<db>_ps_storage`) exist, then create the `powersync` publication
# PowerSync replicates from. `FOR ALL TABLES` also covers tables created later,
# so it can precede the migrations the server applies when it starts.
# Pulumi previews no longer set it: their backend task's db-init container does this.
#
# Without POSTGRES_ADMIN_URL this is skipped entirely: the target DB is expected
# to exist already.
if [ "$MODE" = public ] && [ -n "$POSTGRES_ADMIN_URL" ]; then
  WAIT_URL="$POSTGRES_ADMIN_URL"
else
  WAIT_URL="$DATABASE_URL"
fi

MAX_RETRIES=30
retries=0
echo "Waiting for database..."
until WAIT_URL="$WAIT_URL" bun -e "import postgres from 'postgres'; const sql = postgres(process.env.WAIT_URL); await sql\`SELECT 1\`; await sql.end(); process.exit(0)"; do
  retries=$((retries + 1))
  if [ "$retries" -ge "$MAX_RETRIES" ]; then
    echo "Database never became ready after $MAX_RETRIES attempts"
    exit 1
  fi
  echo "  database not ready, retrying in 3s... ($retries/$MAX_RETRIES)"
  sleep 3
done
echo "Database server is ready."

if [ "$MODE" = admin ]; then
  echo "Starting admin server..."
  exec bun run src/admin-server.ts
fi

if [ -n "$POSTGRES_ADMIN_URL" ]; then
  echo "Ensuring per-stack databases exist..."
  bun -e "
    import postgres from 'postgres'
    const target = new URL(process.env.DATABASE_URL)
    const dbName = target.pathname.replace(/^\//, '')
    if (!dbName || !/^[a-zA-Z0-9_]+\$/.test(dbName)) {
      console.error('Refusing CREATE DATABASE on invalid name:', dbName)
      process.exit(1)
    }
    const admin = postgres(process.env.POSTGRES_ADMIN_URL)
    for (const name of [dbName, dbName + '_ps_storage']) {
      const r = await admin\`SELECT 1 FROM pg_database WHERE datname = \${name}\`
      if (r.length === 0) {
        console.log('  creating', name)
        await admin.unsafe('CREATE DATABASE \"' + name + '\"')
      } else {
        console.log('  already exists:', name)
      }
    }
    await admin.end()
  "
fi

if [ -n "$POSTGRES_ADMIN_URL" ]; then
  echo "Ensuring PowerSync publication exists..."
  bun -e "
    import postgres from 'postgres'
    const sql = postgres(process.env.DATABASE_URL)
    const r = await sql\`SELECT 1 FROM pg_publication WHERE pubname = 'powersync'\`
    if (r.length === 0) await sql\`CREATE PUBLICATION powersync FOR ALL TABLES\`
    await sql.end()
  "
fi

echo "Starting server..."
exec bun run src/index.ts
