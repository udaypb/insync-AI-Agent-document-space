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

turndown.addRule('br', {
  filter: 'br',
  replacement() {
    return '  \n';
  }
});

let html = "<p>Line 1</p><p><br></p><p>Line 3<br>Line 4</p>";
console.log(JSON.stringify(turndown.turndown(html)));
