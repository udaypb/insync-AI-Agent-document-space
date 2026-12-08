import TurndownService from 'turndown';
import { marked } from 'marked';

const turndown = new TurndownService();
turndown.addRule('br', {
  filter: 'br',
  replacement: function () {
    return '<br>\n';
  }
});
// also preserve TipTap's empty paragraphs which are <p></p> or <p><br></p>
turndown.addRule('emptyParagraph', {
  filter: function(node) {
    return node.nodeName === 'P' && (node.innerHTML.trim() === '' || node.innerHTML.trim() === '<br>');
  },
  replacement: function() {
    return '<br>\n';
  }
});

function markdownToHtml(markdown) {
  let md = markdown.replace(/\n(\n+)/g, (match, newlines) => {
    if (newlines.length > 1) {
      return '\n\n' + '<br>\n'.repeat(newlines.length - 1);
    }
    return match;
  });
  // Also preserve multiple spaces?
  md = md.replace(/  +/g, match => '&nbsp;'.repeat(match.length));
  return marked.parse(md, { breaks: true });
}

function htmlToMarkdown(html) {
  // preprocess to keep spaces?
  // If we have &nbsp;, Turndown will preserve them as non-breaking spaces (\xA0)
  return turndown.turndown(html);
}

const originalMd = "Hello    World\n\n\n\nWorld";
const html = markdownToHtml(originalMd);
const newMd = htmlToMarkdown(html);
const newHtml = markdownToHtml(newMd);

console.log("Original MD:", JSON.stringify(originalMd));
console.log("HTML:", JSON.stringify(html));
console.log("New MD:", JSON.stringify(newMd));
console.log("New HTML:", JSON.stringify(newHtml));
