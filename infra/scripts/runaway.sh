#!/usr/bin/env bash
# Start/stop a runaway CPU process (`yes`) inside a compute resource. No timeout:
# it keeps running until it is stopped (by recovery, or `runaway.sh stop`).
#   runaway.sh start compute-1
#   runaway.sh stop  compute-1
source "$(dirname "$0")/lib.sh"
action=${1:-}; c=${2:-}; require_compute "$c"
case "$action" in
  start) docker exec -d "$c" sh -c 'exec yes > /dev/null'; echo "runaway 'yes' started on $c" ;;
  stop)  docker exec "$c" pkill -x yes && echo "runaway stopped on $c" || echo "no runaway process on $c" ;;
  *) echo "usage: $0 start|stop compute-1|compute-2" >&2; exit 2 ;;
esac
