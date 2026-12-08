const TurndownService = require('turndown');
const turndown = new TurndownService();

// turndown ignores empty elements.
turndown.keep(['p']);

turndown.addRule('emptyParagraph', {
  filter(node) {
    return node.nodeName === 'P' && (node.innerHTML.trim() === '' || node.innerHTML.trim() === '<br>');
  },
  replacement() {
    return '\\\n';
  }
});

console.log(JSON.stringify(turndown.turndown("<p>Line 1</p><p></p><p>Line 3</p>")));
