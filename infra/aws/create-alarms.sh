#!/usr/bin/env bash
# Creates the CloudWatch alarms used as investigation evidence (CloudWatch MCP reads them).
# Detection itself is done by the agent runtime's fast poller; these alarms have no actions.
# Run in AWS CloudShell (or anywhere with the AWS CLI configured):   bash create-alarms.sh
# Optional: REGION=us-east-1 bash create-alarms.sh
set -euo pipefail
REGION=${REGION:-${AWS_REGION:-us-east-1}}
NS=PanicNotFound/Compute

for c in compute-1 compute-2; do
  # CPU > 90 % for 30 s (3 x 10 s high-resolution periods)
  aws cloudwatch put-metric-alarm --region "$REGION" \
    --alarm-name "panic-${c}-cpu-high" \
    --alarm-description "${c}: CPU above 90% for 30 seconds" \
    --namespace "$NS" --metric-name CPUUtilization --dimensions Name=ComputeResource,Value="$c" \
    --statistic Average --period 10 --evaluation-periods 3 --datapoints-to-alarm 3 \
    --threshold 90 --comparison-operator GreaterThanThreshold --treat-missing-data missing

  # Memory > 85 % for 30 s
  aws cloudwatch put-metric-alarm --region "$REGION" \
    --alarm-name "panic-${c}-memory-high" \
    --alarm-description "${c}: memory above 85% for 30 seconds" \
    --namespace "$NS" --metric-name MemoryUtilization --dimensions Name=ComputeResource,Value="$c" \
    --statistic Average --period 10 --evaluation-periods 3 --datapoints-to-alarm 3 \
    --threshold 85 --comparison-operator GreaterThanThreshold --treat-missing-data missing

  # Available storage < 15 %
  aws cloudwatch put-metric-alarm --region "$REGION" \
    --alarm-name "panic-${c}-disk-low" \
    --alarm-description "${c}: available storage below 15%" \
    --namespace "$NS" --metric-name DiskAvailablePercent --dimensions Name=ComputeResource,Value="$c" \
    --statistic Average --period 60 --evaluation-periods 1 \
    --threshold 15 --comparison-operator LessThanThreshold --treat-missing-data missing

  echo "alarms created for $c"
done
aws cloudwatch describe-alarms --region "$REGION" --alarm-name-prefix panic- \
  --query 'MetricAlarms[].[AlarmName,StateValue]' --output table
