import { Mark, mergeAttributes } from '@tiptap/core';

export const CommentMark = Mark.create({
  name: 'comment',
  addAttributes() {
    return {
      commentId: { default: null },
      resolved: { default: false },
    };
  },
  parseHTML() {
    return [{ tag: 'mark[data-comment-id]' }];
  },
  renderHTML({ HTMLAttributes }) {
    return [
      'mark',
      mergeAttributes(HTMLAttributes, {
        'data-comment-id': HTMLAttributes.commentId,
        class: HTMLAttributes.resolved ? 'commentMark resolved' : 'commentMark',
      }),
      0,
    ];
  },
});
