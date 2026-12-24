#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
EMULATOR_SCRIPT="$ROOT/scripts/aws-emulator/emulator.sh"

if [[ -z "${GITHUB_TOKEN:-}" ]]; then
    echo "ERROR: GITHUB_TOKEN is required (export GITHUB_TOKEN=ghp_...)" >&2
    exit 1
fi

derive_port() { echo $((20000 + $(printf '%s' "$ROOT" | cksum | cut -d' ' -f1) % 10000)); }
PORT="${ABCA_EMULATOR_PORT:-$(derive_port)}"
STATE="${ABCA_EMULATOR_HOME:-${XDG_CACHE_HOME:-$HOME/.cache}/abca-aws-emulator}"
FILES="$STATE/.aws/emulator/$PORT"
ENDPOINT="https://127.0.0.1:$PORT"

if ! curl -sf --max-time 2 --noproxy '*' --cacert "$FILES/ca.pem" "$ENDPOINT/__admin/health" >/dev/null 2>&1; then
    echo "Starting AWS Emulator..."
    "$EMULATOR_SCRIPT" up
fi

ENGINE="${CDK_DOCKER:-docker}"
if [[ "${REBUILD_IMAGE:-0}" == "1" ]] || [[ -z "$("$ENGINE" images -q "${LOCAL_AGENT_IMAGE:-bgagent-local}" 2>/dev/null)" ]]; then
    echo "Building ${LOCAL_AGENT_IMAGE:-bgagent-local} Docker image..."
    "$ENGINE" build -f "$ROOT/agent/Dockerfile" -t "${LOCAL_AGENT_IMAGE:-bgagent-local}" "$ROOT"
fi

# Point AWS SDK calls at the local emulator while keeping outbound GitHub/Ollama access enabled.
while IFS= read -r name; do unset "$name"; done < <(compgen -e | grep -E '^AWS_' || true)
export AWS_ENDPOINT_URL="$ENDPOINT"
export AWS_SHARED_CREDENTIALS_FILE="$FILES/emulator_credentials"
export AWS_CONFIG_FILE="$FILES/config"
export AWS_CA_BUNDLE="$FILES/ca.pem"
export NODE_EXTRA_CA_CERTS="$FILES/ca.pem"
export AWS_EC2_METADATA_DISABLED=true
export AWS_DISABLE_HOST_PREFIX_INJECTION=true
export AWS_REGION=us-east-1
export AWS_DEFAULT_REGION=us-east-1
export NO_PROXY="127.0.0.1,localhost${NO_PROXY:+,$NO_PROXY}"
export no_proxy="127.0.0.1,localhost${no_proxy:+,$no_proxy}"

exec yarn --cwd "$ROOT/cdk" tsx scripts/local-webhook-server.ts
