import { exactTime, type HistoryItem } from "./history-model.js";
import { safeAgentLabel } from "../../lib/agent-label.js";

export type DiffChunk = {
  operation: "insert" | "delete" | "equal";
  value: string;
  oldIndex?: number | null;
  newIndex?: number | null;
  old_index?: number | null;
  new_index?: number | null;
};

export type DiffLineChange = {
  lineChangeId: string;
  operation: "insert" | "delete";
  text: string;
  oldLineIndex?: number | null;
  newLineIndex?: number | null;
  actor?: { actorType?: string; displayName?: string; agentName?: string; modelName?: string | null };
  actorId?: string;
  actorDisplayName?: string;
  changedAt: string;
  bucketId?: string;
  eventId?: string;
};

export type DiffLineGroup = {
  key: string;
  operation: "insert" | "delete";
  actorName: string;
  actorType: string;
  changedAt: string;
  exactTime: string;
  lines: DiffLineChange[];
};

export function diffLineIndex(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function splitDiffLines(value: string): string[] {
  const lines = value.split(/\r\n|\n|\r/);
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  return lines;
}

// Derives line-level change rows directly from a raw diff (insert/delete chunks).
// This is the always-available fallback: it only depends on the diff itself and the
// triggering history event, never on backend-computed line metadata, so it can't be
// broken by an upstream shape change.
export function lineChangesFromDiff(changes: DiffChunk[], evt: HistoryItem | undefined): DiffLineChange[] {
  const changedAt = evt?.isoTime ?? evt?.createdAt ?? new Date().toISOString();
  const actorName = evt?.name ?? "Unknown";
  const fallbackActor: DiffLineChange["actor"] = evt?.type
    ? { actorType: evt.type, displayName: actorName }
    : { displayName: actorName };
  const actor = evt?.actor ? { ...evt.actor } : fallbackActor;
  return changes.flatMap((chunk, hunkIndex) => {
    if (chunk.operation !== "insert" && chunk.operation !== "delete") return [];
    const operation: "insert" | "delete" = chunk.operation;
    const oldIndex = diffLineIndex(chunk.oldIndex ?? chunk.old_index);
    const newIndex = diffLineIndex(chunk.newIndex ?? chunk.new_index);
    return splitDiffLines(chunk.value).map((text, lineIndex) => {
      const lineChange: DiffLineChange = {
        lineChangeId: `${evt?.id ?? "diff"}:${hunkIndex}:${lineIndex}`,
        operation,
        text,
        oldLineIndex: oldIndex == null ? null : oldIndex + lineIndex,
        newLineIndex: newIndex == null ? null : newIndex + lineIndex,
        actor,
        actorDisplayName: actorName,
        changedAt,
      };
      const actorId = evt?.actor?.actorType === "agent" ? evt.actor.agentId : evt?.actor?.userId ?? evt?.actorId;
      if (actorId) lineChange.actorId = actorId;
      if (evt?.id) lineChange.eventId = evt.id;
      return lineChange;
    });
  });
}

// The backend may return a pre-existing `lineChanges` value from a legacy audit
// row shape (recorded before this field existed in its current form, or written
// by an older code path). It's passed through largely unchecked server-side, so
// the frontend can't trust its shape — an array of malformed/partial entries, or
// something that isn't an array at all. Rather than let a bad shape crash the
// diff modal (`line.text.trimEnd()` on a missing text field, etc.), normalize it
// here: unknown shapes yield an empty result and the caller falls back to
// deriving line changes from the raw diff instead of showing broken output.
export function normalizeBackendLineChanges(raw: unknown): DiffLineChange[] {
  if (!Array.isArray(raw)) return [];
  const out: DiffLineChange[] = [];
  raw.forEach((entry, index) => {
    if (!entry || typeof entry !== "object") return;
    const line = entry as Record<string, unknown>;
    const operation = line.operation;
    if (operation !== "insert" && operation !== "delete") return;
    const text = line.text;
    if (typeof text !== "string") return;
    const changedAt = typeof line.changedAt === "string" ? line.changedAt : "";
    const lineChangeId = typeof line.lineChangeId === "string" ? line.lineChangeId : `legacy:${index}`;
    const lineChange: DiffLineChange = { lineChangeId, operation, text, changedAt };
    const oldLineIndex = diffLineIndex(line.oldLineIndex ?? line.old_line_index);
    const newLineIndex = diffLineIndex(line.newLineIndex ?? line.new_line_index);
    if (oldLineIndex !== undefined) lineChange.oldLineIndex = oldLineIndex;
    if (newLineIndex !== undefined) lineChange.newLineIndex = newLineIndex;
    const actor = line.actor && typeof line.actor === "object" ? (line.actor as DiffLineChange["actor"]) : undefined;
    if (actor) lineChange.actor = actor;
    if (typeof line.actorId === "string") lineChange.actorId = line.actorId;
    if (typeof line.actorDisplayName === "string") lineChange.actorDisplayName = line.actorDisplayName;
    if (typeof line.bucketId === "string") lineChange.bucketId = line.bucketId;
    if (typeof line.eventId === "string") lineChange.eventId = line.eventId;
    out.push(lineChange);
  });
  return out;
}

export function groupLineChanges(lineChanges: DiffLineChange[]): DiffLineGroup[] {
  const groups: DiffLineGroup[] = [];
  for (const line of lineChanges) {
    const actorType = line.actor?.actorType || "human";
    const actorName = actorType === "agent"
      ? safeAgentLabel([line.actorDisplayName, line.actor?.displayName, line.actor?.agentName], "AI agent", line.actorId)
      : line.actorDisplayName || line.actor?.displayName || line.actorId || "Unknown";
    const key = `${line.changedAt}|${line.actorId ?? actorName}|${actorType}|${line.operation}`;
    const last = groups[groups.length - 1];
    if (last?.key === key) {
      last.lines.push(line);
      continue;
    }
    groups.push({
      key,
      operation: line.operation,
      actorName,
      actorType,
      changedAt: line.changedAt,
      exactTime: exactTime(line.changedAt),
      lines: [line],
    });
  }
  return groups;
}
