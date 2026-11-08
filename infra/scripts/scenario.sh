#!/usr/bin/env bash
# Reproducible demo scenarios.
#   scenario.sh runaway         compute-1 runaway `yes` process (~100 % CPU)    -> kill process
#   scenario.sh rebalanceable   compute-1 ~95 %, compute-2 ~18 % (jobs)        -> rebalance fixes it
#   scenario.sh unbalanceable   compute-1 ~95 %, compute-2 ~87 % (jobs)        -> no valid split, admin emailed
#   scenario.sh reset           remove all non-baseline jobs and runaway processes
# Shares are nominal; measured CPU is typically within ~1-2 % of them.
source "$(dirname "$0")/lib.sh"
here=$(dirname "$0")

reset() {
  for c in "${COMPUTES[@]}"; do
    docker exec "$c" pkill -x yes 2>/dev/null || true
    for id in $(api "$c" GET /jobs | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>
        JSON.parse(s).jobs.filter(j=>!j.baseline).forEach(j=>console.log(j.id)))'); do
      api "$c" POST "/jobs/$id/stop" >/dev/null
    done
  done
  echo "reset: baseline jobs only"
}

overload_compute1() {
  for n in render-batch-a render-batch-b render-batch-c; do bash "$here/job.sh" add compute-1 "$n" 25 >/dev/null; done
}

case "${1:-}" in
  runaway)       reset; bash "$here/runaway.sh" start compute-1 ;;
  rebalanceable) reset; overload_compute1; echo "compute-1 overloaded with migratable jobs; compute-2 has headroom" ;;
  unbalanceable) reset; overload_compute1
                 for n in etl-batch-a etl-batch-b etl-batch-c; do bash "$here/job.sh" add compute-2 "$n" 23 >/dev/null; done
                 echo "both compute resources loaded; combined load cannot fit under 90 % each" ;;
  reset)         reset ;;
  *) sed -n '2,7p' "$0" >&2; exit 2 ;;
esac
