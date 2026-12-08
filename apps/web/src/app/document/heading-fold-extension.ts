import { Extension } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

export type HeadingFoldState = {
  foldedIds: Set<string>;
};

export const HeadingFoldPluginKey = new PluginKey<HeadingFoldState>("headingFold");

const CHEVRON_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>';

type TopLevelEntry = { node: ProseMirrorNode; pos: number };

// Headings always carry a stable blockId (see PERMALINK_BLOCK_TYPES / assignMissingBlockIds
// in document-editor.tsx) — reuse that identity instead of inventing a second, text-derived
// key that would drift every time someone edits the heading's wording.
function buildHeadingDecorations(doc: ProseMirrorNode, foldedIds: Set<string>): DecorationSet {
  const topLevel: TopLevelEntry[] = [];
  doc.forEach((node, pos) => topLevel.push({ node, pos }));

  const decorations: Decoration[] = [];

  topLevel.forEach((entry, index) => {
    if (entry.node.type.name !== "heading") return;
    const blockId = entry.node.attrs.blockId as string | null;
    if (!blockId) return;

    const level = (entry.node.attrs.level as number) ?? 1;
    const endPos = entry.pos + entry.node.nodeSize;
    const isFolded = foldedIds.has(blockId);

    decorations.push(Decoration.widget(entry.pos + 1, () => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `headingFoldBtn${isFolded ? " headingFoldBtn--folded" : ""}`;
      btn.contentEditable = "false";
      btn.setAttribute("aria-label", isFolded ? "Expand section" : "Collapse section");
      btn.innerHTML = CHEVRON_SVG;
      btn.addEventListener("mousedown", (e) => e.preventDefault());
      btn.dataset.foldTarget = blockId;
      return btn;
    }, { side: -1 }));

    decorations.push(Decoration.node(entry.pos, endPos, {
      class: isFolded ? "headingWithFold headingFolded" : "headingWithFold",
    }));

    if (!isFolded) return;
    for (let j = index + 1; j < topLevel.length; j++) {
      const sibling = topLevel[j]!;
      if (sibling.node.type.name === "heading" && ((sibling.node.attrs.level as number) ?? 1) <= level) break;
      decorations.push(Decoration.node(sibling.pos, sibling.pos + sibling.node.nodeSize, {
        class: "foldedContentHidden",
      }));
    }
  });

  return DecorationSet.create(doc, decorations);
}

export const HeadingFoldExtension = Extension.create({
  name: "headingFold",

  addProseMirrorPlugins() {
    return [
      new Plugin<HeadingFoldState>({
        key: HeadingFoldPluginKey,
        state: {
          init() {
            return { foldedIds: new Set() };
          },
          apply(tr, previous) {
            const toggleId = tr.getMeta(HeadingFoldPluginKey) as string | undefined;
            if (!toggleId) return previous;
            const next = new Set(previous.foldedIds);
            next.has(toggleId) ? next.delete(toggleId) : next.add(toggleId);
            return { foldedIds: next };
          },
        },
        props: {
          decorations(state) {
            const pluginState = HeadingFoldPluginKey.getState(state);
            return pluginState ? buildHeadingDecorations(state.doc, pluginState.foldedIds) : DecorationSet.empty;
          },
          handleClick(view, _pos, event) {
            const target = (event.target as HTMLElement).closest<HTMLElement>("[data-fold-target]");
            if (!target) return false;
            const blockId = target.dataset.foldTarget;
            if (!blockId) return false;
            view.dispatch(view.state.tr.setMeta(HeadingFoldPluginKey, blockId));
            return true;
          },
        },
      }),
    ];
  },
});
