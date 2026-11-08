#!/usr/bin/env bash
# Manage migratable CPU jobs.
#   job.sh list  [compute-N]
#   job.sh add   compute-N <name> <cpu_share 1-100>
#   job.sh stop  compute-N <job-id>
#   job.sh move  <from> <to> <job-id>        # migrate a job between compute resources
source "$(dirname "$0")/lib.sh"
cmd=${1:-}; shift || true
case "$cmd" in
  list)
    for c in "${@:-${COMPUTES[@]}}"; do require_compute "$c"; api "$c" GET /jobs; echo; done ;;
  add)
    require_compute "${1:-}"
    api "$1" POST /jobs "{\"name\":\"$2\",\"cpu_share\":$3}"; echo ;;
  stop)
    require_compute "${1:-}"
    api "$1" POST "/jobs/$2/stop"; echo ;;
  move)
    from=${1:-}; to=${2:-}; id=${3:-}; require_compute "$from"; require_compute "$to"
    job=$(api "$from" GET /jobs | node -e '
      let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
        const j=JSON.parse(s).jobs.find(j=>j.id===process.argv[1]);
        if(!j){console.error("job not found");process.exit(1)}
        console.log(JSON.stringify({id:j.id,name:j.name,cpu_share:j.cpu_share}))})' "$id")
    api "$to" POST /jobs "$job" >/dev/null
    api "$from" POST "/jobs/$id/stop" >/dev/null
    echo "moved $id from $from to $to" ;;
  *) sed -n '2,6p' "$0" >&2; exit 2 ;;
esac
