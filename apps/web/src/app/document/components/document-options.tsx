"use client";

import * as Popover from "@radix-ui/react-popover";
import { useState } from "react";
import { Check, Download, FileDown, Highlighter, LogOut, MoreHorizontal, PanelRight, Save } from "lucide-react";

type Props = {
  pageWidth: "S" | "M" | "W";
  onPageWidth: (width: "S" | "M" | "W") => void;
  showCommentMarks: boolean;
  onToggleCommentMarks: () => void;
  historyOpen: boolean;
  unreadCommentCount: number;
  onToggleHistory: () => void;
  onExportMarkdown: () => void;
  onExportPdf: () => void;
  onLogout: () => void;
  saving: boolean;
};

export function DocumentOptions(props: Props) {
  const [open, setOpen] = useState(false);
  const act = (callback: () => void) => { setOpen(false); callback(); };
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button type="button" className="documentOptionsTrigger" aria-label={props.unreadCommentCount > 0 ? `Document options, ${props.unreadCommentCount} unread comments` : "Document options"} title="Document options">
          <MoreHorizontal size={18} aria-hidden="true" />
          {props.unreadCommentCount > 0 && <span className="documentOptionsBadge" aria-hidden="true">{props.unreadCommentCount > 9 ? "9+" : props.unreadCommentCount}</span>}
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content className="documentOptionsPopover" align="end" sideOffset={8} collisionPadding={12} aria-label="Document options">
          <div className="documentOptionsHeading">Document options</div>
          <div className="documentOptionsSection">
            <fieldset className="documentOptionsWidths">
              <legend>Page width</legend>
              <div role="group" aria-label="Page width">
                {([['S', 'Small'], ['M', 'Medium'], ['W', 'Wide']] as const).map(([value, label]) => (
                  <button key={value} type="button" aria-pressed={props.pageWidth === value} onClick={() => props.onPageWidth(value)}>{label}</button>
                ))}
              </div>
            </fieldset>
            <button type="button" className="documentOptionsItem" aria-pressed={props.showCommentMarks} onClick={props.onToggleCommentMarks}>
              <Highlighter size={16} aria-hidden="true" /><span>Comment highlights</span>{props.showCommentMarks && <Check size={16} aria-hidden="true" />}
            </button>
            <button type="button" className="documentOptionsItem" aria-expanded={props.historyOpen} onClick={() => act(props.onToggleHistory)}>
              <PanelRight size={16} aria-hidden="true" /><span>{props.historyOpen ? "Close collaboration panel" : "Open collaboration panel"}</span>
              {props.unreadCommentCount > 0 && <span className="documentOptionsCount" aria-label={`${props.unreadCommentCount} unread comments`}>{props.unreadCommentCount > 9 ? "9+" : props.unreadCommentCount}</span>}
            </button>
          </div>
          <div className="documentOptionsSection" role="group" aria-label="Export">
            <button type="button" className="documentOptionsItem" onClick={() => act(props.onExportMarkdown)}><FileDown size={16} aria-hidden="true" /><span>Export Markdown</span></button>
            <button type="button" className="documentOptionsItem" onClick={() => act(props.onExportPdf)}><Download size={16} aria-hidden="true" /><span>Export PDF</span></button>
          </div>
          <div className="documentOptionsSection">
            <div className="documentOptionsSave" role="status"><Save size={14} aria-hidden="true" />{props.saving ? "Saving local draft" : "Local draft saved"}</div>
            <button type="button" className="documentOptionsItem" onClick={() => act(props.onLogout)}><LogOut size={16} aria-hidden="true" /><span>Log out</span></button>
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
