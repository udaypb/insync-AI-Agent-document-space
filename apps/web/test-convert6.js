import TurndownService from 'turndown';
const turndown = new TurndownService();
turndown.keep(['br']); // maybe keep <br>?
turndown.addRule('preserve-spaces', {
  filter: function(node) { return node.nodeType === 3; },
  replacement: function(content, node) { return node.nodeValue; } // preserve literal spaces
});
console.log(turndown.turndown('<p>Hello    world</p><p><br></p><p>End</p>'));
