import TurndownService from 'turndown';
const turndown = new TurndownService();
turndown.addRule('emptyParagraph', {
  filter: function (node) {
    return node.nodeName === 'P' && node.innerHTML.trim() === '<br>';
  },
  replacement: function () {
    return '<br>';
  }
});
turndown.addRule('br', {
  filter: 'br',
  replacement: function () {
    return '<br>';
  }
});
console.log(turndown.turndown('<p>Hello</p><p><br></p><p><br></p><p>World</p>'));
