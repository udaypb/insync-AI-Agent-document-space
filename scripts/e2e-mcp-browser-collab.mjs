import assert from "node:assert/strict";
import { chromium } from "playwright";
import { Client } from "../apps/mcp/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { StreamableHTTPClientTransport } from "../apps/mcp/node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js";

const API_URL = process.env.E2E_API_URL ?? "http://127.0.0.1:4000";
const WEB_URL = process.env.E2E_WEB_URL ?? "http://localhost:3000";
const MCP_URL = process.env.E2E_MCP_URL ?? "http://localhost:4002";
const HUMAN_TOKEN = process.env.E2E_HUMAN_TOKEN ?? "dev:demo-user";
const SERVICE_TOKEN = process.env.INTERNAL_SERVICE_TOKEN ?? "test-service-token";

function headers() {
  return {
    "Authorization": `Bearer ${HUMAN_TOKEN}`,
    "Content-Type": "application/json",
  };
}

async function api(path, options = {}) {
  const response = await fetch(`${API_URL}${path}`, {
    ...options,
    headers: { ...headers(), ...(options.headers ?? {}) },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`${options.method ?? "GET"} ${path} failed: ${response.status} ${JSON.stringify(body)}`);
  }
  return body;
}

function toolText(result) {
  const item = result?.content?.find((entry) => entry.type === "text");
  assert.ok(item?.text, "tool result must include text content");
  return JSON.parse(item.text);
}

async function createQuickLink(docId, capability) {
  const link = await api(`/api/documents/${encodeURIComponent(docId)}/agent-link`, {
    method: "POST",
    body: JSON.stringify({ capability }),
  });
  const token = link.token?.tokenId;
  assert.ok(token, `${capability} quick-link token returned`);
  return token;
}

