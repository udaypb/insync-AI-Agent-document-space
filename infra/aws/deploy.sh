#!/bin/bash
# deploy.sh — the single command to deploy everything.
#
# What it does:
#   1. Uploads bootstrap.sh to S3 (so new EC2 instances can use it on first boot)
#   2. Deploys CDK stacks (builds/pushes Docker images, updates CloudFormation)
#   3. Re-runs bootstrap.sh on the running EC2 via SSM (applies new images + config)
#
# Usage:
#   ./deploy.sh                        # deploy all stacks
#   ./deploy.sh InsyncServiceStack     # deploy one stack (images already in ECR)

set -e
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
cd "$SCRIPT_DIR"

REGION="us-east-1"
STACKS="${1:-InsyncNetworkStack InsyncDataStack InsyncServiceStack InsyncWebStack}"

# Before builds, uploads, CDK (which may replace EC2), or SSM, enforce the
# temporary upgrade lock. Frontend-only deployments use the documented direct
# InsyncWebStack --exclusively command, not this broad orchestration script.
bash "$SCRIPT_DIR/bootstrap.sh" --preflight-deploy

AUTH_PROVIDER="${AUTH_PROVIDER:-auth0}"
ENVIRONMENT="${ENVIRONMENT:-production}"
PNPM_BIN="${PNPM_BIN:-pnpm}"
PNPM_NODE="${PNPM_NODE:-}"
if [[ "$ENVIRONMENT" == "production" && "$AUTH_PROVIDER" != "auth0" ]]; then
  echo "ERROR: production deployment requires AUTH_PROVIDER=auth0" >&2
  exit 1
fi
NEXT_PUBLIC_AUTH_PROVIDER="${NEXT_PUBLIC_AUTH_PROVIDER:-$AUTH_PROVIDER}"
if [[ "$ENVIRONMENT" == "production" && "$NEXT_PUBLIC_AUTH_PROVIDER" != "auth0" ]]; then
  echo "ERROR: production web deployment requires NEXT_PUBLIC_AUTH_PROVIDER=auth0" >&2
  exit 1
fi
NEXT_PUBLIC_AUTH0_DOMAIN="${NEXT_PUBLIC_AUTH0_DOMAIN:-${AUTH0_DOMAIN:-}}"
NEXT_PUBLIC_AUTH0_AUDIENCE="${NEXT_PUBLIC_AUTH0_AUDIENCE:-${AUTH0_AUDIENCE:-}}"
NEXT_PUBLIC_AUTH0_REDIRECT_URI="${NEXT_PUBLIC_AUTH0_REDIRECT_URI:-https://insyncdocs.com/auth/callback}"
NEXT_PUBLIC_APP_URL="${NEXT_PUBLIC_APP_URL:-https://insyncdocs.com}"
AUTH0_ALLOWED_CLIENT_IDS="${AUTH0_ALLOWED_CLIENT_IDS:-${NEXT_PUBLIC_AUTH0_CLIENT_ID:-}}"
INSYNC_ALLOWED_ORIGINS="${INSYNC_ALLOWED_ORIGINS:-https://insyncdocs.com,https://app.insyncdocs.com}"
INSYNC_ENABLE_DEMO_AUTH="${INSYNC_ENABLE_DEMO_AUTH:-false}"
if [[ "$ENVIRONMENT" == "production" && "$INSYNC_ENABLE_DEMO_AUTH" == [Tt][Rr][Uu][Ee] ]]; then
  echo "ERROR: production deployment cannot enable demo bearer authentication" >&2
  exit 1
fi

