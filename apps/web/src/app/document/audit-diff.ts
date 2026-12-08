import { historyRelatedAgentKey, type HistoryItem } from "./history-model.js";
import {
  diffLineIndex, lineChangesFromDiff, normalizeBackendLineChanges, splitDiffLines,
  type DiffChunk, type DiffLineChange,
} from "./line-changes.js";

export type AuditDiffSelection =
  | { kind: "event"; id: string }
  | { kind: "agent"; id: string; name: string }
  | { kind: "document" };

export type AuditDiffSource = { diff?: DiffChunk[] | undefined; lineChanges?: unknown; changedAt?: string | undefined };
export type DiffSegment = { text: string; changed: boolean };
export type AuditDiffLine = {
  key: string;
  operation: DiffChunk["operation"];
  segments: DiffSegment[];
  changedAt?: string;
  oldIndex?: number;
  newIndex?: number;
};
export type AuditDiffRow = { key: string; old?: AuditDiffLine; next?: AuditDiffLine };

export type HistoryTypeFilter = "all" | "content" | "comments" | "metadata";

export function historyTypeForEvent(event: HistoryItem): Exclude<HistoryTypeFilter, "all"> {
  const type = event.eventType ?? "";
  if (type.startsWith("comment.")) return "comments";
  const acceptedProposal = ["block.proposal.accepted", "block.proposal.accepted_destructive", "proposed_edit.accepted"].includes(type);
  if (
    event.diff?.some((chunk) => chunk.operation !== "equal") ||
    normalizeBackendLineChanges(event.lineChanges).length > 0 ||
    event.snapshotKey ||
    acceptedProposal ||
    event.diffDetail === "size_limit" ||
    ["document.edit", "document.edited", "block.edited", "mcp.direct_write"].includes(type)
  ) return "content";
  return "metadata";
}

export function auditDiffEvents(events: HistoryItem[], selection: AuditDiffSelection): HistoryItem[] {
  if (selection.kind === "event") return events.filter((event) => event.id === selection.id);
  return events.filter((event) => (
    historyTypeForEvent(event) === "content" && (
      selection.kind === "document" || historyRelatedAgentKey(event) === selection.id
    )
  )).sort((a, b) => a.timestamp - b.timestamp);
}

const WORD_TOKEN = /\s+|[\p{L}\p{M}\p{N}_]+|[^\s]/gu;
const MAX_WORD_COMPARISONS = 100_000;

function replacementSegments(before: string, after: string): [DiffSegment[], DiffSegment[]] {
  const oldWords = before.match(WORD_TOKEN) ?? [];
  const newWords = after.match(WORD_TOKEN) ?? [];
  const width = newWords.length + 1;
  if (width * (oldWords.length + 1) > MAX_WORD_COMPARISONS) {
    return [[{ text: before, changed: true }], [{ text: after, changed: true }]];
  }

  const lengths = new Uint32Array((oldWords.length + 1) * width);
  for (let i = oldWords.length - 1; i >= 0; i--) {
    for (let j = newWords.length - 1; j >= 0; j--) {
      const at = i * width + j;
      lengths[at] = oldWords[i] === newWords[j]
        ? lengths[at + width + 1]! + 1
        : Math.max(lengths[at + width]!, lengths[at + 1]!);
    }
  }

  const oldSegments: DiffSegment[] = [];
  const newSegments: DiffSegment[] = [];
  function append(segments: DiffSegment[], text: string, changed: boolean) {
    const last = segments.at(-1);
    if (last?.changed === changed) last.text += text;
    else segments.push({ text, changed });
  }

  let i = 0;
  let j = 0;
  while (i < oldWords.length || j < newWords.length) {
    if (i < oldWords.length && j < newWords.length && oldWords[i] === newWords[j]) {
      append(oldSegments, oldWords[i++]!, false);
      append(newSegments, newWords[j++]!, false);
    } else if (i < oldWords.length && (j === newWords.length || lengths[(i + 1) * width + j]! >= lengths[i * width + j + 1]!)) {
      append(oldSegments, oldWords[i++]!, true);
    } else {
      append(newSegments, newWords[j++]!, true);
    }
  }
  return [oldSegments, newSegments];
}

function recordedTime(...values: (string | undefined)[]): string | undefined {
  return values.find((value) => value && Number.isFinite(Date.parse(value)));
}

