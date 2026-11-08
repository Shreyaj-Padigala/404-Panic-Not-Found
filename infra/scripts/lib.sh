#!/usr/bin/env bash
# Shared helpers. Every operation goes through `docker exec`, so these scripts work on the
# EC2 host and from a laptop with DOCKER_HOST=ssh://ec2-user@<ec2-host>.
set -euo pipefail

COMPUTES=(compute-1 compute-2)

require_compute() {
  case "${1:-}" in
    compute-1|compute-2) ;;
    *) echo "error: expected compute-1 or compute-2, got '${1:-}'" >&2; exit 2 ;;
  esac
}

# api <compute> <METHOD> <path> [json-body]   — calls the job runner inside the container
api() {
  local c=$1 method=$2 path=$3 body=${4:-}
  if [[ $method == GET ]]; then
    docker exec "$c" wget -qO- "http://127.0.0.1:8080$path"
  else
    docker exec "$c" wget -qO- --header='content-type: application/json' \
      --post-data="${body:-{\}}" "http://127.0.0.1:8080$path"
  fi
}