if [[ "$AUTH_PROVIDER" == "auth0" ]]; then
  missing=()
  [[ -z "${AUTH0_DOMAIN:-}" ]] && missing+=("AUTH0_DOMAIN")
  [[ -z "${AUTH0_AUDIENCE:-}" ]] && missing+=("AUTH0_AUDIENCE")
  [[ -z "${NEXT_PUBLIC_AUTH0_CLIENT_ID:-}" ]] && missing+=("NEXT_PUBLIC_AUTH0_CLIENT_ID")
  if (( ${#missing[@]} > 0 )); then
    echo "ERROR: missing Auth0 deployment env: ${missing[*]}" >&2
    echo "Set these before deploy. Example:" >&2
    echo "  AUTH0_DOMAIN=your-tenant.us.auth0.com AUTH0_AUDIENCE=https://api.insyncdocs.com NEXT_PUBLIC_AUTH0_CLIENT_ID=... ./deploy.sh" >&2
    exit 1
  fi
fi

write_runtime_env() {
  local output_file="$1"
  : > "$output_file"
  write_env_var "$output_file" AUTH_PROVIDER "$AUTH_PROVIDER"
  write_env_var "$output_file" ENVIRONMENT "$ENVIRONMENT"
  write_env_var "$output_file" AUTH0_DOMAIN "${AUTH0_DOMAIN:-}"
  write_env_var "$output_file" AUTH0_ISSUER "${AUTH0_ISSUER:-}"
  write_env_var "$output_file" AUTH0_AUDIENCE "${AUTH0_AUDIENCE:-}"
  write_env_var "$output_file" AUTH0_JWKS_URL "${AUTH0_JWKS_URL:-}"
  write_env_var "$output_file" AUTH0_ALGORITHMS "${AUTH0_ALGORITHMS:-RS256}"
  write_env_var "$output_file" AUTH0_ALLOWED_CLIENT_IDS "$AUTH0_ALLOWED_CLIENT_IDS"
  write_env_var "$output_file" INSYNC_ALLOWED_ORIGINS "$INSYNC_ALLOWED_ORIGINS"
  write_env_var "$output_file" INSYNC_ENABLE_DEMO_AUTH "$INSYNC_ENABLE_DEMO_AUTH"
}

write_env_var() {
  local output_file="$1"
  local key="$2"
  local value="$3"
  local quoted
  printf -v quoted "%q" "$value"
  echo "$key=$quoted" >> "$output_file"
}

RUNTIME_ENV_FILE="$(mktemp /tmp/insync-runtime-env.XXXXXX)"
trap 'unlink "$RUNTIME_ENV_FILE"' EXIT
write_runtime_env "$RUNTIME_ENV_FILE"

echo "=== Building static web export ==="
(
  cd "$REPO_ROOT"
  if ! command -v wasm-pack >/dev/null 2>&1; then
    echo "ERROR: wasm-pack is required to build packages/markdown-wasm/pkg before web deploy" >&2
    exit 1
  fi
  wasm-pack build packages/markdown-wasm --target web --out-dir pkg
  build_env=(
    "NEXT_PUBLIC_AUTH_PROVIDER=$NEXT_PUBLIC_AUTH_PROVIDER"
    "NEXT_PUBLIC_AUTH0_DOMAIN=$NEXT_PUBLIC_AUTH0_DOMAIN"
    "NEXT_PUBLIC_AUTH0_CLIENT_ID=${NEXT_PUBLIC_AUTH0_CLIENT_ID:-}"
    "NEXT_PUBLIC_AUTH0_AUDIENCE=$NEXT_PUBLIC_AUTH0_AUDIENCE"
    "NEXT_PUBLIC_AUTH0_REDIRECT_URI=$NEXT_PUBLIC_AUTH0_REDIRECT_URI"
    "NEXT_PUBLIC_APP_URL=$NEXT_PUBLIC_APP_URL"
    "NEXT_PUBLIC_API_URL=${NEXT_PUBLIC_API_URL:-}"
    "NEXT_PUBLIC_SYNC_URL=${NEXT_PUBLIC_SYNC_URL:-}"
    "NEXT_PUBLIC_MCP_URL=${NEXT_PUBLIC_MCP_URL:-}"
  )
  if [[ -n "$PNPM_NODE" ]]; then
    env "${build_env[@]}" "$PNPM_NODE" "$PNPM_BIN" --filter @insync/web build
  else
    env "${build_env[@]}" "$PNPM_BIN" --filter @insync/web build
  fi
)

# ── Step 1: Upload bootstrap.sh first so new instances can download it ───────

BUCKET=$(aws cloudformation describe-stacks --stack-name InsyncDataStack \
  --query 'Stacks[0].Outputs[?OutputKey==`PublishOutputRefInsyncSnapshotBucketDE8D559A2ACD8F2A`].OutputValue' \
  --output text 2>/dev/null || echo "")

if [ -n "$BUCKET" ]; then
  echo "=== Uploading bootstrap.sh to s3://$BUCKET/scripts/ ==="
  aws s3 cp "$SCRIPT_DIR/bootstrap.sh" "s3://$BUCKET/scripts/bootstrap.sh"
  aws s3 cp "$RUNTIME_ENV_FILE" "s3://$BUCKET/scripts/runtime.env"
else
  echo "=== DataStack not yet deployed — skipping bootstrap.sh upload ==="
fi

# ── Step 2: Deploy CDK stacks ─────────────────────────────────────────────────

echo "=== Deploying CDK stacks: $STACKS ==="
npx cdk deploy $STACKS --require-approval never

# ── Step 3: Re-run bootstrap on the live EC2 instance via SSM ────────────────

INSTANCE_DNS=$(aws cloudformation describe-stacks --stack-name InsyncServiceStack \
  --query 'Stacks[0].Outputs[?OutputKey==`InstancePublicDns`].OutputValue' \
  --output text)

INSTANCE_ID=$(aws ec2 describe-instances \
  --filters "Name=dns-name,Values=$INSTANCE_DNS" \
  --query 'Reservations[0].Instances[0].InstanceId' \
  --output text)

BUCKET=$(aws cloudformation describe-stacks --stack-name InsyncDataStack \
  --query 'Stacks[0].Outputs[?OutputKey==`PublishOutputRefInsyncSnapshotBucketDE8D559A2ACD8F2A`].OutputValue' \
  --output text)

echo "=== Instance: $INSTANCE_ID ($INSTANCE_DNS) ==="

echo "=== Uploading latest bootstrap.sh ==="
aws s3 cp "$SCRIPT_DIR/bootstrap.sh" "s3://$BUCKET/scripts/bootstrap.sh"
aws s3 cp "$RUNTIME_ENV_FILE" "s3://$BUCKET/scripts/runtime.env"

echo "=== Running bootstrap on EC2 via SSM ==="
CMD_ID=$(aws ssm send-command \
  --instance-ids "$INSTANCE_ID" \
  --document-name "AWS-RunShellScript" \
  --parameters "commands=[\"aws s3 cp s3://$BUCKET/scripts/bootstrap.sh /tmp/bootstrap.sh && bash /tmp/bootstrap.sh 2>&1\"]" \
  --timeout-seconds 300 \
  --region "$REGION" \
  --output text --query 'Command.CommandId')

echo "SSM command: $CMD_ID"
printf "Waiting"

while true; do
  STATUS=$(aws ssm get-command-invocation \
    --command-id "$CMD_ID" \
    --instance-id "$INSTANCE_ID" \
    --query 'Status' --output text 2>/dev/null || echo "Pending")
  if [[ "$STATUS" == "Success" || "$STATUS" == "Failed" || "$STATUS" == "TimedOut" || "$STATUS" == "Cancelled" ]]; then
    break
  fi
  printf "."
  sleep 3
done
echo " $STATUS"

OUTPUT=$(aws ssm get-command-invocation \
  --command-id "$CMD_ID" \
  --instance-id "$INSTANCE_ID" \
  --query 'StandardOutputContent' --output text)

echo "$OUTPUT"

if [[ "$STATUS" != "Success" ]]; then
  echo "ERROR: Bootstrap failed"
  aws ssm get-command-invocation \
    --command-id "$CMD_ID" --instance-id "$INSTANCE_ID" \
    --query 'StandardErrorContent' --output text
  exit 1
fi

echo ""
echo "✅  Backend bootstrap complete — http://$INSTANCE_DNS"

# ── Step 4: Reconcile CloudFront origin ───────────────────────────────────────
# CDK wires the CloudFront -> EC2 origin via a cross-stack Fn::ImportValue.
# CloudFormation only re-resolves an import when the IMPORTING stack's own
# template has a diff — replacing the EC2 instance changes the exported value
# but not InsyncWebStack's template, so CloudFront can silently keep pointing
# at a deleted instance after a "successful" deploy. Reconcile it explicitly
# every time, regardless of whether InsyncWebStack was in $STACKS.

echo "=== Reconciling CloudFront origin ==="
DIST_ID=$(aws cloudfront list-distributions \
  --query "DistributionList.Items[?contains(Aliases.Items, 'insyncdocs.com')].Id" \
  --output text)

if [ -z "$DIST_ID" ]; then
  echo "WARNING: could not find CloudFront distribution for insyncdocs.com — skipping origin reconcile"
else
  CF_CONFIG_FILE="$(mktemp /tmp/insync-cf-config.XXXXXX)"
  aws cloudfront get-distribution-config --id "$DIST_ID" > "$CF_CONFIG_FILE"
  ETAG=$(python3 -c "import json;print(json.load(open('$CF_CONFIG_FILE'))['ETag'])")
  CURRENT_ORIGIN=$(python3 -c "
import json
cfg = json.load(open('$CF_CONFIG_FILE'))['DistributionConfig']
for o in cfg['Origins']['Items']:
    if o['DomainName'].startswith('ec2-'):
        print(o['DomainName'])
        break
")

  if [ "$CURRENT_ORIGIN" == "$INSTANCE_DNS" ]; then
    echo "CloudFront origin already matches live instance ($INSTANCE_DNS) — no change needed"
  else
    echo "CloudFront origin is stale ($CURRENT_ORIGIN) — updating to $INSTANCE_DNS"
    NEW_CONFIG_FILE="$(mktemp /tmp/insync-cf-config-new.XXXXXX)"
    python3 -c "
import json
cfg = json.load(open('$CF_CONFIG_FILE'))['DistributionConfig']
for o in cfg['Origins']['Items']:
    if o['DomainName'].startswith('ec2-'):
        o['DomainName'] = '$INSTANCE_DNS'
json.dump(cfg, open('$NEW_CONFIG_FILE', 'w'))
"
    aws cloudfront update-distribution --id "$DIST_ID" \
      --distribution-config "file://$NEW_CONFIG_FILE" --if-match "$ETAG" > /dev/null

    echo "Waiting for CloudFront distribution to deploy..."
    while true; do
      CF_STATUS=$(aws cloudfront get-distribution --id "$DIST_ID" --query 'Distribution.Status' --output text)
      [[ "$CF_STATUS" == "Deployed" ]] && break
      printf "."
      sleep 15
    done
    echo " Deployed"
  fi
fi

# ── Step 5: Smoke test ────────────────────────────────────────────────────────
# Verify the paths that actually broke last time — direct EC2 health is not
# enough, the CloudFront-fronted paths are what the frontend actually calls.

echo "=== Smoke testing live endpoints ==="
FAILED=0
check() {
  local url="$1"
  local code
  code=$(curl -s -o /dev/null -m 10 -w "%{http_code}" "$url" || echo "000")
  if [[ "$code" == "200" ]]; then
    echo "  OK   $url ($code)"
  else
    echo "  FAIL $url ($code)"
    FAILED=1
  fi
}
check "https://insyncdocs.com"
check "https://app.insyncdocs.com"
check "https://insyncdocs.com/api/health"

# MCP exposes /health on its own service port, not at /mcp/health. The latter
# falls through CloudFront's SPA fallback and can return 200 with landing HTML.
# The public /mcp OAuth challenge below verifies the routed MCP endpoint.

# The bare MCP URL must reach the OAuth endpoint without nginx redirecting to
# the EC2 HTTP origin. A missing bearer should receive the OAuth challenge.
MCP_STATUS=$(curl -s -o /dev/null -m 10 -w "%{http_code}" "https://insyncdocs.com/mcp" || echo "000")
if [[ "$MCP_STATUS" == "401" ]]; then
  echo "  OK   https://insyncdocs.com/mcp (OAuth challenge $MCP_STATUS)"
else
  echo "  FAIL https://insyncdocs.com/mcp (expected 401, got $MCP_STATUS)"
  FAILED=1
fi

DEMO_AUTH_STATUS=$(curl -s -o /dev/null -m 10 -w "%{http_code}" \
  -H "Authorization: Bearer dev:deploy-smoke-check" \
  "https://insyncdocs.com/api/auth/me" || echo "000")
if [[ "$DEMO_AUTH_STATUS" == "401" ]]; then
  echo "  OK   production demo bearer rejected ($DEMO_AUTH_STATUS)"
else
  echo "  FAIL production demo bearer (expected 401, got $DEMO_AUTH_STATUS)"
  FAILED=1
fi

if [[ "$FAILED" == "1" ]]; then
  echo ""
  echo "❌  Deploy finished but smoke test FAILED — check the endpoints above before telling anyone it's fixed."
  exit 1
fi

echo ""
echo "✅  Deploy complete and verified — https://insyncdocs.com"