async function connectQuickLinkClient(docId, token, name) {
  const client = new Client({ name, version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(
    new URL(`${MCP_URL}/mcp/doc/${encodeURIComponent(docId)}?token=${encodeURIComponent(token)}`),
  );
  await client.connect(transport);
  return client;
}

async function toolNames(client) {
  const result = await client.listTools();
  return result.tools.map((tool) => tool.name).sort();
}

async function expectTools(client, expected, forbidden) {
  const names = await toolNames(client);
  for (const name of expected) {
    assert.ok(names.includes(name), `${name} should be exposed`);
  }
  for (const name of forbidden) {
    assert.ok(!names.includes(name), `${name} should not be exposed`);
  }
}

async function expectToolRejected(client, name, args) {
  await assert.rejects(
    () => client.callTool({ name, arguments: args }),
    (error) => {
      assert.match(String(error?.message ?? error), /not found|Tool not found|Method not found|Unknown tool|Invalid request/i);
      return true;
    },
    `${name} should reject for this capability`,
  );
}

async function main() {
  const workspace = await api("/api/workspaces", {
    method: "POST",
    body: JSON.stringify({ name: `MCP Browser E2E ${Date.now()}` }),
  });
  const workspaceId = workspace.workspace?.workspaceId ?? workspace.workspaceId ?? workspace.id;
  assert.ok(workspaceId, "workspace id returned");

  const document = await api("/api/documents", {
    method: "POST",
    body: JSON.stringify({ workspaceId, title: "MCP Browser Collaboration E2E" }),
  });
  const doc = document.document ?? document;
  const docId = doc.documentId ?? doc.id;
  assert.ok(docId, "document id returned");

  const projection = await api(`/api/documents/${encodeURIComponent(docId)}/markdown`);
  await api(`/api/documents/${encodeURIComponent(docId)}/markdown`, {
    method: "POST",
    body: JSON.stringify({
      baseMarkdownHash: projection.markdownHash,
      nextMarkdown: "# Launch Plan\n\nAlpha browser line.\n\nBeta agent line.",
    }),
  });

  const readToken = await createQuickLink(docId, "read");
  const publicValidation = await fetch(`${API_URL}/api/agent-link/validate?token=${encodeURIComponent(readToken)}`)
    .then(async (response) => ({ status: response.status, body: await response.json() }));
  assert.equal(publicValidation.status, 200);
  assert.equal(publicValidation.body.token.documentId, docId);
  assert.equal(publicValidation.body.token.capability, undefined);
  assert.equal(publicValidation.body.token.scopes, undefined);

  const internalValidation = await fetch(`${API_URL}/api/agent-link/validate?token=${encodeURIComponent(readToken)}`, {
    headers: { "x-insync-service-token": SERVICE_TOKEN },
  }).then(async (response) => ({ status: response.status, body: await response.json() }));
  assert.equal(internalValidation.status, 200);
  assert.equal(internalValidation.body.token.capability, "read");
  assert.deepEqual(internalValidation.body.token.scopes, ["documents:read"]);

  const commentToken = await createQuickLink(docId, "comment");
  const proposeToken = await createQuickLink(docId, "propose_edit");
  const editToken = await createQuickLink(docId, "edit");

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  await context.addInitScript((tokenValue) => {
    window.localStorage.setItem("insync_dev_auth_token", tokenValue);
    window.localStorage.setItem("insync_user_id", "demo-user");
    window.localStorage.setItem("insync_display_name", "Demo User");
  }, HUMAN_TOKEN);

  const pageA = await context.newPage();
  const pageB = await context.newPage();
  await Promise.all([
    pageA.goto(`${WEB_URL}/document?id=${encodeURIComponent(docId)}`, { waitUntil: "domcontentloaded" }),
    pageB.goto(`${WEB_URL}/document?id=${encodeURIComponent(docId)}`, { waitUntil: "domcontentloaded" }),
  ]);
  await Promise.all([
    pageA.getByText("Beta agent line.").waitFor({ timeout: 20_000 }),
    pageB.getByText("Beta agent line.").waitFor({ timeout: 20_000 }),
  ]);

  const readClient = await connectQuickLinkClient(docId, readToken, "insync-e2e-read-agent");
  await expectTools(
    readClient,
    ["insync.document.read"],
    ["insync.document.comment", "insync.document.propose_edit", "insync.document.read_blocks", "insync.document.edit_block", "insync.document.append_block", "insync.document.rewrite"],
  );
  const readDoc = toolText(await readClient.callTool({ name: "insync.document.read", arguments: {} }));
  assert.equal(readDoc.markdown.includes("Beta agent line."), true);
  await expectToolRejected(readClient, "insync.document.comment", { text: "read cannot comment" });
  await readClient.close();

  const commentClient = await connectQuickLinkClient(docId, commentToken, "insync-e2e-comment-agent");
  await expectTools(
    commentClient,
    ["insync.document.read", "insync.document.comment"],
    ["insync.document.propose_edit", "insync.document.read_blocks", "insync.document.edit_block", "insync.document.append_block", "insync.document.rewrite"],
  );
  const commentResult = toolText(await commentClient.callTool({
    name: "insync.document.comment",
    arguments: { text: "Comment-cap quick link can comment.", quotedText: "Beta agent line." },
  }));
  assert.ok(commentResult.comment ?? commentResult.commentId ?? commentResult.id, "comment quick link creates a comment");
  await expectToolRejected(commentClient, "insync.document.propose_edit", { patches: [] });
  await commentClient.close();

  const proposeClient = await connectQuickLinkClient(docId, proposeToken, "insync-e2e-propose-agent");
  await expectTools(
    proposeClient,
    ["insync.document.read", "insync.document.comment", "insync.document.propose_edit", "insync.document.read_blocks"],
    ["insync.document.edit_block", "insync.document.append_block", "insync.document.rewrite"],
  );
  const proposeBlocks = toolText(await proposeClient.callTool({ name: "insync.document.read_blocks", arguments: {} }));
  const proposeTarget = proposeBlocks.blocks.find((block) => block.markdown === "Alpha browser line.");
  assert.ok(proposeTarget?.blockId, "propose target has stable blockId");
  const proposalResult = toolText(await proposeClient.callTool({
    name: "insync.document.propose_edit",
    arguments: {
      patches: [{
        blockId: proposeTarget.blockId,
        blockIndex: proposeTarget.index,
        beforeMarkdown: proposeTarget.markdown,
        afterMarkdown: "Alpha proposed line.",
        fingerprint: proposeTarget.fingerprint,
      }],
      rationale: "Capability E2E proposal.",
    },
  }));
  assert.ok(proposalResult.proposal ?? proposalResult.proposalId ?? proposalResult.id, "propose quick link creates a proposal");
  await expectToolRejected(proposeClient, "insync.document.edit_block", {
    blockId: proposeTarget.blockId,
    expectedFingerprint: proposeTarget.fingerprint,
    nextMarkdown: "propose cannot direct edit",
  });
  await proposeClient.close();

  const client = await connectQuickLinkClient(docId, editToken, "insync-e2e-edit-agent");
  await expectTools(
    client,
    ["insync.document.read", "insync.document.comment", "insync.document.propose_edit", "insync.document.read_blocks", "insync.document.edit_block", "insync.document.append_block", "insync.document.rewrite"],
    [],
  );

  const blocks = toolText(await client.callTool({ name: "insync.document.read_blocks", arguments: {} }));
  const target = blocks.blocks.find((block) => block.markdown === "Beta agent line.");
  assert.ok(target?.blockId, "target block has stable blockId");
  assert.equal(blocks.blockIdStability, "stable_sync_attr");

  const edit = toolText(await client.callTool({
    name: "insync.document.edit_block",
    arguments: {
      blockId: target.blockId,
      expectedFingerprint: target.fingerprint,
      textReplacement: {
        beforeText: "Beta agent line.",
        afterText: "Beta MCP edited line.",
      },
    },
  }));
  assert.equal(edit.status, "applied");
  assert.equal(edit.preservationReport?.strategy, "text_only_same_block_carry_forward");

  await Promise.all([
    pageA.getByText("Beta MCP edited line.").waitFor({ timeout: 20_000 }),
    pageB.getByText("Beta MCP edited line.").waitFor({ timeout: 20_000 }),
  ]);

  const stale = toolText(await client.callTool({
    name: "insync.document.edit_block",
    arguments: {
      blockId: target.blockId,
      expectedFingerprint: target.fingerprint,
      nextMarkdown: "This stale write must fail.",
    },
  }));
  assert.equal(stale.error, "block_changed");

  await client.close();
  await browser.close();
  console.log(JSON.stringify({ ok: true, workspaceId, docId, editedBlockId: target.blockId, checkedCapabilities: ["read", "comment", "propose_edit", "edit"] }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
