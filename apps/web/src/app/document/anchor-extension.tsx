import { Node, mergeAttributes } from "@tiptap/core";
import { ReactNodeViewRenderer, NodeViewWrapper } from "@tiptap/react";
import { useState, useEffect } from "react";

export interface AnchorOptions {
  HTMLAttributes: Record<string, any>;
}

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    anchor: {
      insertAnchor: () => ReturnType;
      removeAnchor: () => ReturnType;
    };
  }
}

function highlightAnchorBlock(id: string) {
  const el = document.getElementById(id);
  if (!el) return;
  const block = el.closest("p, h1, h2, h3, h4, h5, h6, li, td, th, blockquote") ?? el.parentElement;
  if (!block) return;
  (block as HTMLElement).classList.remove("anchorHighlight");
  void (block as HTMLElement).offsetWidth;
  (block as HTMLElement).classList.add("anchorHighlight");
  const cleanup = () => (block as HTMLElement).classList.remove("anchorHighlight");
  block.addEventListener("animationend", cleanup, { once: true });
}

const AnchorComponent = (props: any) => {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const id = props.node.attrs.id;
    if (!id) return;
    const checkHash = () => {
      const hash = window.location.hash.replace("#", "");
      if (hash === id) highlightAnchorBlock(id);
    };
    checkHash();
    window.addEventListener("hashchange", checkHash);
    return () => window.removeEventListener("hashchange", checkHash);
  }, [props.node.attrs.id]);

  const handleCopy = () => {
    const id = props.node.attrs.id;
    if (!id) return;
    const url = new URL(window.location.href);
    url.hash = id;
    navigator.clipboard.writeText(url.toString());
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <NodeViewWrapper
      as="span"
      data-type="anchor"
      id={props.node.attrs.id}
      className="anchorNode"
      contentEditable={false}
    >
      <button
        contentEditable={false}
        onClick={handleCopy}
        className={`anchorBookmark${copied ? " copied" : ""}`}
        title={copied ? "Copied!" : "Copy link to this bookmark"}
        aria-label={copied ? "Link copied" : "Copy bookmark link"}
      >
        {/* Bookmark ribbon shape drawn in CSS via clip-path */}
        <span className="anchorBookmarkRibbon" />
        {copied && <span className="anchorBookmarkCopied">✓</span>}
      </button>
    </NodeViewWrapper>
  );
};

export const AnchorExtension = Node.create<AnchorOptions>({
  name: "anchor",
  group: "inline",
  inline: true,
  selectable: true,
  atom: true,

  addOptions() {
    return { HTMLAttributes: {} };
  },

  addAttributes() {
    return {
      id: {
        default: null,
        parseHTML: (element) => element.getAttribute("id"),
        renderHTML: (attributes) => {
          if (!attributes.id) return {};
          return { id: attributes.id };
        },
      },
    };
  },

  parseHTML() {
    return [{ tag: 'span[data-type="anchor"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["span", mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, { "data-type": "anchor" })];
  },

  addCommands() {
    return {
      insertAnchor:
        () =>
        ({ chain, state }) => {
          // Sequential IDs: find highest existing anchor-N
          let maxN = 0;
          state.doc.descendants((node) => {
            if (node.type.name === "anchor") {
              const match = node.attrs.id?.match(/^anchor-(\d+)$/);
              if (match) maxN = Math.max(maxN, parseInt(match[1], 10));
            }
          });
          const id = `anchor-${maxN + 1}`;
          return chain().insertContent({ type: this.name, attrs: { id } }).run();
        },

      removeAnchor:
        () =>
        ({ state, dispatch }) => {
          const { $from } = state.selection;
          const parent = $from.parent;
          const blockStart = $from.start();
          let anchorPos: number | null = null;
          let anchorSize = 0;
          parent.forEach((node, offset) => {
            if (node.type.name === "anchor") {
              anchorPos = blockStart + offset;
              anchorSize = node.nodeSize;
            }
          });
          if (anchorPos === null) return false;
          if (dispatch) dispatch(state.tr.delete(anchorPos, anchorPos + anchorSize));
          return true;
        },
    };
  },

  // Prevent deletion via Backspace/Delete key
  addKeyboardShortcuts() {
    const isAnchorSelected = () => {
      const { selection } = this.editor.state;
      return (selection as any).node?.type === this.type;
    };

    const cursorAdjacentToAnchor = (dir: "before" | "after") => {
      const { selection } = this.editor.state;
      if (!selection.empty) return false;
      const node = dir === "before"
        ? selection.$from.nodeBefore
        : selection.$from.nodeAfter;
      return node?.type === this.type;
    };

    return {
      Backspace: () => isAnchorSelected() || cursorAdjacentToAnchor("before"),
      Delete: () => isAnchorSelected() || cursorAdjacentToAnchor("after"),
    };
  },

  addNodeView() {
    return ReactNodeViewRenderer(AnchorComponent);
  },
});
