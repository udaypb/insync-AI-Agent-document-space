import { createServer } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { execFile } from "node:child_process";

const port = Number(process.env.PORT ?? 4000);


import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand, QueryCommand, DeleteCommand } from "@aws-sdk/lib-dynamodb";

// ── Local file-backed store (survives API restarts) ───────────────────────────
const STORE_PATH = join(process.cwd(), ".comments-store.json");

function loadStore(): Map<string, any[]> {
  try {
    if (existsSync(STORE_PATH)) {
      const raw = JSON.parse(readFileSync(STORE_PATH, "utf-8")) as Record<string, any[]>;
      return new Map(Object.entries(raw));
    }
  } catch { /* corrupt file — start fresh */ }
  return new Map();
}

function saveStore(store: Map<string, any[]>): void {
  try {
    const obj: Record<string, any[]> = {};
    store.forEach((v, k) => { obj[k] = v; });
    writeFileSync(STORE_PATH, JSON.stringify(obj, null, 2), "utf-8");
  } catch { /* non-fatal */ }
}

const commentsStore = loadStore();

// ── Workspace file-backed store ───────────────────────────────────────────────
type WorkspaceRecord = { workspaceId: string; name: string; isPersonal: boolean; createdAt: string };
const WORKSPACES_PATH = join(process.cwd(), ".workspaces-store.json");

function loadWorkspaces(): WorkspaceRecord[] {
  try {
    if (existsSync(WORKSPACES_PATH)) {
      return JSON.parse(readFileSync(WORKSPACES_PATH, "utf-8")) as WorkspaceRecord[];
    }
  } catch { /* corrupt file — start fresh */ }
  return [];
}

function saveWorkspaces(ws: WorkspaceRecord[]): void {
  try { writeFileSync(WORKSPACES_PATH, JSON.stringify(ws, null, 2), "utf-8"); }
  catch { /* non-fatal */ }
}

let workspacesStore = loadWorkspaces();
if (workspacesStore.length === 0) {
  workspacesStore = [{ workspaceId: "ws-demo", name: "Demo Workspace", isPersonal: true, createdAt: new Date().toISOString() }];
  saveWorkspaces(workspacesStore);
}

// ── Folder file-backed store ──────────────────────────────────────────────────
type FolderRecord = { folderId: string; workspaceId: string; parentFolderId: string | null; name: string; createdAt: string };
const FOLDERS_PATH = join(process.cwd(), ".folders-store.json");

function loadFolders(): FolderRecord[] {
  try {
    if (existsSync(FOLDERS_PATH)) {
      return JSON.parse(readFileSync(FOLDERS_PATH, "utf-8")) as FolderRecord[];
    }
  } catch { /* corrupt file — start fresh */ }
  return [];
}

function saveFolders(f: FolderRecord[]): void {
  try { writeFileSync(FOLDERS_PATH, JSON.stringify(f, null, 2), "utf-8"); }
  catch { /* non-fatal */ }
}

let foldersStore = loadFolders();

// ── Document file-backed store ────────────────────────────────────────────────
type DocumentRecord = { documentId: string; workspaceId: string; folderId: string | null; title: string; isArchived: boolean; createdAt: string; updatedAt: string; createdByUserId: string; template?: string; initialMarkdown?: string };
const DOCUMENTS_PATH = join(process.cwd(), ".documents-store.json");

const PRD_TEMPLATE_MARKDOWN = `# Product Requirements Document

## Summary
Briefly describe the product change, who it is for, and why it matters now.

## Problem
Describe the customer problem, current workflow, and the cost of not solving it.

## Goals
- [ ] Define the primary user outcome
- [ ] Identify the measurable business outcome
- [ ] Clarify what must be true for launch

## Non-Goals
- List work that is intentionally out of scope
- List adjacent requests that should not block this release

## Requirements
### Functional Requirements
- Requirement 1
- Requirement 2
- Requirement 3

### Permission and Audit Requirements
- [ ] Define who can view, edit, comment, and approve
- [ ] Define agent token scopes required
- [ ] Define audit events that must be visible

## Success Metrics
| Metric | Baseline | Target | Measurement source |
| --- | --- | --- | --- |
| Activation |  |  |  |
| Completion rate |  |  |  |

## Open Questions
- Question 1
- Question 2
`;

