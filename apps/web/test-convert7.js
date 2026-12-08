import TurndownService from 'turndown';
import { marked } from 'marked';

const turndown = new TurndownService();

// override br to keep <br>
turndown.addRule('br', {
  filter: 'br',
  replacement: function () {
    return '<br>';
  }
});

// override p to preserve empty paragraphs
turndown.addRule('p', {
  filter: 'p',
  replacement: function (content, node) {
    // If paragraph is empty or only whitespace/br, preserve it as <br>
    if (content.trim() === '' || content === '<br>') {
      return '\n<br>\n\n';
    }
    return '\n\n' + content + '\n\n';
  }
});

// override text nodes to preserve spaces using non-breaking spaces?
turndown.addRule('text', {
  filter: function(node) { return node.nodeType === 3; },
  replacement: function(content, node) { 
    // Wait, by the time it reaches here, turndown already collapsed whitespace.
    return content; 
  }
});

const html = '<p>Hello    world</p><p><br></p><p>End</p><p>&nbsp; spaces &nbsp;</p>';
const md = turndown.turndown(html);
console.log("MARKDOWN:\n" + md);
console.log("\nHTML:\n" + marked.parse(md, { breaks: true }));
