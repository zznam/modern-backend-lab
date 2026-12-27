#!/usr/bin/env bash
# Exercise the actual Compose mount on a private volume, without publishing a host port.
set -euo pipefail
cd "$(dirname "$0")/.."
project="lab-storage-$$-$RANDOM"
compose=(docker compose -f docker-compose.yml -p "$project")
container=
stop_postgres() {
  if [[ -n "$container" ]]; then
    docker stop "$container" >/dev/null
    container=
  fi
}
cleanup() {
  stop_postgres || true
  "${compose[@]}" down --volumes
}
trap cleanup EXIT

query() {
  docker exec "$container" psql -v ON_ERROR_STOP=1 -U lab_user -d mastery_db -Atc "$1"
}
start_postgres() {
  container=$("${compose[@]}" run -d --rm --no-deps postgres)
  # initdb briefly starts a socket-only server. Wait for the final TCP listener.
  for attempt in {1..60}; do
    if docker exec "$container" pg_isready -q -h 127.0.0.1 -U lab_user -d mastery_db; then return; fi
    if ! docker inspect "$container" >/dev/null 2>&1; then break; fi
    sleep 1
  done
  echo "Compose PostgreSQL failed to start" >&2
  return 1
}

start_postgres
query "CREATE TABLE compose_probe (id integer); INSERT INTO compose_probe VALUES (42)"
stop_postgres
start_postgres
test "$(query 'SELECT id FROM compose_probe')" = 42
echo "Compose PostgreSQL retained the probe after container replacement"
