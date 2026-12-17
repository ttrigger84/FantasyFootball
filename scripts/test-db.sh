#!/usr/bin/env bash
# Run the database tests against a throwaway local Postgres (no Supabase account needed).
# Loads supabase/tests/supabase-stub.sql (stand-in for Supabase auth and roles), then every migration.
set -euo pipefail
cd "$(dirname "$0")/.."
PGBIN=${PGBIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}
PORT=${PGPORT_TEST:-54329}
DIR=$(mktemp -d)
RUN_AS=()
if [ "$(id -u)" = "0" ]; then chown postgres "$DIR"; RUN_AS=(runuser -u postgres --); fi
cleanup() { "${RUN_AS[@]}" "$PGBIN/pg_ctl" -D "$DIR/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$DIR"; }
trap cleanup EXIT
"${RUN_AS[@]}" "$PGBIN/initdb" -D "$DIR/data" -U postgres -A trust >/dev/null
"${RUN_AS[@]}" "$PGBIN/pg_ctl" -D "$DIR/data" -o "-p $PORT -k $DIR -c listen_addresses=127.0.0.1" -l "$DIR/log" -w start >/dev/null
export DATABASE_URL="postgresql://postgres@127.0.0.1:$PORT/postgres"
psql -q -v ON_ERROR_STOP=1 "$DATABASE_URL" -f supabase/tests/supabase-stub.sql
for f in supabase/migrations/*.sql; do psql -q -v ON_ERROR_STOP=1 "$DATABASE_URL" -f "$f"; done
npx vitest run supabase/tests --no-file-parallelism "$@"
