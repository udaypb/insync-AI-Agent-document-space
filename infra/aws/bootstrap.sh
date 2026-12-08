#!/bin/bash
# bootstrap.sh — runs on the EC2 instance via SSM after every deploy.
# Fetches current CloudFormation outputs, writes fresh config files, pulls latest
# images, and starts containers on a verified empty initial installation.
# Upgrades are temporarily locked until live canonical capture/cutover exists.

set -e

REGION="us-east-1"
DATA_STACK="InsyncDataStack"
SERVICE_STACK="InsyncServiceStack"

# This file is downloaded standalone by EC2 UserData and SSM. Keep these guards
# self-contained, before config writes, token rotation, ECR login or restarts.
restart_blocked() {
  echo "ERROR: broad service rollout blocked: $1" >&2
  echo "Keep the existing sync process online. Capture every live canonical room, quiesce writers, reconcile inventory and verify isolated hydration before implementing cutover. See docs/runbooks/sync-restart-recovery.md." >&2
  exit 1
}

if [[ "${1:-}" == "--preflight-deploy" ]]; then
  for stack in "$SERVICE_STACK" "$DATA_STACK"; do
    if discovery=$(aws cloudformation describe-stacks --stack-name "$stack" --region "$REGION" --output json 2>&1); then
      restart_blocked "$stack exists; upgrades require verified canonical cutover (temporary release lock)."
    fi
    # Only the precise missing-stack result proves initial-install absence.
    # AccessDenied, expired credentials, transport errors and malformed replies deny.
    if ! printf '%s' "$discovery" | python3 -c '
import sys
message = sys.stdin.read().strip()
prefix = "aws: [ERROR]: "
if message.startswith(prefix):
    message = message[len(prefix):]
expected = "An error occurred (ValidationError) when calling the DescribeStacks operation: Stack with id " + sys.argv[1] + " does not exist"
sys.exit(0 if message == expected else 1)
' "$stack"; then
      restart_blocked "could not establish absence of $stack; check AWS credentials and stack discovery."
    fi
  done
  echo "Initial-install stack discovery passed. Bootstrap must also verify empty local services and metadata."
  exit 0
fi
if [[ -n "${1:-}" && "${1:-}" != "--preflight-bootstrap" ]]; then
  restart_blocked "unknown bootstrap argument."
fi

if [[ -e /opt/insync/docker-compose.yml || -L /opt/insync/docker-compose.yml ]]; then
  restart_blocked "existing /opt/insync/docker-compose.yml; in-place restart is locked."
fi
if ! containers=$(docker ps --all --format '{{json .}}'); then
  restart_blocked "Docker inventory failed; absence of existing sync cannot be verified."
fi
if ! printf '%s' "$containers" | python3 -c '
import json, sys
for line in sys.stdin:
    if not line.strip():
        continue
    row = json.loads(line)
    if not isinstance(row, dict) or not all(isinstance(row.get(k), str) for k in ("Image", "Names", "Labels")):
        sys.exit(1)
    if any("sync" in row[k].lower() for k in ("Image", "Names")) or "com.docker.compose.service=sync" in row["Labels"].split(","):
        sys.exit(1)
'; then
  restart_blocked "existing sync container or unrecognized Docker inventory; restart is locked."
fi

echo "=== Fetching CloudFormation outputs ==="

get_output() {
  aws cloudformation describe-stacks --stack-name "$1" --region "$REGION" \
    --query "Stacks[0].Outputs[?OutputKey==\`$2\`].OutputValue" --output text
}

