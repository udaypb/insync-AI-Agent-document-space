// Isolated real API + MCP + canonical Rust sync direct-write acceptance gate.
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
const scratch = await mkdtemp(join(tmpdir(), "insync-persona-edit-"));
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
  for (let i = 0; i < 200; i++) {
    if (child.exitCode !== null) throw Error(`${name} exited ${logs}`);
    try {
      if ((await fetch(`${url}${healthPath}`)).ok) return child;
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
async function oauth(human, workspaceId, write) {
  const redirectUri = "http://127.0.0.1/callback";
  const client = await request(
    "/oauth/register",
    null,
    { client_name: "Direct edit E2E", redirect_uris: [redirectUri] },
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
  const client = new Client({ name: "direct-edit-e2e", version: "1" });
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
async function denied(client, args, code) {
  await assert.rejects(
    () => call(client, "insync.documents.apply_markdown", args),
    new RegExp(code),
  );
}
function assertOperationDiff(event, before, after, marker, unchangedMarkers) {
  assert.equal(event.diffDetail, "complete", "trusted sync recorded this operation's diff");
  assert.ok(Array.isArray(event.diff));
  const auditLines = (value) => value && !value.endsWith("\n") ? `${value}\n` : value;
  const reconstruct = (excluded) => event.diff
    .filter((part) => part.operation !== excluded)
    .map((part) => part.value).join("");
  assert.equal(reconstruct("insert"), auditLines(before), "audit reconstructs exact operation input");
  assert.equal(reconstruct("delete"), auditLines(after), "audit reconstructs exact canonical result");
  const changed = event.diff.filter((part) => part.operation !== "equal").map((part) => part.value).join("");
  assert.ok(changed.includes(marker), "persona insertion appears in changed lines");
  for (const unchanged of unchangedMarkers)
    assert.ok(!changed.includes(unchanged), "pre-existing content is not attributed to the persona operation");
}
try {
  await start("API", "python3", ["apps/api/main.py"], apiUrl);
  await start(
    "sync",
    process.env.INSYNC_SYNC_BINARY ?? join(root, "target/debug/insync-sync"),
    [],
    syncUrl,
  );
  await start("MCP", process.execPath, ["apps/mcp/dist/index.js"], mcpUrl);
  const human = (await request("/api/auth/demo-session", null, {}, "POST", 201))
    .token;
  const workspace = await request(
    "/api/workspaces",
    human,
    { name: "Direct edit gate" },
    "POST",
    201,
  );
  const doc = await request(
    "/api/documents",
    human,
    {
      workspaceId: workspace.workspaceId,
      title: "Persona direct edit",
    },
    "POST",
    201,
  );
  const token = await oauth(human, workspace.workspaceId, true),
    client = await connect(token),
    identity = await call(client, "insync.agent.whoami");
  const grantBody = {
    connectionId: identity.connection.connectionId,
    agentProfileId: identity.persona.agentProfileId,
    nodeType: "document",
    nodeId: doc.documentId,
    capability: "edit",
  };
  await request("/api/connector/v1/grants", human, grantBody, "POST", 400);
  const grant = (
    await request(
      "/api/connector/v1/grants",
      human,
      { ...grantBody, confirmDirectEdit: true },
      "POST",
      201,
    )
  ).grant;
  const defaultContext = (
    await call(client, "insync.documents.connect", {
      documentId: doc.documentId,
    })
  ).context;
  assert.ok(
    !defaultContext.scopes.includes("documents:write"),
    "default context excludes write",
  );
  const context = (
    await call(client, "insync.documents.connect", {
      documentId: doc.documentId,
      requestedScopes: ["documents:read", "documents:write"],
    })
  ).context;
  const before = (
    await call(client, "insync.documents.read_markdown", {
      contextId: context.contextId,
    })
  ).document;

  await request(`/api/documents/${doc.documentId}/markdown`, human, {
    baseMarkdownHash: before.markdownHash,
    nextMarkdown: "# Direct edit baseline",
  });
  let editors = [];
  if (webUrl) {
    Object.assign(env, {
      NODE_ENV: "development",
      NEXT_PUBLIC_AUTH_PROVIDER: "dev",
      NEXT_PUBLIC_API_URL: apiUrl,
      NEXT_PUBLIC_SYNC_URL: syncUrl.replace("http:", "ws:"),
      NEXT_PUBLIC_MCP_URL: mcpUrl,
      NEXT_TELEMETRY_DISABLED: "1",
      NODE_PATH: join(root, "node_modules/.pnpm/node_modules"),
    });
    await start(
      "web",
      process.execPath,
      [
        "apps/web/node_modules/next/dist/bin/next",
        "dev",
        "apps/web",
        "--hostname",
        "127.0.0.1",
        "--port",
        new URL(webUrl).port,
      ],
      webUrl,
      "/",
    );
    const { chromium } = await import("playwright");
    browser = await chromium.launch();
    for (let i = 0; i < 2; i++) {
      const browserContext = await browser.newContext();
      await browserContext.route(`${webUrl}/api/auth/me`, async (route) =>
        route.fulfill({
          response: await route.fetch({ url: `${apiUrl}/api/auth/me` }),
        }),
      );
      await browserContext.addInitScript((token) => {
        localStorage.setItem("insync_auth_mode", "demo");
        localStorage.setItem("insync_demo_session_token", token);
      }, human);
      const page = await browserContext.newPage();
      page.on("pageerror", (error) => console.error("browser", error));
      await page.goto(`${webUrl}/document/?id=${doc.documentId}`);
      const editor = page
        .getByRole("region", { name: "Rich Text editor" })
        .locator(".ProseMirror");
      await editor.waitFor({ timeout: 30000 });
      await editor
        .getByText("Direct edit baseline", { exact: true })
        .waitFor({ timeout: 30000 });
      editors.push(editor);
    }
  }
  const current = (
    await call(client, "insync.documents.read_markdown", {
      contextId: context.contextId,
    })
  ).document;
  const newline = String.fromCharCode(10);
  const marker = `Persona direct edit ${randomBytes(5).toString("hex")}`;
  const nextMarkdown = [current.markdown.trimEnd(), "", marker, ""].join(
    newline,
  );
  const args = {
    contextId: context.contextId,
    baseMarkdownHash: current.markdownHash,
    nextMarkdown,
  };
  await denied(
    client,
    { ...args, contextId: defaultContext.contextId },
    "insufficient_document_scope",
  );
  const applied = await call(client, "insync.documents.apply_markdown", args);
  assert.equal(applied.applyReport.status, "applied");
  const after = (
    await call(client, "insync.documents.read_markdown", {
      contextId: context.contextId,
    })
  ).document;
  assert.equal(after.markdown.trimEnd(), nextMarkdown.trimEnd());
  if (editors.length) {
    for (const editor of editors)
      await editor
        .getByText(marker, { exact: true })
        .waitFor({ timeout: 20000 });
    assert.equal(await editors[0].innerText(), await editors[1].innerText());
    console.log(
      "ok - two real browser contexts converge after the account persona CRDT write",
    );
  }
  const audit = await request(`/api/documents/${doc.documentId}/audit`, human);
  const events = audit.audit.filter((e) => e.eventType === "mcp.direct_write");
  assert.equal(events.length, 1);
  assert.equal(events[0].actor.actorType, "agent");
  assert.equal(events[0].actor.connectionId, identity.connection.connectionId);
  assert.equal(events[0].actor.agentProfileId, identity.persona.agentProfileId);
  assertOperationDiff(events[0], current.markdown, after.markdown, marker, ["Direct edit baseline"]);
  await denied(client, args, "409|conflict|changed");
  assert.deepEqual(
    await request(`/api/documents/${doc.documentId}/audit`, human),
    audit,
    "stale apply creates no audit",
  );
  // An intervening human mutation must stay outside the next persona operation.
  const peerMarker = `Human peer edit ${randomBytes(5).toString("hex")}`;
  await request(`/api/documents/${doc.documentId}/markdown`, human, {
    baseMarkdownHash: after.markdownHash,
    nextMarkdown: `${after.markdown.trimEnd()}\n\n${peerMarker}`,
  });
  const intervening = (await call(client, "insync.documents.read_markdown", {
    contextId: context.contextId,
  })).document;
  const secondMarker = `Second persona edit ${randomBytes(5).toString("hex")}`;
  const secondArgs = { ...args, baseMarkdownHash: intervening.markdownHash,
    nextMarkdown: `${intervening.markdown.trimEnd()}\n\n${secondMarker}` };
  await call(client, "insync.documents.apply_markdown", secondArgs);
  const final = (await call(client, "insync.documents.read_markdown", {
    contextId: context.contextId,
  })).document;
  assert.equal(final.markdown.trimEnd(), secondArgs.nextMarkdown);
  const finalAudit = await request(`/api/documents/${doc.documentId}/audit`, human);
  const finalEvents = finalAudit.audit.filter((event) => event.eventType === "mcp.direct_write");
  assert.equal(finalEvents.length, 2);
  assert.deepEqual(finalEvents.find((event) => event.id === events[0].id), events[0], "first operation remains immutable");
  const secondEvent = finalEvents.find((event) => event.id !== events[0].id);
  assert.equal(secondEvent.actor.actorType, "agent");
  assert.equal(secondEvent.actor.connectionId, identity.connection.connectionId);
  assert.equal(secondEvent.actor.agentProfileId, identity.persona.agentProfileId);
  assertOperationDiff(secondEvent, intervening.markdown, final.markdown, secondMarker,
    ["Direct edit baseline", marker, peerMarker]);
  for (const editor of editors) {
    await editor.getByText(peerMarker, { exact: true }).waitFor({ timeout: 20000 });
    await editor.getByText(secondMarker, { exact: true }).waitFor({ timeout: 20000 });
  }
  if (editors.length) assert.equal(await editors[0].innerText(), await editors[1].innerText());
  console.log("ok - two exact persona operation diffs exclude intervening human changes and reconstruct canonical states");
  await request(`/api/connector/v1/grants/${grant.grantId}/revoke`, human, {});
  await denied(
    client,
    { ...secondArgs, baseMarkdownHash: final.markdownHash, nextMarkdown: `${final.markdown}\n\nDenied edit` },
    "document_grant_revoked",
  );
  assert.deepEqual(await request(`/api/documents/${doc.documentId}/audit`, human), finalAudit,
    "revoked apply creates no audit");
  const canonical = await fetch(
    `${syncUrl}/documents/${doc.documentId}/markdown`,
    { headers: { "x-insync-service-token": secret } },
  );
  assert.equal(canonical.status, 200);
  assert.equal(
    (await canonical.json()).markdown.trimEnd(),
    final.markdown.trimEnd(),
  );
  console.log(
    "ok - explicit OAuth and persona/document confirmation, default context denial, canonical CRDT apply, exact agent audit, stale rejection, active-context revocation",
  );
} catch (error) {
  for (const [name, output] of serviceLogs) console.error(name, output);
  throw error;
} finally {
  await browser?.close();
  await Promise.allSettled(clients.map((c) => c.close()));
  for (const child of children) child.kill("SIGTERM");
  await Promise.all(
    children.map((c) =>
      c.exitCode === null
        ? new Promise((r) => {
            c.once("exit", r);
            setTimeout(() => c.kill("SIGKILL"), 3000).unref();
          })
        : undefined,
    ),
  );
  await rm(scratch, { recursive: true, force: true });
}