const DESIGN_TEMPLATE_MARKDOWN = `# Technical Design Document

## Overview
Describe the system change, the product requirement it supports, and the intended user experience.

## Architecture
Summarize the main components and how data moves through the system.

## Goals
- [ ] Preserve one canonical document state
- [ ] Keep browser and agent clients eventually convergent
- [ ] Maintain explicit permission checks and audit events

## Data Model
| Entity | Key fields | Notes |
| --- | --- | --- |
| Workspace | workspaceId, ownerId |  |
| Document | documentId, workspaceId, title |  |
| AuditEvent | eventId, actor, eventType, createdAt |  |

## API Changes
| Route | Method | Auth | Purpose |
| --- | --- | --- | --- |
| /api/... | GET/POST | role/scope |  |

## Security and Permissions
- [ ] Viewer/commenter/editor/owner behavior is defined
- [ ] Agent scopes are explicit
- [ ] Sensitive actions emit audit events
- [ ] Cross-workspace access is denied by default

## Test Plan
- Unit tests:
- Integration tests:
- E2E tests:
- Manual checks:
`;

function templateSeed(template?: string): { title?: string; markdown?: string } {
  if (template === "prd") return { title: "Product Requirements Document", markdown: PRD_TEMPLATE_MARKDOWN };
  if (template === "design") return { title: "Technical Design Document", markdown: DESIGN_TEMPLATE_MARKDOWN };
  return {};
}

function loadDocuments(): DocumentRecord[] {
  try {
    if (existsSync(DOCUMENTS_PATH)) {
      return JSON.parse(readFileSync(DOCUMENTS_PATH, "utf-8")) as DocumentRecord[];
    }
  } catch { /* corrupt file — start fresh */ }
  return [];
}

function saveDocuments(d: DocumentRecord[]): void {
  try { writeFileSync(DOCUMENTS_PATH, JSON.stringify(d, null, 2), "utf-8"); }
  catch { /* non-fatal */ }
}

let documentsStore = loadDocuments();

// ── ACL file-backed store ─────────────────────────────────────────────────────
// Shape: { [nodeId]: { [actorId]: permission } }

const VALID_PERMISSIONS = new Set(["owner", "admin", "edit", "propose", "comment", "read", "none"]);

const ACL_STORE_PATH = join(process.cwd(), ".acl-store.json");

function loadAclStore(): Record<string, Record<string, string>> {
  try {
    if (existsSync(ACL_STORE_PATH)) {
      return JSON.parse(readFileSync(ACL_STORE_PATH, "utf-8")) as Record<string, Record<string, string>>;
    }
  } catch { /* corrupt — start fresh */ }
  return {};
}

function saveAclStore(acl: Record<string, Record<string, string>>): void {
  try { writeFileSync(ACL_STORE_PATH, JSON.stringify(acl, null, 2), "utf-8"); }
  catch { /* non-fatal */ }
}

const aclStore = loadAclStore();

// ── Audit file-backed store ───────────────────────────────────────────────────
type AuditRecord = {
  eventId: string;
  workspaceId: string;
  documentId?: string;
  actor: { actorType: string; userId?: string; displayName?: string; agentId?: string; agentName?: string };
  eventType: string;
  createdAt: string;
};
const AUDIT_STORE_PATH = join(process.cwd(), ".audit-store.json");

function loadAuditStore(): AuditRecord[] {
  try {
    if (existsSync(AUDIT_STORE_PATH)) {
      return JSON.parse(readFileSync(AUDIT_STORE_PATH, "utf-8")) as AuditRecord[];
    }
  } catch { /* corrupt — start fresh */ }
  return [];
}

function saveAuditStore(a: AuditRecord[]): void {
  try { writeFileSync(AUDIT_STORE_PATH, JSON.stringify(a, null, 2), "utf-8"); }
  catch { /* non-fatal */ }
}

const auditStore = loadAuditStore();
// In-memory store for Device Authorization Flow (MVP)
const pendingDeviceAuths = new Map<string, {
  deviceCode: string;
  userCode: string;
  status: "pending" | "approved" | "expired";
  expiresAt: number;
  token?: string;
}>();

const tableName = process.env.TABLE_NAME;
const ddbDocClient = tableName
  ? DynamoDBDocumentClient.from(new DynamoDBClient({}))
  : null;

const setCorsHeaders = (response: any) => {
  response.setHeader("Access-Control-Allow-Origin", "*");
  response.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
  response.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, x-user-id");
};

