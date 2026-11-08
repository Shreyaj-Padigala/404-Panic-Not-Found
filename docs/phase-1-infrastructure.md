# Phase 1 — AWS Infrastructure & Monitoring

**Goal:** one EC2 instance running the two compute resources (`compute-1`, `compute-2`) with
real, reproducible workloads; real metrics in CloudWatch; container logs in CloudWatch Logs;
and your laptop able to control Docker on the instance over SSH.

Time: ~30 minutes. Cost: a `t3.medium` is about **$0.04/hour** — stop it when you're not using it.

---

## What gets deployed

```
EC2 (Amazon Linux 2023, t3.medium: 2 vCPU / 4 GiB)
├── compute-1   1 vCPU / 1 GiB  job runner + baseline jobs (~20 % CPU)
├── compute-2   1 vCPU / 1 GiB  job runner + baseline jobs (~18 % CPU)
├── cadvisor    live container stats on 127.0.0.1:8081 (SSH tunnel only)
└── CloudWatch Agent (host CPU / memory / disk / network)
```

| Data | Where it goes |
|---|---|
| Container CPU %, memory %, disk available %, running jobs (read from each container's cgroup, every 5 s, high-resolution) | CloudWatch Metrics → namespace `PanicNotFound/Compute`, dimension `ComputeResource` |
| Host CPU / memory / disk / network (every 10 s) | CloudWatch Metrics → namespace `PanicNotFound/Host` |
| Container logs (job runner + every job, JSON lines) | CloudWatch Logs → log group `/panic-not-found/compute`, streams `compute-1`, `compute-2` |
| CPU / memory / disk alarms | CloudWatch Alarms `panic-compute-N-*` (evidence only, no actions) |

**No inbound ports are opened except SSH from your IP.** The job APIs and cAdvisor are bound to
`127.0.0.1` on the instance.

---

## Step 1 — Pick a region

Use **us-east-1 (N. Virginia)** unless you have a reason not to. Make sure the region selector
(top-right of the AWS console) shows it for every step below.

## Step 2 — Create the instance role (IAM)

1. AWS Console → **IAM** → **Roles** → **Create role**.
2. Trusted entity: **AWS service**, use case **EC2** → Next.
3. Attach policy **`CloudWatchAgentServerPolicy`** → Next.
   (It allows publishing metrics and writing logs — nothing else.)
4. Role name: **`PanicNotFound-EC2-Role`** → Create role.

## Step 3 — Launch the EC2 instance

AWS Console → **EC2** → **Launch instance**:

| Setting | Value |
|---|---|
| Name | `panic-dc-host` |
| AMI | **Amazon Linux 2023** (64-bit **x86**) |
| Instance type | **t3.medium** |
| Key pair | **Create new key pair** → name `panic-dc-key`, RSA, `.pem` → it downloads; keep it safe |
| Network settings → Firewall | Create security group, **Allow SSH traffic from: My IP**. Leave HTTP/HTTPS unchecked. |
| Storage | **20 GiB gp3** |
| Advanced details → IAM instance profile | **PanicNotFound-EC2-Role** |
| Advanced details → Metadata version | **V2 only (token required)** |
| Advanced details → Metadata response hop limit | **2** (required so the containers can use the instance role) |

Click **Launch instance**, then open the instance and copy its **Public IPv4 address**.

> t3 instances run in "unlimited" credit mode by default, so sustained 100 % CPU during demos
> works; it can add a few cents per hour while the CPU is pegged.

## Step 4 — Copy the project and run the bootstrap

On your laptop, from the root of this repository (macOS/Linux terminal, or PowerShell on Windows):

```bash
chmod 400 ~/Downloads/panic-dc-key.pem
```

```bash
scp -i ~/Downloads/panic-dc-key.pem -r infra ec2-user@<PUBLIC_IP>:~/
```

```bash
ssh -i ~/Downloads/panic-dc-key.pem ec2-user@<PUBLIC_IP> 'bash ~/infra/ec2/bootstrap.sh'
```

The bootstrap installs Docker, Docker Compose, the CloudWatch Agent, starts the agent and
builds/starts `compute-1`, `compute-2` and `cadvisor`. It ends by printing the containers,
which should both show `(healthy)`.

## Step 5 — Set up laptop access (used by every later phase)

Add this to `~/.ssh/config` on your laptop:

```
Host panic-dc
  HostName <PUBLIC_IP>
  User ec2-user
  IdentityFile ~/Downloads/panic-dc-key.pem
  LocalForward 8081 127.0.0.1:8081
```

Then confirm Docker works remotely (needs the Docker CLI on your laptop, e.g. Docker Desktop):

```bash
DOCKER_HOST=ssh://panic-dc docker ps
```

You should see `compute-1`, `compute-2` and `cadvisor`. Every script in `infra/scripts/`
works from the laptop the same way, e.g. `DOCKER_HOST=ssh://panic-dc infra/scripts/status.sh`.

> The public IP changes if you stop/start the instance — update `HostName` when that happens
> (or attach an Elastic IP).

## Step 6 — Create the CloudWatch alarms

AWS Console → click the **CloudShell** icon (top bar) → **Actions → Upload file** →
upload `infra/aws/create-alarms.sh` → run:

```bash
bash create-alarms.sh
```

It prints a table of six `panic-compute-*` alarms (they show `INSUFFICIENT_DATA` for a minute,
then `OK`).

## Step 7 — Verify the telemetry

1. **CloudWatch → Metrics → All metrics → `PanicNotFound/Compute` → ComputeResource** —
   `CPUUtilization` for both compute resources (~20 %). Set the graph period to 10 seconds.
2. **CloudWatch → Metrics → `PanicNotFound/Host`** — host CPU, memory, disk.
3. **CloudWatch → Log groups → `/panic-not-found/compute`** — streams `compute-1`, `compute-2`
   with JSON job logs.
4. cAdvisor (while `ssh panic-dc` is connected): open <http://localhost:8081/docker/>.

## Step 8 — Run the demo scenarios

Run on the instance (`ssh panic-dc`, then `cd ~/infra/scripts`) or from your laptop with
`DOCKER_HOST=ssh://panic-dc`:

| Command | Effect (measured) | Later handled by |
|---|---|---|
| `./scenario.sh runaway` | `yes` process on compute-1 → **~100 %** CPU, runs until stopped | technician assigned → process killed |
| `./scenario.sh rebalanceable` | compute-1 **~95 %**, compute-2 **~19 %** (migratable jobs) | technician assigned → Nemotron moves jobs |
| `./scenario.sh unbalanceable` | compute-1 **~95 %**, compute-2 **~87 %** | no valid ≤ 90 % split → admin emailed |
| `./scenario.sh reset` | back to baseline (~20 % / ~18 %) | — |
| `./status.sh` | CPU, memory, health, jobs, runaway process | — |
| `./job.sh move compute-1 compute-2 render-batch-a` | manually migrate one job | (what the recovery API will do) |

After ~30 s of `runaway`, the `panic-compute-1-cpu-high` alarm switches to **ALARM** in the
CloudWatch console. Run `./scenario.sh reset` afterwards.

## Step 9 — Stop the instance when you're done

EC2 → select `panic-dc-host` → **Instance state → Stop**. Start it again before working;
containers restart automatically.

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| Container logs show `cloudwatch publish failed ... CredentialsProviderError` | Metadata hop limit is 1. EC2 → instance → **Actions → Instance settings → Modify instance metadata options** → hop limit **2**, then `cd ~/infra && docker compose -f docker-compose.yml -f docker-compose.aws.yml restart compute-1 compute-2`. |
| `docker compose up` fails with an `awslogs` error | The instance role is missing. EC2 → instance → **Actions → Security → Modify IAM role** → `PanicNotFound-EC2-Role`. |
| `permission denied ... docker.sock` | Log out and back in once after bootstrap (docker group membership). |
| `./scenario.sh: Permission denied` or `set: pipefail: invalid option` (files copied from Windows) | On the instance: `sed -i 's/\r$//' ~/infra/*/*.sh && chmod +x ~/infra/*/*.sh` |
| SSH times out | Your IP changed. EC2 → Security groups → edit the SSH rule → **My IP**. |

## What was verified before handoff

Tested locally in Docker: container build, health checks, job API (list/add/stop/move),
cgroup CPU measurement (matches `docker stats` within ~1 %), all four scenarios at the CPU levels
in the table above, and the CloudWatch publisher failing gracefully without credentials.
**Not testable outside AWS:** the actual CloudWatch publishing, `awslogs` shipping, the CloudWatch
Agent, the alarms, and cAdvisor (the dev sandbox's Docker storage driver isn't supported by
cAdvisor; EC2's default is). Steps 6–7 are where those get confirmed.
