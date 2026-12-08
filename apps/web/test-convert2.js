import TurndownService from 'turndown';
import { marked } from 'marked';

const turndown = new TurndownService({
  headingStyle: 'atx',
  bulletListMarker: '-',
  codeBlockStyle: 'fenced',
});

// preserve empty paragraphs
turndown.addRule('emptyParagraph', {
  filter: function (node) {
    return node.nodeName === 'P' && node.innerHTML.trim() === '<br>';
  },
  replacement: function (content) {
    return '\n<br>\n';
  }
});

// preserve spaces
turndown.addRule('spaces', {
  filter: function (node) {
    return node.nodeType === 3; // Text node
  },
  replacement: function (content) {
    return content.replace(/ /g, '&nbsp;');
  }
});

const html = '<p>Hello</p><p><br></p><p>World</p><p>&nbsp; spaces &nbsp;</p>';
const md = turndown.turndown(html);
console.log("MARKDOWN:\n" + md);
console.log("\nHTML:\n" + marked.parse(md, { breaks: true }));
