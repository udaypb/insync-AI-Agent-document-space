import TurndownService from 'turndown';
import { marked } from 'marked';

const turndown = new TurndownService();
turndown.addRule('emptyParagraph', {
  filter: function (node) {
    return node.nodeName === 'P' && node.innerHTML.trim() === '<br>';
  },
  replacement: function () {
    return '\n\n\\ \n\n';
  }
});
const md = turndown.turndown('<p>Hello</p><p><br></p><p><br></p><p>World</p>');
console.log("MARKDOWN:", JSON.stringify(md));
console.log("HTML:", JSON.stringify(marked.parse(md, { breaks: true })));