function operationLine(line: DiffLineChange, event: HistoryItem, changedAt?: string): AuditDiffLine {
  return {
    key: `${event.id}:${line.lineChangeId}`,
    operation: line.operation,
    segments: [{ text: line.text, changed: true }],
    ...Object.fromEntries(Object.entries({
      oldIndex: diffLineIndex(line.oldLineIndex),
      newIndex: diffLineIndex(line.newLineIndex),
      changedAt: recordedTime(line.changedAt, changedAt, event.isoTime),
    }).filter(([, value]) => value !== undefined)),
  };
}

export function buildAuditDiff(event: HistoryItem, source: AuditDiffSource = event): AuditDiffRow[] {
  const chunks = source.diff ?? [];
  const recorded = normalizeBackendLineChanges(source.lineChanges);
  const derived = lineChangesFromDiff(chunks, event);
  // Older records can have partial line metadata. Pair it with raw text only
  // when it describes the same lines in the same order.
  const recordedMatches = recorded.length === derived.length && recorded.every((line, index) => (
    line.operation === derived[index]?.operation && line.text === derived[index]?.text
  ));
  const lines = derived.length ? derived.map((line, index) => {
    const detail = recordedMatches ? recorded[index] : undefined;
    return detail ? {
      ...line,
      ...detail,
      oldLineIndex: line.oldLineIndex ?? detail.oldLineIndex ?? null,
      newLineIndex: line.newLineIndex ?? detail.newLineIndex ?? null,
    } : line;
  }) : recorded;
  const rows: AuditDiffRow[] = [];
  let removed: AuditDiffLine[] = [];
  let added: AuditDiffLine[] = [];
  let deletes = 0;
  let inserts = 0;
  let activeAnchor: number | undefined;
  let lineIndex = 0;

  function flush() {
    for (let i = 0; i < Math.max(removed.length, added.length); i++) {
      const old = removed[i];
      const next = added[i];
      if (old && next) {
        [old.segments, next.segments] = replacementSegments(old.segments[0]!.text, next.segments[0]!.text);
      }
      rows.push({ key: old?.key ?? next!.key, ...(old && { old }), ...(next && { next }) });
    }
    removed = [];
    added = [];
  }

  function addOperation(line: DiffLineChange) {
    const view = operationLine(line, event, source.changedAt);
    const position = view.operation === "delete" ? view.oldIndex : view.newIndex;
    // Both positions become the same edit anchor once earlier edits are removed
    // from the coordinate. A missing position cannot establish a replacement.
    const anchor = position === undefined ? undefined : position - (view.operation === "delete" ? deletes : inserts);
    if (anchor === undefined || anchor !== activeAnchor) flush();
    activeAnchor = anchor;
    if (view.operation === "delete") {
      removed.push(view);
      deletes++;
    } else {
      added.push(view);
      inserts++;
    }
  }

  if (!derived.length) {
    lines.forEach(addOperation);
  } else {
    for (const [chunkIndex, chunk] of chunks.entries()) {
      if (chunk.operation !== "equal") {
        for (const _ of splitDiffLines(chunk.value)) addOperation(lines[lineIndex++]!);
        continue;
      }
      flush();
      activeAnchor = undefined;
      const oldIndex = diffLineIndex(chunk.oldIndex ?? chunk.old_index);
      const newIndex = diffLineIndex(chunk.newIndex ?? chunk.new_index);
      splitDiffLines(chunk.value).forEach((text, index) => {
        const key = `${event.id}:context:${chunkIndex}:${index}`;
        const line: AuditDiffLine = { key, operation: "equal", segments: [{ text, changed: false }] };
        if (oldIndex !== undefined) line.oldIndex = oldIndex + index;
        if (newIndex !== undefined) line.newIndex = newIndex + index;
        rows.push({ key, old: line, next: line });
      });
    }
  }
  flush();
  return rows;
}

export function filterAuditDiff(rows: AuditDiffRow[], query: string): AuditDiffRow[] {
  const match = query.trim().toLowerCase();
  if (!match) return rows;
  return rows.filter(({ old, next }) => [old, next].some((line) => (
    line?.operation !== "equal" && line?.segments.map(({ text }) => text).join("").toLowerCase().includes(match)
  )));
}
