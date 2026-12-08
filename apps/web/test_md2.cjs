const TurndownService = require('turndown');
const turndown = new TurndownService();
turndown.addRule('emptyParagraph', {
  filter(node) {
    return node.nodeName === 'P' && (node.innerHTML.trim() === '' || node.innerHTML.trim() === '<br>');
  },
  replacement() {
    return 'EMPTY_P_MARKER\n\n';
  }
});
console.log(turndown.turndown("<p>Line 1</p><p></p><p>Line 3</p>"));
