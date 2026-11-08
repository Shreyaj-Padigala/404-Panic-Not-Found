#!/usr/bin/env bash
# Snapshot of both compute resources: live CPU/memory, health, jobs and runaway processes.
source "$(dirname "$0")/lib.sh"
docker stats --no-stream --format 'table {{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}' "${COMPUTES[@]}"
for c in "${COMPUTES[@]}"; do
  echo; echo "== $c ($(docker inspect -f '{{.State.Health.Status}}' "$c"))"
  api "$c" GET /jobs | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s);
    for(const j of r.jobs)console.log(`  job ${j.id.padEnd(24)} share=${String(j.cpu_share).padStart(3)}%${j.baseline?"  (baseline)":""}`);
    console.log(`  total nominal job share: ${r.total_cpu_share}%`)})'
  docker exec "$c" pgrep -x yes >/dev/null && echo "  RUNAWAY PROCESS: yes" || true
done
