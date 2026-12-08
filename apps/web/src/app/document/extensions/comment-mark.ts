import { Mark, mergeAttributes } from "@tiptap/core";

export const CommentMark = Mark.create({
  name: "commentMark",
  excludes: "",
  inclusive: false,
  addOptions() { return { HTMLAttributes: { class: "commentMark" } }; },
  addAttributes() {
    return {
      commentId: {
        default: null,
        parseHTML: element => element.getAttribute("data-comment-id"),
        renderHTML: attributes => {
          if (!attributes.commentId) return {};
          return { "data-comment-id": attributes.commentId };
        },
      },
    };
  },
  // Return empty so comment marks are never re-applied when pasting HTML.
  // Yjs persists marks via the CRDT, not via HTML round-trip, so this is safe.
  parseHTML() { return []; },
  renderHTML({ HTMLAttributes }) {
    return ["span", mergeAttributes(this.options.HTMLAttributes, HTMLAttributes), 0];
  },
});
