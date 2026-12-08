import { Extension } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

export type DocumentSearchMatch = {
  from: number;
  to: number;
};

export type DocumentSearchState = {
  matches: DocumentSearchMatch[];
  activeIndex: number;
};

export const DocumentSearchPluginKey = new PluginKey<DocumentSearchState>("documentSearch");

export function findTextRanges(text: string, query: string): Array<{ from: number; to: number }> {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) return [];

  const haystack = text.toLowerCase();
  const ranges: Array<{ from: number; to: number }> = [];
  let searchFrom = 0;

  while (searchFrom <= haystack.length - normalizedQuery.length) {
    const foundAt = haystack.indexOf(normalizedQuery, searchFrom);
    if (foundAt === -1) break;
    ranges.push({ from: foundAt, to: foundAt + normalizedQuery.length });
    searchFrom = foundAt + normalizedQuery.length;
  }

  return ranges;
}

export function findDocumentSearchMatches(doc: ProseMirrorNode, query: string): DocumentSearchMatch[] {
  const normalizedQuery = query.trim();
  if (!normalizedQuery) return [];

  const matches: DocumentSearchMatch[] = [];
  doc.descendants((node, pos) => {
    if (!node.isText || !node.text) return true;

    findTextRanges(node.text, normalizedQuery).forEach((range) => {
      matches.push({
        from: pos + range.from,
        to: pos + range.to,
      });
    });
    return true;
  });

  return matches;
}

function buildSearchDecorations(doc: ProseMirrorNode, state: DocumentSearchState): DecorationSet {
  if (state.matches.length === 0) return DecorationSet.empty;

  return DecorationSet.create(
    doc,
    state.matches.map((match, index) => Decoration.inline(match.from, match.to, {
      class: index === state.activeIndex ? "docSearchMatch docSearchMatchCurrent" : "docSearchMatch",
    })),
  );
}

export const DocumentSearchExtension = Extension.create({
  name: "documentSearch",

  addProseMirrorPlugins() {
    return [
      new Plugin<DocumentSearchState>({
        key: DocumentSearchPluginKey,
        state: {
          init() {
            return { matches: [], activeIndex: 0 };
          },
          apply(tr, previous) {
            const next = tr.getMeta(DocumentSearchPluginKey) as Partial<DocumentSearchState> | undefined;
            if (next) {
              return {
                matches: next.matches ?? previous.matches,
                activeIndex: next.activeIndex ?? previous.activeIndex,
              };
            }

            if (!tr.docChanged || previous.matches.length === 0) return previous;
            const mappedMatches = previous.matches
              .map((match) => ({
                from: tr.mapping.map(match.from),
                to: tr.mapping.map(match.to),
              }))
              .filter((match) => match.from < match.to);
            return {
              matches: mappedMatches,
              activeIndex: Math.min(previous.activeIndex, Math.max(mappedMatches.length - 1, 0)),
            };
          },
        },
        props: {
          decorations(state) {
            const pluginState = DocumentSearchPluginKey.getState(state);
            return pluginState ? buildSearchDecorations(state.doc, pluginState) : DecorationSet.empty;
          },
        },
      }),
    ];
  },
});
