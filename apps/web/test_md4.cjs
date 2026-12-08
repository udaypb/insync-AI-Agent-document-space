const TurndownService = require('turndown');
const turndown = new TurndownService();

turndown.addRule('emptyParagraph', {
  filter(node) {
    return node.nodeName === 'P' && node.textContent === 'MARKER_EMPTY_PARAGRAPH';
  },
  replacement() {
    return '\\\n\n';
  }
});

let html = "<p>Line 1</p><p><br></p><p>Line 3</p>";
html = html.replace(/<p><\/p>/g, '<p><br></p>');
html = html.replace(/<p>\s*<br>\s*<\/p>/g, '<p>MARKER_EMPTY_PARAGRAPH</p>');

console.log(JSON.stringify(turndown.turndown(html)));
