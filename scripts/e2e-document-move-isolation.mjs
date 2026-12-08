// Isolated real API + MCP + canonical Rust sync document-move isolation acceptance gate.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "../apps/mcp/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { StreamableHTTPClientTransport } from "../apps/mcp/node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js";
const root = resolve(import.meta.dirname, "..");
const scratch = await mkdtemp(join(tmpdir(), "insync-document-move-"));
const children = [],
  clients = [];
const serviceLogs = new Map();
async function port() {
  const server = createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const p = server.address().port;
  await new Promise((r) => server.close(r));
  return p;
}
const apiUrl = `http://127.0.0.1:${await port()}`,
  syncUrl = `http://127.0.0.1:${await port()}`,
  mcpUrl = `http://127.0.0.1:${await port()}`;
const secret = randomBytes(24).toString("hex");
const env = {
  ...process.env,
  ENVIRONMENT: "local",
  NODE_ENV: "local",
  AUTH_PROVIDER: "dev",
  INSYNC_ENABLE_DEV_AUTH: "false",
  INSYNC_ENABLE_DEMO_AUTH: "false",
  INSYNC_ENABLE_LEGACY_SYNC_MCP: "false",
  INSYNC_ALLOW_UNSIGNED_DOCLINKS: "false",
  INSYNC_METADATA_STORE: "local",
  INSYNC_METADATA_FILE: join(scratch, "metadata.json"),
  INSYNC_SYNC_SNAPSHOT_DIR: join(scratch, "canonical"),
  INTERNAL_SERVICE_TOKEN: secret,
  SYNC_SYSTEM_TOKEN: secret,
  MCP_PAIRING_SERVICE_TOKEN: secret,
  API_URL: apiUrl,
  SYNC_URL: syncUrl,
  BASE_URL: apiUrl,
  WEB_URL: apiUrl,
  INSYNC_ALLOWED_ORIGINS: "",
  MCP_URL: `${mcpUrl}/mcp`,
  OAUTH_METADATA_URL: `${apiUrl}/.well-known/oauth-protected-resource`,
  BUCKET_NAME: "",
  TABLE_NAME: "",
  AWS_PROFILE: "",
  AWS_ACCESS_KEY_ID: "",
  AWS_SECRET_ACCESS_KEY: "",
  AWS_SESSION_TOKEN: "",
};
async function start(name, cmd, args, url, healthPath = "/health") {
  const child = spawn(cmd, args, {
    cwd: root,
    env: { ...env, PORT: new URL(url).port },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (b) => {
      logs = (logs + b).slice(-10000);
      serviceLogs.set(name, logs);
    });
  children.push(child);
  const wallStart = Date.now();
  const monotonicStart = performance.now();
  const deadline = monotonicStart + 120000;
  let lastError;
  while (performance.now() < deadline) {
    if (child.exitCode !== null) throw Error(`${name} exited ${logs}`);
    try {
      if ((await fetch(`${url}${healthPath}`, { signal: AbortSignal.timeout(1000) })).ok) return child;
    } catch (error) { lastError = error.message; }
    await delay(100);
  }
  throw Error(`${name} startup timed out ${JSON.stringify({
    wallElapsedMs: Date.now() - wallStart,
    monotonicElapsedMs: Math.round(performance.now() - monotonicStart),
    lastError, exitCode: child.exitCode, signalCode: child.signalCode,
  })}\n${logs}`);
}
async function request(
  path,
  token,
  body,
  method = body === undefined ? "GET" : "POST",
  expected = 200,
) {
  const response = await fetch(`${apiUrl}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "manual",
    signal: AbortSignal.timeout(10000),
  });
  const result = await response.json();
  assert.equal(response.status, expected, JSON.stringify(result));
  return result;
}
async function oauth(human, workspaceId, write) {
  const redirectUri = "http://127.0.0.1/callback";
  const client = await request(
    "/oauth/register",
    null,
    { client_name: "Document move E2E", redirect_uris: [redirectUri] },
    "POST",
    201,
  );
  const verifier = randomBytes(48).toString("base64url");
  const query = new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: redirectUri,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    scope: `documents:list documents:request_access documents:read documents:comment documents:propose_edit${write ? " documents:write" : ""}`,
    state: "e2e",
    response_type: "code",
    resource: `${mcpUrl}/mcp`,
  });
  const auth = await fetch(`${apiUrl}/oauth/authorize?${query}`, {
    redirect: "manual",
  });
  assert.equal(auth.status, 302);
  const requestId = new URL(auth.headers.get("location")).searchParams.get(
    "requestId",
  );
  if (write)
    await request(
      "/oauth/approve",
      human,
      { requestId, workspaceId, decision: "approve" },
      "POST",
      400,
    );
  const approved = await request("/oauth/approve", human, {
    requestId,
    workspaceId,
    decision: "approve",
    confirmedDirectEdit: write,
  });
  const code = new URL(approved.redirectUrl).searchParams.get("code");
  return (
    await request("/oauth/token", null, {
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: client.client_id,
      redirect_uri: redirectUri,
    })
  ).access_token;
}
async function connect(token) {
  const client = new Client({ name: "document-move-e2e", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${mcpUrl}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  clients.push(client);
  return client;
}
async function call(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  const payload = JSON.parse(
    result.content.find((c) => c.type === "text").text,
  );
  if (result.isError) throw Error(JSON.stringify(payload));
  return payload;
}
async function denied(client, tool, args, code) {
  await assert.rejects(() => call(client, tool, args), error => {
    assert.equal(error.data?.errorCode, code, `${tool} returns exact connector denial`);
    assert.equal(error.data?.status, code === "document_not_found" ? 404 : 403);
    return true;
  });
}
try {
  await start("API", "python3", ["apps/api/main.py"], apiUrl);
  await start("sync", process.env.INSYNC_SYNC_BINARY ?? join(root, "target/debug/insync-sync"), [], syncUrl);
  await start("MCP", process.execPath, ["apps/mcp/dist/index.js"], mcpUrl);
  const human = (await request("/api/auth/demo-session", null, {}, "POST", 201)).token;
  const owner = (await request("/api/auth/me", human)).user;
  const source = await request("/api/workspaces", human, { name: "Move source" }, "POST", 201);
  const destination = await request("/api/workspaces", human, { name: "Same owner destination" }, "POST", 201);
  const doc = await request("/api/documents", human, { workspaceId: source.workspaceId, title: "Move isolation" }, "POST", 201);
  const token = await oauth(human, source.workspaceId, true);
  const client = await connect(token);
  const identity = await call(client, "insync.agent.whoami");
  const grant = (await request("/api/connector/v1/grants", human, {
    connectionId: identity.connection.connectionId, agentProfileId: identity.persona.agentProfileId,
    nodeType: "document", nodeId: doc.documentId, capability: "edit", confirmDirectEdit: true,
  }, "POST", 201)).grant;
  const scopes = ["documents:read", "documents:comment", "documents:propose_edit", "documents:write"];
  const context = (await call(client, "insync.documents.connect", { documentId: doc.documentId, requestedScopes: scopes })).context;
  const contextId = context.contextId;
  const projection = async () => {
    const response = await fetch(`${syncUrl}/documents/${doc.documentId}/markdown`, {
      headers: { "x-insync-service-token": secret }, signal: AbortSignal.timeout(3000),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const before = (await call(client, "insync.documents.read_markdown", { contextId })).document;
  await request(`/api/documents/${doc.documentId}/markdown`, human, {
    baseMarkdownHash: before.markdownHash, nextMarkdown: "# Move isolation baseline",
  });
  const current = (await call(client, "insync.documents.read_markdown", { contextId })).document;
  const marker = `Authorized agent ${randomBytes(5).toString("hex")}`;
  const nextMarkdown = `${current.markdown.trimEnd()}\n\n${marker}\n`;
  const comment = (await call(client, "insync.documents.comment", { contextId, body: marker })).comment;
  const proposal = (await call(client, "insync.documents.propose_markdown_patch", { contextId, nextMarkdown })).proposal;
  assert.ok(comment.commentId && proposal.proposalId);
  const applied = await call(client, "insync.documents.apply_markdown", { contextId, baseMarkdownHash: current.markdownHash, nextMarkdown });
  assert.equal(applied.applyReport.status, "applied");
  const canonical = await projection();
  assert.equal(canonical.markdown.trimEnd(), nextMarkdown.trimEnd());
  const auditPath = `/api/documents/${doc.documentId}/audit`;
  const positiveAudit = (await request(auditPath, human)).audit;
  for (const eventType of ["comment.created", "block.proposed", "mcp.direct_write"]) {
    const event = positiveAudit.find(event => event.eventType === eventType);
    assert.equal(event?.actor?.actorType, "agent");
    assert.equal(event.actor.agentProfileId, identity.persona.agentProfileId);
    assert.equal(event.actor.connectionId, identity.connection.connectionId);
  }
  assert.ok((await call(client, "insync.documents.list")).documents.some(entry => entry.documentId === doc.documentId));
  console.log("ok - real OAuth persona can list/read/comment/propose/edit with exact agent attribution before move");

  await request(`/api/documents/${doc.documentId}/move`, human, { workspaceId: destination.workspaceId }, "PATCH");
  const snapshot = async () => ({
    canonical: await projection(),
    comments: await request(`/api/documents/${doc.documentId}/comments`, human),
    proposals: await request(`/api/documents/${doc.documentId}/proposals`, human),
    audit: await request(auditPath, human),
  });
  const baseline = await snapshot();
  const move = baseline.audit.audit.find(event => event.eventType === "permission.changed" && event.payload?.changeType === "resource.moved");
  assert.equal(move?.actor?.actorType, "human");
  assert.equal(move.actor.userId, owner.userId);
  assert.equal(move.payload.sourceWorkspaceId, source.workspaceId);
  assert.equal(move.payload.destinationWorkspaceId, destination.workspaceId);
  assert.deepEqual(baseline.canonical, canonical, "move preserves canonical state");
  assert.ok(!(await call(client, "insync.documents.list")).documents.some(entry => entry.documentId === doc.documentId));
  const deniedTools = [
    ["insync.documents.read_markdown", { contextId }],
    ["insync.documents.comment", { contextId, body: "Denied moved comment" }],
    ["insync.documents.propose_markdown_patch", { contextId, nextMarkdown: "Denied moved proposal" }],
    ["insync.documents.apply_markdown", { contextId, baseMarkdownHash: canonical.markdownHash, nextMarkdown: "Denied moved edit" }],
    ["insync.documents.connect", { documentId: doc.documentId, requestedScopes: scopes }],
    ["insync.documents.request_access", { documentId: doc.documentId, requestedScopes: scopes }],
  ];
  for (const [tool, args] of deniedTools) await denied(client, tool, args, "document_not_found");
  assert.deepEqual(await snapshot(), baseline, "all denied moved-resource calls preserve canonical/hash/comments/proposals/audit");
  console.log("ok - same-owner cross-workspace move denies existing and new access without document side effects");

  // A move changes effective location; it does not implicitly revoke a still-live document grant.
  await request(`/api/documents/${doc.documentId}/move`, human, { workspaceId: source.workspaceId }, "PATCH");
  assert.equal((await call(client, "insync.documents.read_markdown", { contextId })).document.markdownHash, canonical.markdownHash);
  await request(`/api/connector/v1/grants/${grant.grantId}/revoke`, human, {});
  await denied(client, "insync.documents.read_markdown", { contextId }, "document_grant_revoked");
  assert.deepEqual(await projection(), canonical);
  console.log("ok - moving back restores the current grant; explicit revocation still denies the retained context");
} catch (error) {
  for (const [name, output] of serviceLogs) console.error(name, output);
  throw error;
} finally {
  await Promise.allSettled(clients.map(client => client.close()));
  for (const child of children) child.kill("SIGTERM");
  await Promise.all(children.map(child => child.exitCode === null && child.signalCode === null
    ? new Promise(resolveExit => { child.once("exit", resolveExit); setTimeout(() => child.kill("SIGKILL"), 3000).unref(); })
    : undefined));
  await rm(scratch, { recursive: true, force: true });
}
