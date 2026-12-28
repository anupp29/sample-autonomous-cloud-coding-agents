# ABCA Local Setup, Ollama Runtime & GitHub Issue Webhook Guide

Plain-English guide to running **ABCA (Autonomous Background Coding Agents)** completely locally using **Ollama**, the **AWS Emulator**, **Docker**, and **GitHub Issue Webhooks** — with every modified/added file explained, easy setup steps, exact execution order, and common fixes.

---

## 1. How It Works (Plain English)

Think of the local setup as **4 simple building blocks** working together on your machine instead of AWS cloud services:

1. **GitHub Issue / Comment (`@bgagent` or `bgagent` label)**
   You open a GitHub issue (with `@bgagent` in the title/body or the `bgagent` label) or comment `@bgagent ...` on an issue/PR. GitHub sends a signed HTTP `POST` webhook over an HTTPS tunnel to your laptop (`127.0.0.1:3000`).
2. **Real ABCA Webhook Handler ([`cdk/src/handlers/github-issue-webhook.ts`](./cdk/src/handlers/github-issue-webhook.ts))**
   Checks GitHub's HMAC-SHA256 signature against Secrets Manager, prevents bot/duplicate loops in DynamoDB, extracts the repo + issue/PR + prompt, and calls the real ABCA `createTaskCore` function to save the task (`SUBMITTED`) in DynamoDB.
3. **Local Orchestrator & AWS Emulator ([`cdk/scripts/local-webhook-server.ts`](./cdk/scripts/local-webhook-server.ts))**
   Replaces API Gateway, ECS/AgentCore, and DynamoDB/Secrets Manager in AWS:
   - AWS Emulator (`127.0.0.1:27500`) stores tasks, events, repos, webhooks, dedup keys, and secrets locally.
   - The bridge runs ABCA's real `orchestrator.ts` + `preflight.ts` checks, admits the task, and runs `docker run bgagent-local`.
4. **Docker Agent Container + Windows Ollama (`qwen3:8b`)**
   Inside Docker (`bgagent-local`), the Python agent clones your repo, creates a branch, calls your Windows Ollama server (`http://host.docker.internal:11434`) through the Claude Code CLI (`ANTHROPIC_BASE_URL`), edits files, runs `git commit`, pushes the branch, and opens a GitHub Pull Request.

```text
GitHub Issue / Comment (@bgagent or `bgagent` label)
   │  HTTPS Webhook (X-Hub-Signature-256 + JSON payload)
   ▼
SSH Tunnel (localhost.run) ──► http://127.0.0.1:3000/v1/github/issues/webhook
   │
   ▼
local-webhook-server.ts ──► github-issue-webhook.ts ──► createTaskCore()
   │                                                          │
   │                                             writes task & events to AWS Emulator (DynamoDB)
   ▼
orchestrateLocalTask() ──► preflight checks ──► docker run bgagent-local
                                                       │
                                                       ├──► Windows Ollama (11434, qwen3:8b)
                                                       └──► git push + gh pr create ──► GitHub PR
```

---

## 2. Workspace Locations (Important!)

There are **two folders** involved on this machine:

