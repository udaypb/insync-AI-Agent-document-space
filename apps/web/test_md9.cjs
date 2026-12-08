const TurndownService = require('turndown');
const turndown = new TurndownService();

turndown.addRule('emptyParagraph', {
  filter(node) {
    return node.nodeName === 'P' && (node.innerHTML.trim() === '' || node.innerHTML.trim() === '<br>');
  },
  replacement() {
    return '<br>\n\n';
  }
});

let html = "<p>Line 1</p><p><br></p><p>Line 3</p>";
console.log(JSON.stringify(turndown.turndown(html)));
