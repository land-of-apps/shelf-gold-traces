#!/usr/bin/env bash
# Rebuilds the appmap-base and appmap-head branches for this case in ./repo and runs
# the gold trace comparison. With RECORD=1 it also installs, re-records and blesses.
set -euo pipefail
cd "$(dirname "$0")"

UPSTREAM="https://github.com/Shelf-nu/shelf.nu"
BASE="04d6aeb54d3186663a5a990a84823af01254807b"   # 25afcc4ae^, the commit before the change
HEAD="25afcc4ae2a47591852093d052cd2eeecc6b2565"   # the change under review
GOLD_DIR="apps/webapp/gold_traces"   # relative to the repository root
PKG_DIR="apps/webapp"                # where the record command runs

SKILLS="${SKILLS:-$PWD/../../skills}"
if [ ! -d "$SKILLS/appmap-review" ]; then
  git clone --depth 1 https://github.com/getappmap/skills "$SKILLS"
fi
APPMAP="${APPMAP:-$HOME/.appmap/bin/appmap}"
if ! command -v "$APPMAP" >/dev/null 2>&1 && ! command -v appmap >/dev/null 2>&1; then
  echo "AppMap CLI not found. Install the AppMap IDE extension (it installs ~/.appmap/bin/appmap)" >&2
  echo "or put 'appmap' on PATH, then run again." >&2
  exit 1
fi

if [ ! -d repo/.git ]; then
  git clone --filter=blob:none "$UPSTREAM" repo
fi
cd repo

apply() {  # branch  upstream-sha  files-subdir
  git checkout -q -B "$1" "$2"
  cp -R "../files/$3/." .
  git add -A
  git -c user.name=goldtrace -c user.email=goldtrace@example.invalid commit -q -m "appmap: recording config and gold traces on $3"
}
apply appmap-base "$BASE" base
apply appmap-head "$HEAD" head

if [ "${RECORD:-0}" = "1" ]; then
  # Re-recording needs Node 22, pnpm 9 (corepack), and a PostgreSQL 16 database with the
  # Prisma migrations applied and the pg_trgm and uuid-ossp extensions created. The
  # manifest's record_env names the database (TEST_DATABASE_URL) and routes the client
  # through the pg driver adapter (DATABASE_DRIVER_ADAPTER=pg). Override the URL here if
  # your database is elsewhere. README.md, stage 2, has the exact database setup used.
  export TEST_DATABASE_URL="${TEST_DATABASE_URL:-postgres://postgres@127.0.0.1:54329/shelf_test}"
  corepack enable >/dev/null 2>&1 || true
  for b in appmap-base appmap-head; do
    git checkout -q "$b"
    pnpm install --frozen-lockfile
    pnpm --filter @shelf/database run db:generate >/dev/null
    ( cd packages/database && DATABASE_URL="$TEST_DATABASE_URL" DIRECT_URL="$TEST_DATABASE_URL" npx prisma migrate deploy >/dev/null )
    node "$SKILLS/appmap-gold-traces/assets/manage.mjs" check  --dir "$GOLD_DIR" --record
    node "$SKILLS/appmap-gold-traces/assets/manage.mjs" update --dir "$GOLD_DIR"
    git add -A
    git -c user.name=goldtrace -c user.email=goldtrace@example.invalid commit -q -m "appmap: re-recorded gold traces on $b" || true
  done
fi

git checkout -q appmap-head
node "$SKILLS/appmap-review/assets/review.mjs" compare --base appmap-base --head appmap-head --dir "$GOLD_DIR"
echo
echo "Interpret the compare output with skills/appmap-review/SKILL.md. The review that was written from it is ../REVIEW.md."