| Purpose | Path | Notes |
| :--- | :--- | :--- |
| **Real Git Repo (WSL2 — run commands here)** | `/home/hp/abca` (Windows UNC: `\\wsl.localhost\Ubuntu\home\hp\abca`) | Cloned from `aws-samples/sample-autonomous-cloud-coding-agents`, branch `local/ollama-support`. Has `node_modules/`, `mise`, Docker access, and `.git`. |
| **Windows Reference Copy** | `E:\abca\sample-autonomous-cloud-coding-agents-main` | Plain extracted Windows folder (no `.git`). Keep synced if editing from Windows. |
| **Ollama Models Storage** | `E:\ollama` | Stores pulled GGUF weights outside `C:\` so system disk stays free. |

> Always run `mise`, `./agent/run.sh`, and `./cdk/scripts/local-webhook-up.sh` from **`~/abca` inside WSL2 Ubuntu**.

---

## 3. Complete List of Edited & Added Files

### Part A — Local Ollama Support (`agent/`, commit `1c4cd956`)

| File | Role & What Changed |
| :--- | :--- |
| [`agent/src/config.py`](./agent/src/config.py) | Supports `ANTHROPIC_BASE_URL`, `OLLAMA_MODEL`, and `ANTHROPIC_MODEL`; makes `AWS_REGION` optional (defaults to `local`) instead of forcing Bedrock model IDs. |
| [`agent/src/runner.py`](./agent/src/runner.py) | When `ANTHROPIC_BASE_URL` is set, sets `CLAUDE_CODE_USE_BEDROCK=0`, passes `ANTHROPIC_BASE_URL` cleanly, and defaults `ANTHROPIC_AUTH_TOKEN="ollama"` so Claude Code CLI talks to Ollama's Anthropic-compatible `/v1/messages` API. |
| [`agent/run.sh`](./agent/run.sh) | Adds `--ollama <model>` flag and `OLLAMA_MODEL` / `ANTHROPIC_BASE_URL` support for standalone Docker CLI runs, rewrites `localhost`/`127.0.0.1` to `host.docker.internal`, and sets `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`. |
| [`agent/tests/test_config.py`](./agent/tests/test_config.py) | Unit tests for custom `ANTHROPIC_BASE_URL` / `OLLAMA_MODEL` config resolution. |
| [`agent/tests/test_runner.py`](./agent/tests/test_runner.py) | Unit tests verifying Bedrock env flags are disabled when pointing at Ollama. |
| [`agent/README.md`](./agent/README.md) | Documents local `--ollama` CLI usage. |

### Part B — GitHub Issue Trigger & Local Bridge (`cdk/`, commit `84bf63a1` + latest changes)

| File | Role & What Changed |
| :--- | :--- |
| [`cdk/src/handlers/github-issue-webhook.ts`](./cdk/src/handlers/github-issue-webhook.ts) | **New single-file ABCA trigger handler.** Verifies `X-Hub-Signature-256` via Secrets Manager (`verifyGitHubRequest`), handles `ping`, parses `issues` (`opened`/`reopened`/`labeled`) and `issue_comment` (`created`) using `parseCommentTrigger` and `hasHelpLabel`, deduplicates in DynamoDB, and calls `createTaskCore` directly. |
| [`cdk/test/handlers/github-issue-webhook.test.ts`](./cdk/test/handlers/github-issue-webhook.test.ts) | **New Jest unit tests** covering trigger normalization, signature checks, `ping`/skip paths, dedup hits, dedup rollback on failure, and `createTaskCore` delegation. |
| [`cdk/scripts/local-webhook-server.ts`](./cdk/scripts/local-webhook-server.ts) | **Local HTTP + Orchestrator + Docker bridge (`127.0.0.1:3000`).** Creates DynamoDB tables + secrets in the AWS Emulator, seeds `LOCAL_REPOS`, calls `github-issue-webhook.ts` on `POST /v1/github/issues/webhook` and `/v1/github/trigger`, supports `/v1/webhooks/tasks` and `/v1/tasks/*`, runs `orchestrator.ts` + `preflight.ts`, launches `docker run bgagent-local` with line-buffered logs, and updates final task status / drains queue. |
| [`cdk/scripts/local-webhook-up.sh`](./cdk/scripts/local-webhook-up.sh) | **One-command startup script.** Checks `GITHUB_TOKEN`, starts AWS Emulator if stopped, builds `bgagent-local` Docker image if missing, exports emulator TLS/endpoint env vars, and launches `local-webhook-server.ts`. |

---

## 4. One-Time Prerequisites & Easy Setup

1. **Docker Desktop (Windows) with WSL2 Integration Enabled:**
   Docker Desktop → **Settings → Resources → WSL Integration** → enable **Ubuntu**.
2. **Ollama (Windows) with `qwen3:8b` pulled:**
   ```powershell
   $env:OLLAMA_MODELS = "E:\ollama"
   ollama pull qwen3:8b
   ```
3. **GitHub Personal Access Token (`GITHUB_TOKEN`):**
   - Needs read/write access to **Contents**, **Issues**, **Pull requests** (and **Workflows** if tasks will edit `.github/workflows/*`) on your target repo (e.g. `anupp29/beep-task`).
4. **ABCA Dependencies Installed in WSL2 (`~/abca`):**
   If not already installed in your checkout:
   ```bash
   cd ~/abca
   mise run install
   ```

---

## 5. Step-by-Step Execution Guide

Open **3 terminals** and run them in this exact order:

### Step 1 — Terminal 1 (Windows PowerShell): Start Tuned Ollama
Wait until Ollama is listening on `0.0.0.0:11434` (these settings fit `qwen3:8b` cleanly on 6 GB VRAM):

```powershell
Stop-Process -Name "ollama*" -Force -ErrorAction SilentlyContinue
$env:OLLAMA_MODELS = "E:\ollama"
$env:OLLAMA_HOST = "0.0.0.0:11434"
$env:OLLAMA_CONTEXT_LENGTH = "16384"
$env:OLLAMA_FLASH_ATTENTION = "1"
$env:OLLAMA_KV_CACHE_TYPE = "q4_0"
ollama serve
```

### Step 2 — Terminal 2 (WSL2 Ubuntu): Start AWS Emulator + Local Webhook Server
Pick a fixed secret string once (or let it auto-generate) so GitHub's webhook secret stays consistent across restarts:

```bash
cd ~/abca
export GITHUB_TOKEN="your_github_pat_here"
export LOCAL_REPOS="anupp29/beep-task"
export GITHUB_WEBHOOK_SECRET="my-abca-local-secret-123"

./cdk/scripts/local-webhook-up.sh
```

Wait until you see the ready banner:

```text
=== ABCA Local Webhook & Orchestrator Bridge Ready ===
  Server:         http://127.0.0.1:3000
  AWS Emulator:   https://127.0.0.1:27500
  Onboarded Repo: anupp29/beep-task
  Model / Turns:  qwen3:8b (MAX_TURNS=15) via http://host.docker.internal:11434
  GitHub Trigger: http://127.0.0.1:3000/v1/github/issues/webhook (alias: /v1/github/trigger, label='bgagent' or @bgagent)
  Webhook ID:     <webhook_id>
  Webhook Secret: my-abca-local-secret-123
```

### Step 3 — Terminal 3 (WSL2 or PowerShell): Expose Port `3000` via HTTPS Tunnel
```bash
ssh -R 80:127.0.0.1:3000 nokey@localhost.run
```
Copy the `https://<random-id>.lhr.life` URL printed by the tunnel.

### Step 4 — Configure GitHub Webhook (Once per Repo or Org)
In GitHub: **Repo → Settings → Webhooks → Add webhook** (or **Edit**):

- **Payload URL:** `https://<your-tunnel-domain>/v1/github/issues/webhook` *(or `/v1/github/trigger`)*
- **Content type:** `application/json`
- **Secret:** `my-abca-local-secret-123` *(exact match to `GITHUB_WEBHOOK_SECRET` in Step 2)*
- **SSL verification:** Enable SSL verification
- **Which events:** **Let me select individual events** → check **Issues** and **Issue comments**
- **Active:** checked → **Add webhook / Update webhook**

Verify GitHub's `ping` delivery gets a green `200 {"ok":true,"ping":true}`.

### Step 5 — Trigger an Autonomous Task
Either:
- **Open a GitHub issue** with `@bgagent` in the title/body, or attach the **`bgagent`** label, **or**
- **Comment `@bgagent <clear instruction>`** on an existing issue or PR.

Watch **Terminal 2** to see task creation, container execution, and the opened GitHub PR URL!

---

## 6. Quick Reference: Endpoints & Environment Variables

### HTTP Endpoints on `http://127.0.0.1:3000`

| Method & Path | Access | Purpose |
| :--- | :--- | :--- |
| `POST /v1/github/issues/webhook` | Public via tunnel (HMAC-verified) | Primary GitHub `issues` / `issue_comment` webhook receiver |
| `POST /v1/github/trigger` | Public via tunnel (HMAC-verified) | Alias to the same GitHub issue webhook handler |
| `POST /v1/webhooks/tasks` | HMAC (`X-Webhook-Id` + `X-Webhook-Signature`) | Generic signed webhook trigger |
| `GET /health` | Local loopback | Shows onboarded repos, active model, and running containers |
| `GET /v1/tasks` | Local loopback only | Lists tasks in DynamoDB |
| `GET /v1/tasks/{task_id}` | Local loopback only | Inspects single task status & `pr_url` |
| `GET /v1/tasks/{task_id}/events` | Local loopback only | Lists emitted progress events |
| `POST /v1/tasks/{task_id}/cancel` | Local loopback only | Cancels task and runs `docker rm -f` on its container |

### Optional Environment Overrides (Terminal 2)

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `GITHUB_TOKEN` | *(required)* | PAT used inside the agent container to clone, push, and create PRs |
| `GITHUB_WEBHOOK_SECRET` | Auto-generated random hex | Fixed HMAC signing secret so you don't update GitHub after restarts |
| `LOCAL_REPOS` | `anupp29/beep-task` | Comma-separated onboarded repos (`owner/repo,owner/repo2`) |
| `LOCAL_MODEL_ID` | `qwen3:8b` | Ollama model tag passed to the container |
| `LOCAL_MAX_TURNS` | `15` | Max agent turns per run |
| `GITHUB_TRIGGER_LABEL` | `bgagent` | Case-insensitive GitHub label that triggers tasks |
| `REBUILD_IMAGE` | `0` | Set `REBUILD_IMAGE=1` before `./cdk/scripts/local-webhook-up.sh` after editing `agent/` |

### Optional: One-Off Direct CLI Run (No Webhook Needed)
```bash
cd ~/abca
export GITHUB_TOKEN="your_github_pat_here"
MAX_TURNS=15 ./agent/run.sh --ollama qwen3:8b "anupp29/beep-task" "Explicit task description"
```

---

## 7. Verification & Troubleshooting

### Run Code Checks in WSL2 (`~/abca`)
```bash
cd ~/abca
mise //cdk:eslint:check
mise //cdk:typecheck
mise //cdk:testf -- test/handlers/github-issue-webhook.test.ts
mise run check:deadcode
mise run check:hygiene
```

### Common Issues & Fixes

| Symptom | Cause | Fix |
| :--- | :--- | :--- |
| `Invalid GitHub issue webhook signature` | GitHub webhook Secret differs from Terminal 2 `Webhook Secret`. | Export a fixed `GITHUB_WEBHOOK_SECRET="..."` in Terminal 2 and save that exact value in GitHub Webhook Settings. |
| `422 REPO_NOT_ONBOARDED` | Issue came from a repo not listed in `LOCAL_REPOS`. | Set `export LOCAL_REPOS="owner/repo1,owner/repo2"` before starting `local-webhook-up.sh`. |
| `Task did not succeed ... deliverable=lost` | Small `8B` model chatted without editing/committing files. | Give explicit step-by-step instructions naming exact files, `Read` before `Edit`, and the `git commit` command. |
| `git push` rejected on `.github/workflows/*` | Fine-grained PAT missing `Workflows` permission. | Grant **Workflows: Read and write** on your GitHub PAT (or avoid workflow files). |
| `docker` not found in WSL2 | WSL integration off in Docker Desktop. | Enable Ubuntu in Docker Desktop → Settings → Resources → WSL Integration. |
| Agent uses old Python code after `agent/` edits | Cached `bgagent-local` Docker image. | Run `REBUILD_IMAGE=1 ./cdk/scripts/local-webhook-up.sh`. |

---

## 8. Planned Next Enhancement: Auto-Test Generation & `.aidlc/verify.yaml`

Team discussion notes for the next iteration (to combine inside `agent/` rather than creating a separate testing agent):

1. **Test Generation in the Coding Agent:** Update the coding agent prompts/skills (`TESTING.md`) so whenever the agent generates or modifies code, it also generates the required unit tests before opening the PR.
2. **YAML Test Manifest (`.aidlc/verify.yaml` or `verify.yaml`):** Read repo-defined test commands under `abca_testing.unit_tests`:
   ```yaml
   abca_testing:
     unit_tests:
       - npm run test folder
       - pytest tests/
   ```
3. **Auto-Inference Fallback:** When a repo has no `.aidlc/verify.yaml`, automatically detect Node (`package.json` → `npm test` / `npm run test ...`) and Python (`pyproject.toml` / `.py` → `pytest`) commands so verification does not silently go inert.
