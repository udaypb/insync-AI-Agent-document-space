import { safeAgentLabel } from "../../lib/agent-label.js";
import type { DiffChunk } from "./line-changes.js";

export type HumanActor = {
  actorType: "human";
  userId: string;
  displayName: string;
  email?: string;
  sessionId?: string;
};

export type AgentActor = {
  actorType: "agent";
  agentId: string;
  agentType: string;
  modelName: string | null;
  displayName: string;
  cap: string;
  sessionId: string | null;
  humanOwner: string | null;
  connectionId?: string | null;
  connectionCreatedAt?: string | null;
  agentProfileId?: string | null;
  personaName?: string | null;
  integrationType?: "connector" | "quick_link" | "legacy";
};

export type Actor = HumanActor | AgentActor;

export type AuditHistoryEvent = {
  id: string;
  actorType: "human" | "agent";
  actorId?: string;
  name: string;
  action: string;
  createdAt: string;
  lastEditedAt?: string;
  status?: "live" | "done" | "cancelled";
  diff?: DiffChunk[];
  lineChanges?: unknown;
  snapshotKey?: string;
  diffDetail?: "complete" | "unavailable" | "size_limit";
  location?: {
    sectionTitle?: string;
    charOffset?: number;
    lineIndex?: number;
  };
  eventType?: string;
  actor?: Actor;
  connectionId?: string | null;
  connectionCreatedAt?: string | null;
  agentProfileId?: string | null;
  personaName?: string | null;
  integrationType?: "connector" | "quick_link" | "legacy";
  timestamp?: string;
  payload?: Record<string, unknown>;
  decision?: {
    outcome: "accepted" | "rejected";
    decidedBy: Actor;
    decidedAt: string;
  };
};

export type HistoryItem = {
  id: string;
  type: "human" | "agent";
  name: string;
  /** Short relative time label e.g. "2m ago" */
  time: string;
  /** Full exact timestamp for display */
  exactTime: string;
  /** ISO string for sorting/grouping */
  isoTime: string;
  action: string;
  /** Human-readable action label */
  actionLabel: string;
  /** Short category label for scan-friendly history cards. */
  eventKindLabel: string;
  /** Readable content preview extracted from audit payload or diff. */
  preview?: string;
  previewLabel?: string;
  timestamp: number;
  diff?: DiffChunk[];
  lineChanges?: unknown;
  snapshotKey?: string;
  diffDetail?: "complete" | "unavailable" | "size_limit";
  actorId?: string;
  /** Inline snippet — first insert/delete trimmed to ~120 chars */
  snippet?: string;
  snippetOp?: "insert" | "delete";
  /** Number of changed characters, excluding equal/context chunks. */
  changeSize: number;
  status?: string;
  location?: AuditHistoryEvent["location"];
  eventType?: string;
  actor?: Actor;
  connectionId?: string | null;
  connectionCreatedAt?: string | null;
  agentProfileId?: string | null;
  personaName?: string | null;
  integrationType?: "connector" | "quick_link" | "legacy";
  payload?: Record<string, unknown>;
  agentProvenanceRole?: "actor" | "proposer";
  relatedAgentId?: string;
  decision?: {
    outcome: "accepted" | "rejected";
    decidedBy: Actor;
    decidedAt: string;
  };
  createdAt: string;
};

// ── Relative time ──────────────────────────────────────────────────────────

export function relativeTime(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  const s = Math.floor(ms / 1000);
  if (s < 60) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 7) return `${d}d ago`;
  return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