async function recordAuditEvent(event: Omit<AuditRecord, "eventId" | "createdAt">) {
  const newEvent: AuditRecord = {
    ...event,
    eventId: randomUUID(),
    createdAt: new Date().toISOString(),
  };

  if (!tableName) {
    auditStore.push(newEvent);
    saveAuditStore(auditStore);
    return newEvent;
  }

  // DynamoDB path
  try {
    await ddbDocClient!.send(new PutCommand({
      TableName: tableName,
      Item: {
        PK: `DOC#${newEvent.documentId}`,
        SK: `AUDIT#${newEvent.eventId}`,
        ...newEvent
      }
    }));
  } catch (err) {
    console.error("Failed to write audit event to DDB", err);
  }
  return newEvent;
}

const server = createServer(async (request, response) => {
  setCorsHeaders(response);

  if (request.method === "OPTIONS") {
    response.writeHead(204);
    response.end();
    return;
  }

  if (request.url === "/health") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true, service: "api" }));
    return;
  }

  // Handle Comments API: /api/documents/:documentId/comments
  const commentsMatch = request.url?.match(/^\/api\/documents\/([^/]+)\/comments$/);
  if (commentsMatch) {
    const documentId = commentsMatch[1] as string;

    if (request.method === "GET") {

      if (!tableName) {
        // Fallback to local mock if no table configured
        const comments = commentsStore.get(documentId) || [];
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ comments }));
        return;
      }
      try {
        const { Items } = await ddbDocClient!.send(new QueryCommand({
          TableName: tableName,
          KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
          ExpressionAttributeValues: {
            ":pk": `DOC#${documentId}`,
            ":sk": "COMMENT#"
          }
        }));
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ comments: Items || [] }));
      } catch (error) {
        response.writeHead(500, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "DynamoDB Error" }));
      }
      return;

    }

    if (request.method === "POST") {
      let body = "";
      request.on("data", chunk => body += chunk.toString());
      request.on("end", async () => {
        try {
          const payload = JSON.parse(body);
          const newComment = {
            ...payload,
            createdAt: new Date().toISOString()
          };


          if (!tableName) {
            if (!commentsStore.has(documentId)) commentsStore.set(documentId, []);
            commentsStore.get(documentId)!.push(newComment);
            saveStore(commentsStore);

            await recordAuditEvent({
              workspaceId: "ws-demo",
              documentId,
              actor: newComment.author || { actorType: "human", userId: "demo-user", displayName: "Demo User" },
              eventType: "comment.created"
            });

            response.writeHead(201, { "content-type": "application/json" });
            response.end(JSON.stringify(newComment));
            return;
          }
          try {
            await ddbDocClient!.send(new PutCommand({
              TableName: tableName,
              Item: {
                PK: `DOC#${documentId}`,
                SK: `COMMENT#${newComment.commentId}`,
                ...newComment
              }
            }));

            await recordAuditEvent({
              workspaceId: "ws-demo",
              documentId,
              actor: newComment.author || { actorType: "human", userId: "demo-user", displayName: "Demo User" },
              eventType: "comment.created"
            });

            response.writeHead(201, { "content-type": "application/json" });
            response.end(JSON.stringify(newComment));
          } catch (err) {
            response.writeHead(500, { "content-type": "application/json" });
            response.end(JSON.stringify({ error: "DynamoDB Error" }));
          }

        } catch (err) {
          response.writeHead(400, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "invalid JSON" }));
        }
      });
      return;
    }
  }

  // Handle Comment PATCH/DELETE: /api/documents/:documentId/comments/:commentId
  const commentMatch = request.url?.match(/^\/api\/documents\/([^/]+)\/comments\/([^/]+)$/);
  if (commentMatch) {
    const documentId = commentMatch[1] as string;
    const commentId = commentMatch[2] as string;

    if (request.method === "PATCH") {
      let body = "";
      request.on("data", chunk => body += chunk.toString());
      request.on("end", () => {
        try {
          const { body: newBody, status, toggleReaction } = JSON.parse(body);
          if (!tableName) {
            const comments = commentsStore.get(documentId) || [];
            const idx = comments.findIndex(c => c.commentId === commentId);
            if (idx === -1) {
              response.writeHead(404, { "content-type": "application/json" });
              response.end(JSON.stringify({ error: "comment_not_found" }));
              return;
            }
            
            const updatedComment = { ...comments[idx] };
            if (newBody !== undefined) updatedComment.body = newBody;
            if (status !== undefined) updatedComment.status = status;
            
            if (toggleReaction) {
              const { emoji, userId } = toggleReaction;
              if (!updatedComment.reactions) updatedComment.reactions = {};
              if (!updatedComment.reactions[emoji]) updatedComment.reactions[emoji] = [];
              
              const userIdx = updatedComment.reactions[emoji].indexOf(userId);
              if (userIdx > -1) {
                updatedComment.reactions[emoji].splice(userIdx, 1);
              } else {
                updatedComment.reactions[emoji].push(userId);
              }
            }
            
            updatedComment.updatedAt = new Date().toISOString();
            comments[idx] = updatedComment;
            commentsStore.set(documentId, comments);
            saveStore(commentsStore);
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify(comments[idx]));
            return;
          }
          // DynamoDB path (future)
          response.writeHead(404, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "not_found" }));
        } catch {
          response.writeHead(400, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "invalid_json" }));
        }
      });
      return;
    }

    if (request.method === "DELETE") {
      const comments = commentsStore.get(documentId) || [];
      const nextComments = comments.filter(comment => comment.commentId !== commentId);

      if (nextComments.length === comments.length) {
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "comment_not_found" }));
        return;
      }

      commentsStore.set(documentId, nextComments);
      saveStore(commentsStore);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ success: true, commentId }));
      return;
    }
  }

  // ── GET /api/documents/:id/audit ─────────────────────────────────────────────
  const docAuditMatch = request.url?.match(/^\/api\/documents\/([^/]+)\/audit$/);
  if (docAuditMatch && request.method === "GET") {
    const documentId = docAuditMatch[1];

    if (!tableName) {
      const events = auditStore.filter(a => a.documentId === documentId);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ events }));
      return;
    }

    try {
      const { Items } = await ddbDocClient!.send(new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
        ExpressionAttributeValues: {
          ":pk": `DOC#${documentId}`,
          ":sk": "AUDIT#"
        }
      }));
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ events: Items || [] }));
    } catch (error) {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "DynamoDB Error" }));
    }
    return;
  }

  // Handle GET/PATCH/DELETE document metadata: /api/documents/:documentId
  const docMatch = request.url?.match(/^\/api\/documents\/([^/]+)$/);
  if (docMatch) {
    const docId = docMatch[1] as string;

    if (request.method === "GET") {
      const doc = documentsStore.find(d => d.documentId === docId);
      if (!doc) {
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "document_not_found" }));
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ document: doc }));
      return;
    }

    if (request.method === "PATCH") {
      let body = "";
      request.on("data", chunk => { body += chunk.toString(); });
      request.on("end", () => {
        try {
          const updates = JSON.parse(body) as Partial<Pick<DocumentRecord, "title" | "isArchived">>;
          const idx = documentsStore.findIndex(d => d.documentId === docId);
          if (idx === -1) {
            response.writeHead(404, { "content-type": "application/json" });
            response.end(JSON.stringify({ error: "document_not_found" }));
            return;
          }
          documentsStore[idx] = {
            ...documentsStore[idx]!,
            ...(updates.title !== undefined ? { title: updates.title } : {}),
            ...(updates.isArchived !== undefined ? { isArchived: updates.isArchived } : {}),
            updatedAt: new Date().toISOString(),
          };
          saveDocuments(documentsStore);
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ ok: true }));
        } catch {
          response.writeHead(400, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "invalid_json" }));
        }
      });
      return;
    }

    if (request.method === "DELETE") {
      const docExists = documentsStore.find(d => d.documentId === docId);
      if (!docExists) {
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "document_not_found" }));
        return;
      }
      documentsStore = documentsStore.filter(d => d.documentId !== docId);
      saveDocuments(documentsStore);
      delete aclStore[docId];
      saveAclStore(aclStore);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true }));
      return;
    }
  }

  // Handle Document Import via markitdown API: /api/import
  if (request.url === "/api/import" && request.method === "POST") {
    // Simplistic binary body parser for prototype
    const chunks: Buffer[] = [];
    request.on("data", chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    request.on("end", () => {
      const fileBuffer = Buffer.concat(chunks);
      // Determine file extension from content-type header or default to .tmp
      const contentType = request.headers["content-type"] || "";
      let ext = ".tmp";
      if (contentType.includes("html")) ext = ".html";
      else if (contentType.includes("wordprocessingml")) ext = ".docx";
      else if (contentType.includes("pdf")) ext = ".pdf";

      const tempPath = join("/tmp", `import_${Date.now()}${ext}`);
      writeFileSync(tempPath, fileBuffer);

      const apiDir = new URL('.', import.meta.url).pathname;
      const pyScript = join(apiDir, "../../../packages/markdown-py/cli.py");

      execFile("python3", [pyScript, tempPath], (error: any, stdout: string, stderr: string) => {
        try {
          unlinkSync(tempPath);
        } catch(e) {}

        if (error) {
          console.error("markitdown error:", stderr);
          response.writeHead(500, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "Conversion failed", details: stderr }));
          return;
        }

        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ markdown: stdout }));
      });
    });
    return;
  }

  // --- OAuth Device Authorization Flow (RFC 8628) ---
  
  if (request.url === "/api/oauth/device/code" && request.method === "POST") {
    const deviceCode = randomBytes(32).toString("hex");
    // Generate a simple 8-character user code (e.g. ABCD-1234)
    const charset = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let userCode = "";
    for (let i = 0; i < 8; i++) {
      if (i === 4) userCode += "-";
      userCode += charset.charAt(Math.floor(Math.random() * charset.length));
    }

    pendingDeviceAuths.set(deviceCode, {
      deviceCode,
      userCode,
      status: "pending",
      expiresAt: Date.now() + 15 * 60 * 1000, // 15 minutes
    });

    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      device_code: deviceCode,
      user_code: userCode,
      verification_uri: "http://localhost:3000/auth/device",
      expires_in: 900,
      interval: 5
    }));
    return;
  }

  if (request.url === "/api/oauth/device/token" && request.method === "POST") {
    let body = "";
    request.on("data", chunk => body += chunk.toString());
    request.on("end", () => {
      try {
        const payload = JSON.parse(body);
        const { device_code } = payload;
        const auth = pendingDeviceAuths.get(device_code);

        if (!auth) {
          response.writeHead(400, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "invalid_grant" }));
          return;
        }

        if (Date.now() > auth.expiresAt) {
          auth.status = "expired";
          response.writeHead(400, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "expired_token" }));
          return;
        }

        if (auth.status === "pending") {
          response.writeHead(400, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "authorization_pending" }));
          return;
        }

        if (auth.status === "approved" && auth.token) {
          // Success! Return the token
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({
            access_token: auth.token,
            token_type: "Bearer",
            expires_in: 3600
          }));
          // Remove it so it can't be reused
          pendingDeviceAuths.delete(device_code);
          return;
        }

      } catch (err) {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "invalid_request" }));
      }
    });
    return;
  }

  if (request.url === "/api/oauth/device/approve" && request.method === "POST") {
    let body = "";
    request.on("data", chunk => body += chunk.toString());
    request.on("end", () => {
      try {
        const payload = JSON.parse(body);
        const { user_code } = payload;
        
        let foundAuth = null;
        for (const [key, auth] of pendingDeviceAuths.entries()) {
          if (auth.userCode === user_code && auth.status === "pending" && Date.now() < auth.expiresAt) {
            foundAuth = auth;
            break;
          }
        }

        if (!foundAuth) {
          response.writeHead(400, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "invalid_code" }));
          return;
        }

        // Issue a dummy token for MVP
        foundAuth.status = "approved";
        foundAuth.token = "mcp_token_" + randomBytes(16).toString("hex");

        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ success: true }));
      } catch (err) {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "invalid_request" }));
      }
    });
    return;
  }

  // ── GET /api/workspaces ───────────────────────────────────────────────────────
  if (request.url === "/api/workspaces" && request.method === "GET") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ workspaces: workspacesStore }));
    return;
  }

  // ── POST /api/workspaces ──────────────────────────────────────────────────────
  if (request.url === "/api/workspaces" && request.method === "POST") {
    let body = "";
    request.on("data", chunk => { body += chunk.toString(); });
    request.on("end", () => {
      try {
        const { name } = JSON.parse(body) as { name?: string };
        if (!name) {
          response.writeHead(400, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "name is required" }));
          return;
        }
        const newWorkspace: WorkspaceRecord = {
          workspaceId: randomUUID(),
          name,
          isPersonal: false,
          createdAt: new Date().toISOString(),
        };
        workspacesStore.push(newWorkspace);
        saveWorkspaces(workspacesStore);
        response.writeHead(201, { "content-type": "application/json" });
        response.end(JSON.stringify(newWorkspace));
      } catch {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "invalid_json" }));
      }
    });
    return;
  }

  // ── GET /api/workspaces/:workspaceId ─────────────────────────────────────────
  const workspaceByIdMatch = request.url?.match(/^\/api\/workspaces\/([^/]+)$/);
  if (workspaceByIdMatch && request.method === "GET") {
    const wsId = workspaceByIdMatch[1] as string;
    const ws = workspacesStore.find(w => w.workspaceId === wsId);
    if (!ws) {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "workspace_not_found" }));
    } else {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ workspace: ws }));
    }
    return;
  }

  // ── GET /api/workspaces/:workspaceId/folders ──────────────────────────────────
  const workspaceFoldersMatch = request.url?.match(/^\/api\/workspaces\/([^/]+)\/folders$/);
  if (workspaceFoldersMatch) {
    const workspaceId = workspaceFoldersMatch[1] as string;

    if (request.method === "GET") {
      const folders = foldersStore.filter(f => f.workspaceId === workspaceId);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ folders }));
      return;
    }

    if (request.method === "POST") {
      let body = "";
      request.on("data", chunk => { body += chunk.toString(); });
      request.on("end", () => {
        try {
          const { name, parentFolderId } = JSON.parse(body) as { name?: string; parentFolderId?: string };
          if (!name) {
            response.writeHead(400, { "content-type": "application/json" });
            response.end(JSON.stringify({ error: "name is required" }));
            return;
          }
          const newFolder: FolderRecord = {
            folderId: randomUUID(),
            workspaceId,
            parentFolderId: parentFolderId ?? null,
            name,
            createdAt: new Date().toISOString(),
          };
          foldersStore.push(newFolder);
          saveFolders(foldersStore);
          response.writeHead(201, { "content-type": "application/json" });
          response.end(JSON.stringify(newFolder));
        } catch {
          response.writeHead(400, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "invalid_json" }));
        }
      });
      return;
    }
  }

  // ── DELETE /api/workspaces/:workspaceId/folders/:folderId ────────────────────
  const workspaceFolderDeleteMatch = request.url?.match(/^\/api\/workspaces\/([^/]+)\/folders\/([^/]+)$/);
  if (workspaceFolderDeleteMatch && request.method === "DELETE") {
    const folderId = workspaceFolderDeleteMatch[2] as string;
    foldersStore = foldersStore.filter(f => f.folderId !== folderId);
    // Null out parentFolderId on any child folders
    foldersStore = foldersStore.map(f =>
      f.parentFolderId === folderId ? { ...f, parentFolderId: null } : f
    );
    saveFolders(foldersStore);
    // Null out folderId on any documents in this folder
    documentsStore = documentsStore.map(d =>
      d.folderId === folderId ? { ...d, folderId: null } : d
    );
    saveDocuments(documentsStore);
    delete aclStore[folderId];
    saveAclStore(aclStore);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true }));
    return;
  }

  // ── PATCH /api/folders/:folderId/move ────────────────────────────────────────
  const folderMoveMatch = request.url?.match(/^\/api\/folders\/([^/]+)\/move$/);
  if (folderMoveMatch && request.method === "PATCH") {
    const folderId = folderMoveMatch[1] as string;
    let body = "";
    request.on("data", chunk => { body += chunk.toString(); });
    request.on("end", async () => {
      try {
        const { parentFolderId, workspaceId } = JSON.parse(body) as { parentFolderId: string | null; workspaceId?: string };
        const idx = foldersStore.findIndex(f => f.folderId === folderId);
        if (idx === -1) {
          response.writeHead(404, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "folder_not_found" }));
          return;
        }
        const sourceWorkspaceId = foldersStore[idx]!.workspaceId;
        const destinationWorkspaceId = workspaceId ?? sourceWorkspaceId;
        if (!workspacesStore.some(workspace => workspace.workspaceId === destinationWorkspaceId)) {
          response.writeHead(400, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "destination_workspace_invalid" }));
          return;
        }
        if (parentFolderId) {
          const destinationFolder = foldersStore.find(folder => folder.folderId === parentFolderId);
          if (!destinationFolder || destinationFolder.workspaceId !== destinationWorkspaceId) {
            response.writeHead(400, { "content-type": "application/json" });
            response.end(JSON.stringify({ error: "destination_folder_invalid" }));
            return;
          }
        }
        // Walk up the proposed parent chain — if we encounter folderId, it's a cycle
        let cursor = parentFolderId;
        while (cursor) {
          if (cursor === folderId) {
            response.writeHead(400, { "content-type": "application/json" });
            response.end(JSON.stringify({ error: "circular_reference" }));
            return;
          }
          const parent = foldersStore.find(f => f.folderId === cursor);
          cursor = parent?.parentFolderId ?? null;
        }
        const subtreeIds = new Set([folderId]);
        let addedDescendant = true;
        while (addedDescendant) {
          addedDescendant = false;
          for (const folder of foldersStore) {
            if (folder.workspaceId === sourceWorkspaceId && folder.parentFolderId && subtreeIds.has(folder.parentFolderId) && !subtreeIds.has(folder.folderId)) {
              subtreeIds.add(folder.folderId);
              addedDescendant = true;
            }
          }
        }
        foldersStore = foldersStore.map(folder => {
          if (!subtreeIds.has(folder.folderId)) return folder;
          return {
            ...folder,
            workspaceId: destinationWorkspaceId,
            parentFolderId: folder.folderId === folderId ? (parentFolderId ?? null) : folder.parentFolderId,
          };
        });
        documentsStore = documentsStore.map(document =>
          document.workspaceId === sourceWorkspaceId && document.folderId && subtreeIds.has(document.folderId)
            ? { ...document, workspaceId: destinationWorkspaceId, updatedAt: new Date().toISOString() }
            : document
        );
        saveFolders(foldersStore);
        saveDocuments(documentsStore);
        for (const document of documentsStore.filter(item => item.workspaceId === destinationWorkspaceId && item.folderId && subtreeIds.has(item.folderId))) {
          await recordAuditEvent({
            workspaceId: destinationWorkspaceId,
            documentId: document.documentId,
            actor: { actorType: "human", userId: "demo-user", displayName: "Demo User" },
            eventType: "document.folder_moved",
          });
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: true, folderId, workspaceId: destinationWorkspaceId, parentFolderId: parentFolderId ?? null }));
      } catch {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "invalid_json" }));
      }
    });
    return;
  }

  // ── PATCH /api/folders/:folderId ─────────────────────────────────────────────
  const folderUpdateMatch = request.url?.match(/^\/api\/folders\/([^/]+)$/);
  if (folderUpdateMatch && request.method === "PATCH") {
    const folderId = folderUpdateMatch[1] as string;
    let body = "";
    request.on("data", chunk => { body += chunk.toString(); });
    request.on("end", () => {
      try {
        const { name } = JSON.parse(body) as { name?: string };
        const trimmedName = name?.trim();
        const idx = foldersStore.findIndex(folder => folder.folderId === folderId);
        if (idx === -1) {
          response.writeHead(404, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "folder_not_found" }));
          return;
        }
        if (!trimmedName) {
          response.writeHead(400, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "folder_name_required" }));
          return;
        }
        foldersStore[idx] = { ...foldersStore[idx]!, name: trimmedName };
        saveFolders(foldersStore);
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ folderId, name: trimmedName }));
      } catch {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "invalid_json" }));
      }
    });
    return;
  }

  // ── GET /api/documents (list) ─────────────────────────────────────────────────
  if (request.url === "/api/documents" || request.url?.startsWith("/api/documents?")) {
    if (request.method === "GET") {
      const urlObj = new URL(request.url, "http://localhost");
      const workspaceId = urlObj.searchParams.get("workspaceId");
      const documents = workspaceId
        ? documentsStore.filter(d => d.workspaceId === workspaceId)
        : documentsStore;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ documents }));
      return;
    }

    if (request.method === "POST") {
      let body = "";
      request.on("data", chunk => { body += chunk.toString(); });
      request.on("end", async () => {
        try {
          const { title, workspaceId, template } = JSON.parse(body) as { title?: string; workspaceId?: string; template?: string };
          const resolvedWorkspaceId = workspaceId ?? "ws-demo";
          if (!workspacesStore.find(w => w.workspaceId === resolvedWorkspaceId)) {
            response.writeHead(400, { "content-type": "application/json" });
            response.end(JSON.stringify({ error: "workspace_not_found" }));
            return;
          }
          const now = new Date().toISOString();
          const seed = templateSeed(template);
          const newDoc: DocumentRecord = {
            documentId: randomUUID(),
            workspaceId: resolvedWorkspaceId,
            folderId: null,
            title: seed.title ?? title ?? "Untitled",
            isArchived: false,
            createdAt: now,
            updatedAt: now,
            createdByUserId: "demo-user",
            ...(template ? { template } : {}),
            ...(seed.markdown ? { initialMarkdown: seed.markdown } : {}),
          };
          documentsStore.push(newDoc);
          saveDocuments(documentsStore);

          await recordAuditEvent({
            workspaceId: resolvedWorkspaceId,
            documentId: newDoc.documentId,
            actor: { actorType: "human", userId: "demo-user", displayName: "Demo User" },
            eventType: "document.created"
          });

          response.writeHead(201, { "content-type": "application/json" });
          response.end(JSON.stringify(newDoc));
        } catch {
          response.writeHead(400, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "invalid_json" }));
        }
      });
      return;
    }
  }

  // ── PATCH /api/documents/:id/move ────────────────────────────────────────────
  const docMoveMatch = request.url?.match(/^\/api\/documents\/([^/]+)\/move$/);
  if (docMoveMatch && request.method === "PATCH") {
    const docId = docMoveMatch[1] as string;
    let body = "";
    request.on("data", chunk => { body += chunk.toString(); });
    request.on("end", async () => {
      try {
        const { folderId, workspaceId } = JSON.parse(body) as { folderId?: string | null; workspaceId?: string };
        const idx = documentsStore.findIndex(d => d.documentId === docId);
        if (idx === -1) {
          response.writeHead(404, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "document_not_found" }));
          return;
        }
        const destinationWorkspaceId = workspaceId ?? documentsStore[idx]!.workspaceId;
        if (!workspacesStore.some(workspace => workspace.workspaceId === destinationWorkspaceId)) {
          response.writeHead(400, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "destination_workspace_invalid" }));
          return;
        }
        if (folderId) {
          const destinationFolder = foldersStore.find(folder => folder.folderId === folderId);
          if (!destinationFolder || destinationFolder.workspaceId !== destinationWorkspaceId) {
            response.writeHead(400, { "content-type": "application/json" });
            response.end(JSON.stringify({ error: "destination_folder_invalid" }));
            return;
          }
        }
        documentsStore[idx] = {
          ...documentsStore[idx]!,
          folderId: folderId !== undefined ? (folderId ?? null) : documentsStore[idx]!.folderId,
          workspaceId: destinationWorkspaceId,
          updatedAt: new Date().toISOString(),
        };
        saveDocuments(documentsStore);
        await recordAuditEvent({
          workspaceId: destinationWorkspaceId,
          documentId: docId,
          actor: { actorType: "human", userId: "demo-user", displayName: "Demo User" },
          eventType: "document.moved",
        });
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: true, documentId: docId, workspaceId: destinationWorkspaceId, folderId: folderId ?? null }));
      } catch {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "invalid_json" }));
      }
    });
    return;
  }

  // ── GET /api/acl — return full ACL map ──────────────────────────────────────
  if (request.url === "/api/acl" && request.method === "GET") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ acl: aclStore }));
    return;
  }

  // ── PATCH /api/acl — set one actor's permission on one node ─────────────────
  // Body: { nodeId: string, actorId: string, permission: string }
  if (request.url === "/api/acl" && request.method === "PATCH") {
    let body = "";
    request.on("data", chunk => { body += chunk.toString(); });
    request.on("end", () => {
      try {
        const { nodeId, actorId, permission } = JSON.parse(body) as {
          nodeId?: string; actorId?: string; permission?: string;
        };
        if (!nodeId || !actorId || !permission) {
          response.writeHead(400, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "nodeId, actorId and permission are required" }));
          return;
        }
        if (!VALID_PERMISSIONS.has(permission)) {
          response.writeHead(400, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: `invalid permission; must be one of: ${[...VALID_PERMISSIONS].join(", ")}` }));
          return;
        }
        if (!aclStore[nodeId]) aclStore[nodeId] = {};
        aclStore[nodeId]![actorId] = permission;
        saveAclStore(aclStore);
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: true, nodeId, actorId, permission }));
      } catch {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "invalid_json" }));
      }
    });
    return;
  }

  // ── Agent lease stubs ────────────────────────────────────────────────────────
  if (request.url === "/api/auth/leases/pending" && request.method === "GET") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ pendingLeases: [] }));
    return;
  }
  const leaseConfirmMatch = request.url?.match(/^\/api\/auth\/lease\/([^/]+)\/confirm$/);
  if (leaseConfirmMatch && request.method === "POST") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true }));
    return;
  }

  response.writeHead(404, { "content-type": "application/json" });
  response.end(JSON.stringify({ error: "not_found" }));
});

server.listen(port, () => {
  console.log(`insync api listening on ${port}`);
});
