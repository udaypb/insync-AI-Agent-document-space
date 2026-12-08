"use client";

import { useMemo, useState } from "react";
import { auditDiffEvents, buildAuditDiff, type AuditDiffRow, type AuditDiffSelection, type AuditDiffSource } from "./audit-diff.js";
import type { HistoryItem } from "./history-model.js";

type Props = {
  selection: AuditDiffSelection;
  events: HistoryItem[];
  sourceFor: (event: HistoryItem) => AuditDiffSource;
  onClose: () => void;
};

function segments(line: NonNullable<AuditDiffRow["next"]>, side: "old" | "next") {
  return line.segments.map((segment, index) => (
    <span key={`${line.key}:${index}`} className={segment.changed ? `auditDiffText auditDiffText--${side}` : undefined}>
      {segment.text || "\u00a0"}
    </span>
  ));
}

function DiffRows({ rows, layout }: { rows: AuditDiffRow[]; layout: "inline" | "split" }) {
  if (layout === "split") return (
    <div className="auditDiffSplit" role="table" aria-label="Before and after document diff">
      <div className="auditDiffPaneLabel">BEFORE</div><div className="auditDiffPaneLabel">AFTER</div>
      {rows.map((row) => (
        <div className="auditDiffSplitRow" role="row" key={row.key}>
          <div className={`auditDiffLine${row.old?.operation === "delete" ? " auditDiffLine--delete" : ""}`} role="cell">
            {row.old && <><span className="auditDiffMarker">{row.old.operation === "delete" ? "−" : " "}</span><span className="auditDiffLineText">{segments(row.old, "old")}</span></>}
          </div>
          <div className={`auditDiffLine${row.next?.operation === "insert" ? " auditDiffLine--insert" : ""}`} role="cell">
            {row.next && <><span className="auditDiffMarker">{row.next.operation === "insert" ? "+" : " "}</span><span className="auditDiffLineText">{segments(row.next, "next")}</span></>}
          </div>
        </div>
      ))}
    </div>
  );
  return (
    <div className="auditDiffInline" aria-label="Inline document diff">
      {rows.map((row) => {
        if (row.old && row.next && row.old.operation === "equal") return (
          <div className="auditDiffLine" key={row.key}><span className="auditDiffMarker"> </span><span className="auditDiffLineText">{segments(row.next, "next")}</span></div>
        );
        return <div className="auditDiffInlineChange" key={row.key}>
          {row.old && <div className="auditDiffLine auditDiffLine--delete"><span className="auditDiffMarker">−</span><span className="auditDiffLineText">{segments(row.old, "old")}</span></div>}
          {row.next && <div className="auditDiffLine auditDiffLine--insert"><span className="auditDiffMarker">+</span><span className="auditDiffLineText">{segments(row.next, "next")}</span></div>}
        </div>;
      })}
    </div>
  );
}

export function AuditDiffView({ selection, events, sourceFor, onClose }: Props) {
  const [layout, setLayout] = useState<"inline" | "split">("inline");
  const selected = useMemo(() => auditDiffEvents(events, selection), [events, selection]);
  const showTimes = selection.kind === "agent";
  const label = selection.kind === "agent" ? `${selection.name} edits` : selection.kind === "event" ? "Edit event" : "Document edit history";
  return <div className="diffModalOverlay" onClick={onClose}>
    <section className="diffModalPanel auditDiffPanel" aria-label={label} role="dialog" aria-modal="true" onClick={(event) => event.stopPropagation()}>
      <header className="diffModalHeader auditDiffHeader">
        <div><strong>{label}</strong><span className="auditDiffSubheading">{selected.length} edit operation{selected.length === 1 ? "" : "s"}</span></div>
        <div className="auditDiffHeaderActions">
          <div className="diffViewToggle" role="group" aria-label="Diff layout">
            <button type="button" className={`diffViewBtn${layout === "inline" ? " active" : ""}`} aria-pressed={layout === "inline"} onClick={() => setLayout("inline")}>Inline</button>
            <button type="button" className={`diffViewBtn${layout === "split" ? " active" : ""}`} aria-pressed={layout === "split"} onClick={() => setLayout("split")}>Side by side</button>
          </div>
          <button type="button" className="diffModalClose" onClick={onClose} aria-label="Close audit diff">✕</button>
        </div>
      </header>
      <div className="diffModalBody auditDiffBody">
        {selected.length === 0 && <p className="auditDiffUnavailable">No content edits are recorded for this selection.</p>}
        {selected.map((event) => {
          const source = sourceFor(event);
          const rows = buildAuditDiff(event, source);
          const hasChanges = rows.some((row) => row.old?.operation === "delete" || row.next?.operation === "insert");
          return <section className="auditDiffOperation" key={event.id} aria-label={`${event.actionLabel} by ${event.name}`}>
            {showTimes && <div className="auditDiffOperationHeading"><strong>{event.actionLabel}</strong><time dateTime={event.isoTime}>{event.exactTime}</time></div>}
            {selection.kind === "document" && <div className="auditDiffOperationHeading"><strong>{event.name} · {event.actionLabel}</strong><time dateTime={event.isoTime}>{event.exactTime}</time></div>}
            {hasChanges ? <DiffRows rows={rows} layout={layout} /> : <p className="auditDiffUnavailable">{event.diffDetail === "size_limit" ? "This operation was too large to store a precise text diff." : event.diffDetail === "complete" ? "No text changed in this operation." : "Precise text changes were not recorded for this operation."}</p>}
          </section>;
        })}
      </div>
    </section>
  </div>;
}
