#!/usr/bin/env bash
# One-time setup of the data center host on a fresh Amazon Linux 2023 EC2 instance.
# Run as ec2-user from the copied project:   bash ~/infra/ec2/bootstrap.sh
# Safe to re-run.
set -euo pipefail

INFRA_DIR=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_VERSION=v2.29.7
BUILDX_VERSION=v0.17.1

echo "==> Installing Docker and the CloudWatch Agent"
sudo dnf install -y docker amazon-cloudwatch-agent
sudo systemctl enable --now docker
sudo usermod -aG docker ec2-user   # lets ec2-user (and DOCKER_HOST=ssh://) use docker after re-login

echo "==> Installing Docker Compose ${COMPOSE_VERSION} and Buildx ${BUILDX_VERSION}"
case "$(uname -m)" in
  x86_64)  c_arch=x86_64;  b_arch=amd64 ;;
  aarch64) c_arch=aarch64; b_arch=arm64 ;;
  *) echo "unsupported architecture $(uname -m)" >&2; exit 1 ;;
esac
plugins=/usr/local/lib/docker/cli-plugins
sudo mkdir -p "$plugins"
sudo curl -fsSL -o "$plugins/docker-compose" \
  "https://github.com/docker/compose/releases/download/${COMPOSE_VERSION}/docker-compose-linux-${c_arch}"
sudo curl -fsSL -o "$plugins/docker-buildx" \
  "https://github.com/docker/buildx/releases/download/${BUILDX_VERSION}/buildx-${BUILDX_VERSION}.linux-${b_arch}"
sudo chmod +x "$plugins/docker-compose" "$plugins/docker-buildx"

echo "==> Detecting region from instance metadata"
token=$(curl -fsS -X PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 60')
region=$(curl -fsS -H "X-aws-ec2-metadata-token: $token" http://169.254.169.254/latest/meta-data/placement/region)
echo "    region: $region"
echo "AWS_REGION=$region" > "$INFRA_DIR/.env"   # read by docker compose

echo "==> Configuring and starting the CloudWatch Agent (host metrics)"
sudo cp "$INFRA_DIR/cloudwatch/amazon-cloudwatch-agent.json" /opt/aws/amazon-cloudwatch-agent/etc/amazon-cloudwatch-agent.json
sudo /opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl -a fetch-config -m ec2 -s \
  -c file:/opt/aws/amazon-cloudwatch-agent/etc/amazon-cloudwatch-agent.json

echo "==> Building and starting compute-1, compute-2 and cAdvisor"
cd "$INFRA_DIR"
sudo docker compose -f docker-compose.yml -f docker-compose.aws.yml up -d --build

echo "==> Waiting for health checks"
for _ in $(seq 1 30); do
  h1=$(sudo docker inspect -f '{{.State.Health.Status}}' compute-1 2>/dev/null || true)
  h2=$(sudo docker inspect -f '{{.State.Health.Status}}' compute-2 2>/dev/null || true)
  [[ $h1 == healthy && $h2 == healthy ]] && break
  sleep 2
done
sudo docker ps --format 'table {{.Names}}\t{{.Status}}'
echo
echo "Done. Log out and back in once so 'docker' works without sudo, then run: ~/infra/scripts/status.sh"