export function exactTime(iso: string): string {
  return new Date(iso).toLocaleString([], {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function historyActorKey(event: HistoryItem): string | undefined {
  const id = event.actor?.actorType === "agent"
    ? event.actor.agentId
    : event.actor?.userId;
  const identity = id || event.actorId || (event.type === "agent" ? event.agentProfileId : undefined);
  return identity ? `${event.type}:${identity}` : undefined;
}

export function historyRelatedAgentKey(event: HistoryItem): string | undefined {
  if (event.type === "agent") return historyActorKey(event);
  if (event.relatedAgentId) return `agent:${event.relatedAgentId}`;
  return undefined;
}

// ── Action label ───────────────────────────────────────────────────────────

const EVENT_LABELS: Record<string, string> = {
  "audit.viewed":             "Viewed audit log",
  "document.edit":            "Edited document",
  "document.edited":          "Edited document",
  "block.edited":             "Edited document",
  "document.created":         "Created document",
  "document.deleted":         "Deleted document",
  "document.renamed":         "Renamed document",
  "document.viewed":          "Viewed document",
  "comment.created":          "Added a comment",
  "comment.added":            "Added a comment",
  "comment.resolved":         "Resolved comment",
  "comment.deleted":          "Deleted a comment",
  "comment.replied":          "Replied to comment",
  "comment.reply":            "Replied to comment",
  "comment.edited":           "Edited comment",
  "comment.reaction.added":   "Reacted to comment",
  "comment.reaction.removed": "Removed comment reaction",
  "block.proposed":           "Proposed an edit",
  "proposed_edit.created":    "Proposed an edit",
  "block.proposal.accepted":  "Accepted proposal",
  "proposed_edit.accepted":   "Accepted proposal",
  "block.proposal.rejected":  "Rejected proposal",
  "proposed_edit.rejected":   "Rejected proposal",
  "format.changed":           "Changed formatting",
  "document.format.changed":  "Changed formatting",
  "document.mark.changed":    "Changed formatting",
  "document.selection.changed": "Changed selection",
  "document.imported":        "Imported Markdown",
  "document.exported":        "Exported Markdown",
  "collaborator.added":       "Added collaborator",
  "collaborator.removed":     "Removed collaborator",
  "grant.updated":            "Updated access grant",
  "grant.created":            "Granted access",
  "grant.revoked":            "Revoked access",
  "token.created":            "Created MCP token",
  "token.revoked":            "Revoked MCP token",
  "mcp_token.created":        "Created MCP token",
  "mcp_token.revoked":        "Revoked MCP token",
  "mcp.token.created":        "Created MCP token",
  "mcp.token.reused":         "Reused MCP token",
  "mcp.token.revoked":        "Revoked MCP token",
  "permission.changed":       "Changed permissions",
  "permission.granted":       "Granted permissions",
  "permission.revoked":       "Revoked permissions",
  "mcp.direct_write":         "Agent wrote directly",
  "mcp.documents.list":       "Listed documents through MCP",
  "mcp.documents.read_markdown": "Read Markdown through MCP",
  "mcp.documents.comment":    "Commented through MCP",
  "mcp.documents.propose_markdown_patch": "Proposed edit through MCP",
  "mcp.documents.apply_markdown": "Applied Markdown through MCP",
  "agent.connected":          "Agent connected",
  "agent.disconnected":       "Agent disconnected",
};

const HIDDEN_EDITOR_HISTORY_EVENT_TYPES = new Set([
  // Access-control audit rows belong in sharing/audit surfaces, not the
  // document content history feed.
  "document.shared",
  "document.access.revoked",
  "grant.created",
  "grant.revoked",
  "mcp.token.created",
  "mcp.token.reused",
  "mcp.token.revoked",
  "permission.changed",
]);

// Matches the sync service's diff-summary action strings, e.g. `Added: "foo"`
// or `Removed: "bar"` — these embed the exact same text that also gets
// pulled into item.preview/item.snippet below. Detected here so the
// headline never echoes content that's already shown once in the quoted
// preview box.
const CONTENT_ECHO_ACTION_RE = /^\s*(Added|Inserted|Deleted|Removed)[^"]*"[\s\S]+"\s*$/i;

function actionLabel(eventType: string | undefined, fallback: string): string {
  if (eventType && EVENT_LABELS[eventType]) return EVENT_LABELS[eventType]!;
  if (eventType) {
    const tail = eventType.split(".").filter(Boolean).pop();
    if (tail) return tail.replace(/_/g, " ").replace(/\b\w/g, (m) => m.toUpperCase());
  }
  if (!fallback) return "Activity";
  // No eventType to key off of (older/edit-history entries omit it) — if the
  // raw action already carries the edited text inline, show a generic
  // headline instead of duplicating that text here.
  if (CONTENT_ECHO_ACTION_RE.test(fallback)) return "Edited document";
  // Capitalise the fallback string from the backend
  return fallback.charAt(0).toUpperCase() + fallback.slice(1);
}

function eventKindLabel(eventType: string | undefined): string {
  if (!eventType) return "Activity";
  if (eventType.startsWith("comment.")) return "Comment";
  if (eventType.includes("proposal") || eventType.includes("proposed")) return "Proposal";
  if (eventType.startsWith("document.") || eventType.startsWith("block.") || eventType.startsWith("format.")) return "Document";
  if (eventType.startsWith("agent.") || eventType.startsWith("mcp.")) return "Agent";
  if (
    eventType.includes("collaborator") ||
    eventType.includes("grant") ||
    eventType.includes("permission") ||
    eventType.includes("token")
  ) return "Access";
  return "Activity";
}

// ── Diff snippet ───────────────────────────────────────────────────────────

const SNIPPET_MAX = 120;
const PREVIEW_MAX = 180;

function truncateAtWord(text: string, max: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= max) return normalized;
  const clipped = normalized.slice(0, max).trimEnd();
  const lastSpace = clipped.lastIndexOf(" ");
  return `${(lastSpace > 40 ? clipped.slice(0, lastSpace) : clipped).trimEnd()}…`;
}

function extractSnippet(diff: Array<{ operation: string; value: string }>): { text: string; op: "insert" | "delete" } | null {
  // Prefer the latest insert; fall back to latest delete. Whole-document
  // diffs can include earlier changed hunks before the user's newest line.
  const reversed = [...diff].reverse();
  const first = reversed.find(d => d.operation === "insert") ?? reversed.find(d => d.operation === "delete");
  if (!first) return null;
  const text = first.value.replace(/\n+/g, " ").trim();
  if (!text) return null;
  return {
    text: truncateAtWord(text, SNIPPET_MAX),
    op: first.operation as "insert" | "delete",
  };
}

function snippetFromAction(action: string): { text: string; op: "insert" | "delete" } | null {
  const match = action.match(/^\s*(Added|Inserted|Deleted|Removed)[^"]*"([\s\S]+)"\s*$/i);
  if (!match) return null;
  const verb = match[1]!.toLowerCase();
  const text = match[2]!.replace(/\n+/g, " ").trim();
  if (!text) return null;
  return {
    text: truncateAtWord(text, SNIPPET_MAX),
    op: verb === "deleted" || verb === "removed" ? "delete" : "insert",
  };
}

function changeSize(diff: Array<{ operation: string; value: string }> | undefined): number {
  return diff
    ?.filter(d => d.operation !== "equal")
    .reduce((sum, d) => sum + (d.value?.length ?? 0), 0) ?? 0;
}

function stringFromPayload(payload: Record<string, unknown> | undefined, keys: string[]): string | undefined {
  if (!payload) return undefined;
  for (const key of keys) {
    const value = payload[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function truncatePreview(text: string, max = 180): string {
  return truncateAtWord(text, max);
}

const SENSITIVE_PAYLOAD_KEY = /(token|secret|credential|authorization|cookie|session|bearer|api[_-]?key|password)/i;
const SAFE_PAYLOAD_PREVIEW_KEYS = new Set([
  "bodyExcerpt",
  "commentId",
  "decision",
  "documentId",
  "eventId",
  "fromRole",
  "grantId",
  "lineIndex",
  "modelName",
  "outcome",
  "proposalId",
  "quotedText",
  "role",
  "sectionTitle",
  "summary",
  "targetActorId",
  "targetActorType",
  "toRole",
  "workspaceId",
]);

function redactPayloadValue(key: string, value: unknown): unknown {
  if (SENSITIVE_PAYLOAD_KEY.test(key)) return "[redacted]";
  if (typeof value === "string") return truncatePreview(value, PREVIEW_MAX);
  if (Array.isArray(value)) return value.map((entry, index) => redactPayloadValue(`${key}.${index}`, entry));
  if (value && typeof value === "object") return redactAuditPayload(value as Record<string, unknown>);
  return value;
}

function redactAuditPayload(payload: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!payload) return undefined;
  const redacted: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (!SAFE_PAYLOAD_PREVIEW_KEYS.has(key) && SENSITIVE_PAYLOAD_KEY.test(key)) {
      redacted[key] = "[redacted]";
      continue;
    }
    if (SAFE_PAYLOAD_PREVIEW_KEYS.has(key) || typeof value !== "object") {
      redacted[key] = redactPayloadValue(key, value);
    }
  }
  return redacted;
}

function previewFromEvent(event: AuditHistoryEvent, snippet: { text: string; op: "insert" | "delete" } | null): { label: string; text: string } | null {
  const body = stringFromPayload(event.payload, ["bodyExcerpt", "body", "commentBody", "replyBody"]);
  if (body) return { label: "Comment", text: truncatePreview(body) };

  const quoted = stringFromPayload(event.payload, ["quotedText", "selectedText"]);
  if (quoted) return { label: "Selected text", text: truncatePreview(quoted) };

  const rationale = stringFromPayload(event.payload, ["rationale", "summary"]);
  if (rationale) return { label: "Details", text: truncatePreview(rationale) };

  if (snippet) {
    return {
      label: snippet.op === "delete" ? "Removed text" : "Added text",
      text: truncatePreview(snippet.text),
    };
  }

  return null;
}

function actorIdentity(event: AuditHistoryEvent): string | undefined {
  if (event.actorId) return event.actorId;
  if (event.actor?.actorType === "human") return event.actor.userId;
  if (event.actor?.actorType === "agent") return event.actor.agentId;
  return undefined;
}

// ── Main builder ───────────────────────────────────────────────────────────

export function buildHistoryList(
  events: AuditHistoryEvent[],
  collaborators: any[],
  currentUserId?: string | null,
  currentDisplayName?: string | null,
  currentSessionToken?: string | null,
): HistoryItem[] {
  const flatList = events
    .filter((event) => (
      event.status !== "live"
      && event.status !== "cancelled"
      && !HIDDEN_EDITOR_HISTORY_EVENT_TYPES.has(event.eventType ?? "")
    ))
    .map((event) => {
      const effectiveTime = event.timestamp ?? event.lastEditedAt ?? event.createdAt;
      const legacySessionName = currentSessionToken
        ? `${currentSessionToken.slice(0, 8)}…`
        : null;
      const eventActorId = actorIdentity(event);
      const actorDisplayName = event.actor && "displayName" in event.actor
        ? event.actor.displayName
        : undefined;
      const isCurrentActor =
        (eventActorId && eventActorId === currentUserId)
        || (event.actorType === "human" && currentDisplayName && (event.name === currentDisplayName || actorDisplayName === currentDisplayName))
        || (legacySessionName && event.name === legacySessionName);
      let finalName = isCurrentActor ? "You" : event.name;
      if (!isCurrentActor && actorDisplayName) {
        finalName = actorDisplayName;
      }

      if (!isCurrentActor && !actorDisplayName && eventActorId) {
        if (event.actorType === "agent") {
          let collab = collaborators.find(c => c.type === "agent" && c.id === eventActorId);
          if (!collab && eventActorId.startsWith("doclink:")) {
            collab = collaborators.find(c => c.type === "agent" && c.accessType === "quick_link");
          }
          if (collab && "agentName" in collab) finalName = collab.agentName;
        } else if (event.actorType === "human") {
          const collab = collaborators.find(c => c.type === "human" && c.id === eventActorId);
          if (collab && "displayName" in collab) finalName = collab.displayName;
        }
      }

      if (event.actorType === "agent") {
        finalName = safeAgentLabel([finalName], "AI agent", eventActorId, event.actor && "connectionId" in event.actor ? event.actor.connectionId : undefined);
      }

      // Local demo auth creates opaque user-* ids. If no collaborator/profile has
      // resolved the name, show the current demo user label instead of leaking the id.
      const hasRawDemoUserName = /^user-[a-z0-9]+$/.test(finalName);
      const hasRawDemoActorId = /^user-[a-z0-9]+$/.test(eventActorId ?? "");
      if (isCurrentActor) {
        finalName = "You";
      } else if (!finalName || hasRawDemoUserName || (event.actorType === "human" && hasRawDemoActorId && !actorDisplayName)) {
        finalName = event.actorType === "human"
          ? (currentDisplayName || "You")
          : (finalName || "Unknown");
      }

      const changeDiff = event.diff?.filter(d => d.operation !== "equal") ?? [];
      const snippet = snippetFromAction(event.action) ?? (changeDiff.length ? extractSnippet(changeDiff) : null);
      const preview = previewFromEvent(event, snippet);
      const safePayload = redactAuditPayload(event.payload);

      const item: HistoryItem = {
        id: event.id,
        type: event.actorType,
        name: finalName,
        time: relativeTime(effectiveTime),
        exactTime: exactTime(effectiveTime),
        isoTime: effectiveTime,
        action: event.action,
        actionLabel: actionLabel(event.eventType, event.action),
        eventKindLabel: eventKindLabel(event.eventType),
        timestamp: new Date(effectiveTime).getTime(),
        changeSize: changeSize(event.diff),
        createdAt: event.createdAt,
      };
      if (event.diff !== undefined) item.diff = event.diff;
      if (event.lineChanges !== undefined) item.lineChanges = event.lineChanges;
      if (event.snapshotKey) item.snapshotKey = event.snapshotKey;
      if (event.diffDetail) item.diffDetail = event.diffDetail;
      if (eventActorId) item.actorId = eventActorId;
      if (snippet) { item.snippet = snippet.text; item.snippetOp = snippet.op; }
      if (preview) { item.preview = preview.text; item.previewLabel = preview.label; }
      if (event.status !== undefined) item.status = event.status;
      if (event.location !== undefined) item.location = event.location;
      if (event.eventType !== undefined) item.eventType = event.eventType;
      if (event.actor !== undefined) item.actor = event.actor;
      const proposer = event.payload?.proposerActor;
      const relatedAgent = proposer && typeof proposer === "object" && !Array.isArray(proposer)
        && (proposer as { actorType?: unknown }).actorType === "agent"
        ? proposer as Partial<AgentActor>
        : undefined;
      if (event.actorType === "agent" || relatedAgent) {
        const agent = event.actor?.actorType === "agent" ? event.actor : relatedAgent;
        if (agent?.agentId) item.relatedAgentId = agent.agentId;
        item.connectionId = agent?.connectionId ?? event.connectionId ?? null;
        item.connectionCreatedAt = agent?.connectionCreatedAt ?? event.connectionCreatedAt ?? null;
        item.agentProfileId = agent?.agentProfileId ?? event.agentProfileId ?? null;
        item.personaName = agent?.personaName ?? event.personaName ?? null;
        item.integrationType = agent?.integrationType ?? event.integrationType ?? "legacy";
        item.agentProvenanceRole = event.actorType === "agent" ? "actor" : "proposer";
      }
      if (safePayload !== undefined) item.payload = safePayload;
      if (event.decision !== undefined) item.decision = event.decision;
      return item;
    })
    .sort((a, b) => b.timestamp - a.timestamp);

  // Merge proposal chains — accepted/rejected events fold into the original proposal item
  const proposalMap = new Map<string, HistoryItem>();
  const merged: HistoryItem[] = [];
  for (const item of flatList) {
    const proposalId = (item.payload as any)?.proposalId as string | undefined;
    if ((item.eventType === "block.proposed" || item.eventType === "proposed_edit.created") && proposalId) {
      proposalMap.set(proposalId, item);
      merged.push(item);
    } else if (
      (
        item.eventType === "block.proposal.accepted" ||
        item.eventType === "block.proposal.rejected" ||
        item.eventType === "proposed_edit.accepted" ||
        item.eventType === "proposed_edit.rejected"
      ) &&
      proposalId &&
      proposalMap.has(proposalId)
    ) {
      const proposalItem = proposalMap.get(proposalId)!;
      proposalItem.decision = {
        outcome: item.eventType.endsWith(".accepted") ? "accepted" : "rejected",
        decidedBy: item.actor ?? { actorType: "human", userId: "", displayName: item.name },
        decidedAt: item.createdAt,
      };
    } else {
      merged.push(item);
    }
  }
  return merged;
}
