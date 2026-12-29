#!/usr/bin/env bash
# Production helper. Run from the project folder on the production server.
#   bash production/prod.sh env          make .env.prod, taking the database login and JWT secret from Zuvy's file
#   bash production/prod.sh sql <file>   run one SQL file on the production database
# Secrets are never printed. Zuvy's file is only read.
set -euo pipefail

ZUVY_ENV=${ZUVY_ENV:-$HOME/zuvy-prod/.env}

# Value of KEY in a dotenv file: the last one wins; spaces around "=", quotes and a comment after them are dropped.
value() {
  sed -nE "s/^[[:space:]]*(export[[:space:]]+)?$1[[:space:]]*=[[:space:]]*//p" "$2" | tail -n 1 |
    sed -E $'s/[ \t\r]+$//' | sed -E "s/^\"(.*)\"[[:space:]]*(#.*)?\$/\\1/; s/^'(.*)'[[:space:]]*(#.*)?\$/\\1/"
}

make_env() {
  [ -r "$ZUVY_ENV" ] || { echo "Cannot read $ZUVY_ENV"; exit 1; }
  [ ! -e .env.prod ] || { echo ".env.prod already exists; left as it is."; exit 1; }
  umask 077
  grep -vE '^(DB_HOST|DB_NAME|DB_USER|DB_PASS|JWT_SECRET_KEY)=' .env.prod.example > .env.prod
  for key in DB_HOST DB_NAME DB_USER DB_PASS JWT_SECRET_KEY; do
    v=$(value "$key" "$ZUVY_ENV")
    # Without quotes, "#" may be part of the value or start a comment; do not guess.
    if grep -qE "^[[:space:]]*(export[[:space:]]+)?$key[[:space:]]*=[[:space:]]*[^\"'[:space:]][^#]*#" "$ZUVY_ENV"; then v="'"; fi
    case $v in
      '') echo "$key: NOT FOUND in $ZUVY_ENV, add it to .env.prod by hand" ;;
      *"'"*) echo "$key: contains a quote mark or a #, add it to .env.prod by hand" ;;
      # Single quotes: Docker Compose would otherwise read a "$" in a password as a variable.
      *) printf "%s='%s'\n" "$key" "$v" >> .env.prod; echo "$key: copied" ;;
    esac
  done
  echo "Now fill in the empty lines:  nano .env.prod"
}

run_sql() {
  local file=${1:?which SQL file?}
  [ -r .env.prod ] || { echo "No .env.prod yet. First: bash production/prod.sh env"; exit 1; }
  command -v psql >/dev/null || { echo "psql is not installed: sudo apt install -y postgresql-client"; exit 1; }
  PGHOST=$(value DB_HOST .env.prod) PGDATABASE=$(value DB_NAME .env.prod) \
  PGUSER=$(value DB_USER .env.prod) PGPASSWORD=$(value DB_PASS .env.prod) \
  PGPORT=${PGPORT:-5432} PGSSLMODE=${PGSSLMODE:-require} PGCONNECT_TIMEOUT=15 \
    psql -X -P pager=off -v ON_ERROR_STOP=1 -f "$file"
}

case ${1:-} in
  env) make_env ;;
  sql) run_sql "${2:-}" ;;
  *) sed -n '2,5p' "$0"; exit 1 ;;
esac