# Extract table name from the ARN output (arn:aws:dynamodb:...:table/TableName)
TABLE_ARN=$(get_output "$DATA_STACK" "PublishOutputFnGetAttInsyncMetadataTable8BE1FC0EArn407E9BF9")
TABLE_NAME=$(echo "$TABLE_ARN" | sed 's|.*/||')
# A fresh/replacement host must not bypass the lock for an existing data set.
# Limit 1 without a filter finds any record; a continuation key also denies.
if [[ -z "$TABLE_NAME" || "$TABLE_NAME" == "None" || "$TABLE_ARN" != arn:*:dynamodb:*:*:table/* ]]; then
  restart_blocked "metadata table discovery was invalid."
fi
if ! metadata=$(aws dynamodb scan --table-name "$TABLE_NAME" --region "$REGION" --consistent-read --limit 1 --output json); then
  restart_blocked "metadata inventory failed."
fi
if ! printf '%s' "$metadata" | python3 -c '
import json, sys
row = json.load(sys.stdin)
if not isinstance(row, dict) or row.get("Items") != [] or type(row.get("Count")) is not int or row["Count"] != 0 or row.get("LastEvaluatedKey"):
    sys.exit(1)
'; then
  restart_blocked "metadata is nonempty or unverified; replacement-host rollout is locked."
fi
if [[ "${1:-}" == "--preflight-bootstrap" ]]; then
  echo "Initial-install local service and metadata checks passed."
  exit 0
fi

BUCKET_NAME=$(get_output "$DATA_STACK" "PublishOutputRefInsyncSnapshotBucketDE8D559A2ACD8F2A")
API_IMAGE=$(get_output "$DATA_STACK" "apiImageUri")
SYNC_IMAGE=$(get_output "$DATA_STACK" "syncImageUri")
MCP_IMAGE=$(get_output "$DATA_STACK" "mcpImageUri")
WORKER_IMAGE=$(get_output "$DATA_STACK" "workerImageUri")
ECR_REGISTRY=$(echo "$API_IMAGE" | cut -d/ -f1)
INSTANCE_DNS=$(get_output "$SERVICE_STACK" "InstancePublicDns")
INTERNAL_SERVICE_TOKEN=$(openssl rand -hex 32)
MCP_PAIRING_SERVICE_TOKEN=$(openssl rand -hex 32)

echo "Table:   $TABLE_NAME"
echo "Bucket:  $BUCKET_NAME"
echo "API:     $API_IMAGE"
echo "Sync:    $SYNC_IMAGE"
echo "Host:    $INSTANCE_DNS"

echo "=== Loading runtime environment ==="
mkdir -p /opt/insync
if aws s3 cp "s3://$BUCKET_NAME/scripts/runtime.env" /opt/insync/runtime.env --region "$REGION"; then
  set -a
  . /opt/insync/runtime.env
  set +a
else
  echo "ERROR: runtime.env was not found in s3://$BUCKET_NAME/scripts/" >&2
  exit 1
fi

AUTH_PROVIDER="${AUTH_PROVIDER:-auth0}"
ENVIRONMENT="${ENVIRONMENT:-production}"
if [ "$AUTH_PROVIDER" = "dev" ] && [ "$ENVIRONMENT" = "production" ]; then
  ENVIRONMENT="demo"
fi
AUTH0_ALGORITHMS="${AUTH0_ALGORITHMS:-RS256}"
INSYNC_ALLOWED_ORIGINS="${INSYNC_ALLOWED_ORIGINS:-https://insyncdocs.com,https://app.insyncdocs.com}"
INSYNC_ENABLE_DEMO_AUTH="${INSYNC_ENABLE_DEMO_AUTH:-false}"

echo "=== Authenticating with ECR ==="
aws ecr get-login-password --region "$REGION" | \
  docker login --username AWS --password-stdin "$ECR_REGISTRY"

compose() {
  if docker compose version >/dev/null 2>&1; then
    docker compose "$@"
  elif command -v docker-compose >/dev/null 2>&1; then
    docker-compose "$@"
  else
    echo "ERROR: Docker Compose is not installed" >&2
    exit 1
  fi
}

echo "=== Writing docker-compose.yml ==="
cat > /opt/insync/docker-compose.yml << EOF
version: "3.9"

services:
  keydb:
    image: eqalpha/keydb:latest
    ports:
      - "6379:6379"
    restart: always

  api:
    image: ${API_IMAGE}
    ports:
      - "4000:4000"
    environment:
      PORT: "4000"
      REDIS_URL: "redis://keydb:6379"
      TABLE_NAME: "${TABLE_NAME}"
      BUCKET_NAME: "${BUCKET_NAME}"
      AWS_REGION: "${REGION}"
      SYNC_URL: "http://sync:4001"
      INTERNAL_SERVICE_TOKEN: "${INTERNAL_SERVICE_TOKEN}"
      MCP_PAIRING_SERVICE_TOKEN: "${MCP_PAIRING_SERVICE_TOKEN}"
      BASE_URL: "${BASE_URL:-https://insyncdocs.com}"
      MCP_URL: "${MCP_URL:-https://insyncdocs.com/mcp}"
      WEB_URL: "${WEB_URL:-https://insyncdocs.com}"
      ENVIRONMENT: "${ENVIRONMENT}"
      AUTH_PROVIDER: "${AUTH_PROVIDER}"
      AUTH0_DOMAIN: "${AUTH0_DOMAIN:-}"
      AUTH0_ISSUER: "${AUTH0_ISSUER:-}"
      AUTH0_AUDIENCE: "${AUTH0_AUDIENCE:-}"
      AUTH0_JWKS_URL: "${AUTH0_JWKS_URL:-${AUTH0_ISSUER:-https://${AUTH0_DOMAIN:-}/}.well-known/jwks.json}"
      AUTH0_ALGORITHMS: "${AUTH0_ALGORITHMS}"
      AUTH0_ALLOWED_CLIENT_IDS: "${AUTH0_ALLOWED_CLIENT_IDS:-}"
      INSYNC_ALLOWED_ORIGINS: "${INSYNC_ALLOWED_ORIGINS}"
      INSYNC_ENABLE_DEMO_AUTH: "${INSYNC_ENABLE_DEMO_AUTH}"
    depends_on:
      - keydb
    restart: always

  sync:
    image: ${SYNC_IMAGE}
    ports:
      - "4001:4001"
    environment:
      PORT: "4001"
      API_URL: "http://api:4000"
      BUCKET_NAME: "${BUCKET_NAME}"
      AWS_REGION: "${REGION}"
      INTERNAL_SERVICE_TOKEN: "${INTERNAL_SERVICE_TOKEN}"
    restart: always

  mcp:
    image: ${MCP_IMAGE}
    ports:
      - "4002:4002"
    environment:
      PORT: "4002"
      API_URL: "http://api:4000"
      SYNC_URL: "http://sync:4001"
      OAUTH_METADATA_URL: "${OAUTH_METADATA_URL:-https://insyncdocs.com/.well-known/oauth-protected-resource}"
      INTERNAL_SERVICE_TOKEN: "${INTERNAL_SERVICE_TOKEN}"
      MCP_PAIRING_SERVICE_TOKEN: "${MCP_PAIRING_SERVICE_TOKEN}"
    restart: always

  worker:
    image: ${WORKER_IMAGE}
    environment:
      PORT: "4003"
      REDIS_URL: "redis://keydb:6379"
      TABLE_NAME: "${TABLE_NAME}"
      BUCKET_NAME: "${BUCKET_NAME}"
      AWS_REGION: "${REGION}"
    depends_on:
      - keydb
    restart: always

  nginx:
    image: nginx:alpine
    ports:
      - "80:80"
    depends_on:
      - api
      - sync
      - mcp
    restart: always
    volumes:
      - /opt/insync/nginx.conf:/etc/nginx/nginx.conf:ro
EOF

echo "=== Writing nginx.conf ==="
cat > /opt/insync/nginx.conf << 'NGINXEOF'
events {}

http {
  log_format path_only '$remote_addr [$time_local] "$request_method $uri $server_protocol" $status $body_bytes_sent request_time=$request_time';
  access_log /var/log/nginx/access.log path_only;

  upstream api  { server api:4000; }
  upstream sync { server sync:4001; }
  upstream mcp  { server mcp:4002; }

  server {
    listen 80;

    # OPTIONS preflight for all paths
    location / {
      if ($request_method = OPTIONS) {
        add_header Access-Control-Allow-Origin  * always;
        add_header Access-Control-Allow-Methods "GET, POST, PATCH, DELETE, OPTIONS" always;
        add_header Access-Control-Allow-Headers "Content-Type, Authorization, x-insync-service-token, x-agent-session-id" always;
        return 204;
      }
      return 404;
    }

    location /api/ {
      proxy_hide_header Access-Control-Allow-Origin;
      proxy_hide_header Access-Control-Allow-Methods;
      proxy_hide_header Access-Control-Allow-Headers;
      proxy_pass http://api;
      proxy_set_header Host       $host;
      proxy_set_header X-Real-IP  $remote_addr;
      add_header Access-Control-Allow-Origin  * always;
      add_header Access-Control-Allow-Methods "GET, POST, PATCH, DELETE, OPTIONS" always;
      add_header Access-Control-Allow-Headers "Content-Type, Authorization, x-insync-service-token, x-agent-session-id" always;
    }

    location /oauth/ {
      proxy_hide_header Access-Control-Allow-Origin;
      proxy_hide_header Access-Control-Allow-Methods;
      proxy_hide_header Access-Control-Allow-Headers;
      proxy_pass http://api;
      proxy_set_header Host       $host;
      proxy_set_header X-Real-IP  $remote_addr;
      add_header Access-Control-Allow-Origin  * always;
      add_header Access-Control-Allow-Methods "GET, POST, PATCH, DELETE, OPTIONS" always;
      add_header Access-Control-Allow-Headers "Content-Type, Authorization, x-insync-service-token, x-agent-session-id" always;
    }

    location /.well-known/ {
      proxy_hide_header Access-Control-Allow-Origin;
      proxy_pass http://api;
      proxy_set_header Host       $host;
      proxy_set_header X-Real-IP  $remote_addr;
      add_header Access-Control-Allow-Origin * always;
    }

    location /health {
      proxy_pass http://api;
      proxy_set_header Host $host;
    }

    location /ws {
      proxy_pass http://sync/ws;
      proxy_http_version 1.1;
      proxy_set_header Upgrade    $http_upgrade;
      proxy_set_header Connection "upgrade";
      proxy_set_header Host       $host;
    }

    # Match the canonical /mcp endpoint exactly as well as its subroutes.
    # A bare /mcp otherwise gets nginx's automatic /mcp/ redirect, which
    # exposes the HTTP EC2 origin and breaks OAuth protected-resource matching.
    location = /mcp {
      proxy_hide_header Access-Control-Allow-Origin;
      proxy_hide_header Access-Control-Allow-Methods;
      proxy_hide_header Access-Control-Allow-Headers;
      proxy_pass http://mcp;
      proxy_set_header Host      $host;
      proxy_set_header X-Real-IP $remote_addr;
      add_header Access-Control-Allow-Origin  * always;
      add_header Access-Control-Allow-Methods "GET, POST, PATCH, DELETE, OPTIONS" always;
      add_header Access-Control-Allow-Headers "Content-Type, Authorization, x-insync-service-token, x-agent-session-id" always;
    }

    location /mcp/ {
      proxy_hide_header Access-Control-Allow-Origin;
      proxy_hide_header Access-Control-Allow-Methods;
      proxy_hide_header Access-Control-Allow-Headers;
      proxy_pass http://mcp;
      proxy_set_header Host      $host;
      proxy_set_header X-Real-IP $remote_addr;
      add_header Access-Control-Allow-Origin  * always;
      add_header Access-Control-Allow-Methods "GET, POST, PATCH, DELETE, OPTIONS" always;
      add_header Access-Control-Allow-Headers "Content-Type, Authorization, x-insync-service-token, x-agent-session-id" always;
    }
  }
}
NGINXEOF

echo "=== Pulling latest images ==="
cd /opt/insync
compose pull

echo "=== Restarting containers ==="
compose up -d --force-recreate

echo "=== Done ==="
docker ps --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"
