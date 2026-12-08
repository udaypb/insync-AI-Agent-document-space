import assert from "node:assert/strict";
import test from "node:test";
import {
  selectResourceURL,
  type OAuthClientProvider,
} from "@modelcontextprotocol/sdk/client/auth.js";

const metadata = {
  resource: "https://insyncdocs.com/mcp",
  authorization_servers: ["https://insyncdocs.com"],
  bearer_methods_supported: ["header"],
};

// Resource selection only reads the optional validateResourceURL hook. Leaving
// it unset exercises the SDK's default security check, without an auth bypass.
const provider = {} as OAuthClientProvider;

test("canonical account MCP URL matches the advertised OAuth resource", async () => {
  const resource = await selectResourceURL("https://insyncdocs.com/mcp", provider, metadata);
  assert.equal(resource?.href, metadata.resource);
});

test("legacy HTTP EC2 document URL reproduces the SDK resource mismatch", async () => {
  const legacyUrl = "http://legacy-host.example.com/mcp/doc/doc-1ae605e7?cap=edit";
  await assert.rejects(
    selectResourceURL(legacyUrl, provider, metadata),
    { message: `Protected resource ${metadata.resource} does not match expected ${legacyUrl} (or origin)` },
  );
});

test("OAuth resource selection rejects changed schemes, hosts, ports, and sibling paths", async () => {
  for (const url of [
    "http://insyncdocs.com/mcp",
    "https://other.example/mcp",
    "https://insyncdocs.com:8443/mcp",
    "https://insyncdocs.com/mcp-other",
  ]) {
    await assert.rejects(selectResourceURL(url, provider, metadata), /does not match expected/);
  }
});
