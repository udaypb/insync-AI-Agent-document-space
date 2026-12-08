// Isolated real API + MCP + canonical Rust sync proposal-rejection acceptance gate.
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
const scratch = await mkdtemp(join(tmpdir(), "insync-proposal-rejection-"));
const children = [],
  clients = [];
const serviceLogs = new Map();
let browser;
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
const webUrl =
  process.env.INSYNC_E2E_BROWSER === "1"
    ? `http://127.0.0.1:${await port()}`
    : null;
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
  INSYNC_ALLOWED_ORIGINS: webUrl ?? "",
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
  const deadline = performance.now() + 20000;
  while (performance.now() < deadline) {
    if (child.exitCode !== null) throw Error(`${name} exited ${logs}`);
    try {
      if ((await fetch(`${url}${healthPath}`, { signal: AbortSignal.timeout(1000) })).ok) return child;
    } catch {}
    await delay(100);
  }
  throw Error(`${name} startup ${logs}`);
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
async function oauth(human, workspaceId) {
  const redirectUri = "http://127.0.0.1/callback";
  const client = await request(
    "/oauth/register",
    null,
    { client_name: "Proposal rejection E2E", redirect_uris: [redirectUri] },
    "POST",
    201,
  );
  const verifier = randomBytes(48).toString("base64url");
  const query = new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: redirectUri,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    scope: "documents:list documents:request_access documents:read documents:comment documents:propose_edit",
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
  const approved = await request("/oauth/approve", human, {
    requestId,
    workspaceId,
    decision: "approve",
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
  const client = new Client({ name: "proposal-rejection-e2e", version: "1" });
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
try {
  await start("API", "python3", ["apps/api/main.py"], apiUrl);
  await start("sync", process.env.INSYNC_E2E_SYNC_BINARY ?? join(root, "target/debug/insync-sync"), [], syncUrl);
  await start("MCP", process.execPath, ["apps/mcp/dist/index.js"], mcpUrl);
  const human = (await request("/api/auth/demo-session", null, {}, "POST", 201)).token;
  const owner = (await request("/api/auth/me", human)).user;
  const workspace = await request("/api/workspaces", human, { name: "Rejection gate" }, "POST", 201);
  const doc = await request("/api/documents", human, {
    workspaceId: workspace.workspaceId, title: "Human rejection gate",
  }, "POST", 201);
  const base = `/api/documents/${doc.documentId}`;
  const client = await connect(await oauth(human, workspace.workspaceId));
  const identity = await call(client, "insync.agent.whoami");
  await request("/api/connector/v1/grants", human, {
    connectionId: identity.connection.connectionId,
    agentProfileId: identity.persona.agentProfileId,
    nodeType: "document", nodeId: doc.documentId, capability: "propose_edit",
  }, "POST", 201);
  const context = (await call(client, "insync.documents.connect", { documentId: doc.documentId })).context;
  assert.ok(!context.scopes.includes("documents:write"));
  const read = async () => (await call(client, "insync.documents.read_markdown", { contextId: context.contextId })).document;
  const initial = await read();
  await request(`${base}/markdown`, human, {
    baseMarkdownHash: initial.markdownHash, nextMarkdown: "# Rejection baseline\n\nKeep this human content.\n",
  });
  const editors = [];
  if (webUrl) {
    Object.assign(env, {
      NODE_ENV: "development", NEXT_PUBLIC_AUTH_PROVIDER: "dev",
      NEXT_PUBLIC_API_URL: apiUrl, NEXT_PUBLIC_SYNC_URL: syncUrl.replace("http:", "ws:"),
      NEXT_PUBLIC_MCP_URL: mcpUrl, NEXT_TELEMETRY_DISABLED: "1",
      NODE_PATH: join(root, "node_modules/.pnpm/node_modules"),
    });
    await start("web", process.execPath, ["apps/web/node_modules/next/dist/bin/next", "dev", "apps/web",
      "--hostname", "127.0.0.1", "--port", new URL(webUrl).port], webUrl, "/");
    const { chromium } = await import("playwright");
    browser = await chromium.launch();
    for (let i = 0; i < 2; i++) {
      const browserContext = await browser.newContext();
      await browserContext.route(`${webUrl}/api/auth/me`, async (route) =>
        route.fulfill({ response: await route.fetch({ url: `${apiUrl}/api/auth/me` }) }));
      await browserContext.addInitScript((token) => {
        localStorage.setItem("insync_auth_mode", "demo");
        localStorage.setItem("insync_demo_session_token", token);
      }, human);
      const page = await browserContext.newPage();
      await page.goto(`${webUrl}/document/?id=${doc.documentId}`);
      const editor = page.getByRole("region", { name: "Rich Text editor" }).locator(".ProseMirror");
      await editor.getByText("Keep this human content.", { exact: true }).waitFor({ timeout: 30000 });
      editors.push({ page, editor, before: await editor.innerText() });
    }
  }
  const before = await read();
  const marker = `Rejected agent text ${randomBytes(6).toString("hex")}`;
  const proposal = (await call(client, "insync.documents.propose_markdown_patch", {
    contextId: context.contextId, nextMarkdown: `${before.markdown.trimEnd()}\n\n${marker}\n`,
  })).proposal;
  assert.equal(proposal.status, "pending");
  assert.equal(proposal.actor.actorType, "agent");
  assert.equal(proposal.actor.agentId, identity.persona.agentProfileId);
  assert.equal(proposal.actor.agentName, "Proposal rejection E2E");
  assert.equal(proposal.actor.connectionId, identity.connection.connectionId);
  assert.equal(proposal.actor.agentProfileId, identity.persona.agentProfileId);
  const decisionPath = `${base}/proposals/${proposal.proposalId}`;
  const audit = async () => (await request(`${base}/audit`, human)).audit;
  const pendingAudit = await audit();
  const pendingProposals = await request(`${base}/proposals`, human);
  const viewer = (await request("/api/auth/demo-session", null, {}, "POST", 201)).token;
  const viewerUser = (await request("/api/auth/me", viewer)).user;
  await request(`${base}/shares`, human, { userId: viewerUser.userId, displayName: viewerUser.displayName, role: "viewer" }, "POST", 201);
  // Sharing itself creates an audit event, so take the denial baseline afterward.
  const denialAudit = await audit();
  await request(`${decisionPath}/reject`, viewer, {}, "POST", 403);
  const unrelated = (await request("/api/auth/demo-session", null, {}, "POST", 201)).token;
  await request(`${decisionPath}/reject`, unrelated, {}, "POST", 403);
  await request(`${decisionPath}/reject`, await oauth(human, workspace.workspaceId), {}, "POST", 401);
  assert.deepEqual(await audit(), denialAudit, "denied decisions create no audit");
  assert.deepEqual(await request(`${base}/proposals`, human), pendingProposals, "denied decisions preserve pending proposal");
  assert.equal((await read()).markdownHash, before.markdownHash);
  console.log("ok - real OAuth proposal and viewer, unrelated human, and agent decision denial");
  let rejected;
  if (editors.length) {
    const { page } = editors[0];
    await page.getByRole("button", { name: "Open edits panel", exact: true }).click();
    const card = page.locator(".proposalCard").filter({ hasText: marker });
    await card.getByText(proposal.actor.agentName, { exact: true }).waitFor({ timeout: 20000 });
    const responsePromise = page.waitForResponse((response) => response.url() === `${apiUrl}${decisionPath}/reject` && response.request().method() === "POST");
    await card.getByRole("button", { name: "Reject", exact: true }).click();
    const response = await responsePromise;
    assert.equal(response.status(), 200);
    rejected = await response.json();
    await page.getByText("No pending proposals.", { exact: true }).waitFor({ timeout: 10000 });
    console.log("ok - owner rejects the visible named-agent proposal through the real browser button");
  } else rejected = await request(`${decisionPath}/reject`, human, {});
  assert.equal(rejected.proposal.status, "rejected");
  assert.equal(rejected.proposal.reviewState, "resolved");
  assert.equal(rejected.proposal.decidedByUserId, owner.userId);
  assert.equal(rejected.applyReport.status, "not_applied");
  assert.equal(rejected.applyReport.appliedPatchCount, 0);
  const resolvedProposals = await request(`${base}/proposals`, human);
  const persisted = resolvedProposals.proposals.find((item) => item.proposalId === proposal.proposalId);
  assert.equal(persisted.status, "rejected");
  assert.equal(persisted.decidedByUserId, owner.userId);
  const afterAudit = await audit();
  const created = pendingAudit.filter((item) => item.eventType === "block.proposed" && item.payload?.proposalId === proposal.proposalId);
  const decisions = afterAudit.filter((item) => item.eventType === "block.proposal.rejected" && item.payload?.proposalId === proposal.proposalId);
  assert.equal(created.length, 1);
  const proposer = created[0].actor;
  for (const key of ["actorType", "agentId", "connectionId", "connectionCreatedAt", "agentProfileId", "personaName", "integrationType", "displayName"])
    assert.equal(proposer[key], proposal.actor[key], `proposal audit ${key}`);
  assert.equal(proposer.humanOwner, owner.userId);
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].actor.actorType, "human");
  assert.equal(decisions[0].actor.userId, owner.userId);
  assert.equal(decisions[0].actor.displayName, owner.displayName);
  assert.deepEqual(decisions[0].payload.proposerActor, proposer);
  for (const action of ["reject", "accept"]) {
    const result = await request(`${decisionPath}/${action}`, human, {}, "POST", 400);
    assert.equal(result.error, "proposal_already_resolved");
  }
  assert.deepEqual(await audit(), afterAudit, "resolved decision retries add no audit");
  assert.deepEqual(await request(`${base}/proposals`, human), resolvedProposals, "resolved retries preserve proposal");
  const after = await read();
  assert.equal(after.markdown, before.markdown);
  assert.equal(after.markdownHash, before.markdownHash);
  const canonicalResponse = await fetch(`${syncUrl}/documents/${doc.documentId}/markdown`, {
    headers: { "x-insync-service-token": secret }, signal: AbortSignal.timeout(10000),
  });
  assert.equal(canonicalResponse.status, 200);
  const canonical = await canonicalResponse.json();
  assert.equal(canonical.markdown, before.markdown);
  assert.equal(canonical.markdownHash, before.markdownHash);
  for (const { editor, before: text } of editors) {
    assert.equal(await editor.innerText(), text);
    assert.ok(!(await editor.innerText()).includes(marker));
  }
  console.log(`ok - persisted rejection, exact human/proposer audit, terminal decision guards, unchanged canonical Markdown/hash${editors.length ? " and both browser editors" : " (service-only)"}`);
} catch (error) {
  for (const [name, output] of serviceLogs) console.error(name, output);
  throw error;
} finally {
  await browser?.close();
  await Promise.allSettled(clients.map((c) => c.close()));
  for (const child of children) child.kill("SIGTERM");
  await Promise.all(children.map((child) => child.exitCode === null && child.signalCode === null
    ? new Promise((resolveExit) => {
      child.once("exit", resolveExit);
      setTimeout(() => child.kill("SIGKILL"), 3000).unref();
    }) : undefined));
  await rm(scratch, { recursive: true, force: true });
}
