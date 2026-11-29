#!/usr/bin/env bash
# Real-backend E2E stack: PostgreSQL 17, the Django backend (docker-compose dev image) and Mailpit.
#   stack.sh up [trusted-proxy-count]    build, start, migrate and wait until healthy
#   stack.sh trust <count>               recreate the backend with DJANGO_TRUSTED_PROXY_COUNT=<count>
#   stack.sh manage <args...>            run a management command in the backend container
#   stack.sh logs | down
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../../.." && pwd)"
keys="$here/.keys.env"   # generated per stack, gitignored

compose() {
  docker compose --project-directory "$root" -p aems-e2e --env-file "$here/e2e.env" \
    -f "$root/docker-compose.yml" -f "$here/compose.e2e.yml" "$@"
}

load_keys() {
  if [ ! -f "$keys" ]; then
    {
      echo "E2E_DJANGO_SECRET_KEY=$(python3 -c 'import secrets; print(secrets.token_urlsafe(50))')"
      echo "E2E_DJANGO_JWT_SIGNING_KEY=$(python3 -c 'import secrets; print(secrets.token_urlsafe(50))')"
    } > "$keys"
  fi
  set -a; . "$keys"; set +a
}

wait_ready() {
  for _ in $(seq 1 90); do
    if curl -fsS -o /dev/null -H "Host: localhost" http://127.0.0.1:18000/health/ready/; then return 0; fi
    sleep 1
  done
  compose logs backend | tail -50; return 1
}

case "${1:-}" in
  up)
    load_keys
    export E2E_TRUSTED_PROXY_COUNT="${2:-0}"
    compose up -d ${E2E_NO_BUILD:+--no-build} --wait db mailpit
    [ -n "${E2E_NO_BUILD:-}" ] || compose build backend
    compose up -d ${E2E_NO_BUILD:+--no-build} backend
    compose exec -T \
      -e DATABASE_URL="postgres://aems_owner:e2e-only-owner-password@db:5432/aems" \
      backend python manage.py migrate --noinput
    wait_ready
    echo "E2E stack ready (DJANGO_TRUSTED_PROXY_COUNT=$E2E_TRUSTED_PROXY_COUNT)"
    ;;
  trust)
    load_keys
    export E2E_TRUSTED_PROXY_COUNT="${2:?count}"
    compose up -d --no-deps --force-recreate backend
    wait_ready
    echo "Backend recreated (DJANGO_TRUSTED_PROXY_COUNT=$E2E_TRUSTED_PROXY_COUNT)"
    ;;
  manage)
    load_keys; shift
    # Pass through only the variables Django's createsuperuser reads, when the caller sets them.
    passthrough=()
    for var in DJANGO_SUPERUSER_PASSWORD DJANGO_SUPERUSER_FULL_NAME; do
      [ -n "${!var:-}" ] && passthrough+=(-e "$var")
    done
    compose exec -T "${passthrough[@]}" backend python manage.py "$@"
    ;;
  logs) load_keys; compose logs --no-color backend ;;
  down) load_keys; compose down -v --remove-orphans; rm -f "$keys" ;;
  *) echo "usage: $0 up [count] | trust <count> | manage <args...> | logs | down" >&2; exit 2 ;;
esac
