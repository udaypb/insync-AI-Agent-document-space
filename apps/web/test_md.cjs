const TurndownService = require('turndown');
const { marked } = require('marked');

const turndown = new TurndownService({
  headingStyle: 'atx',
  bulletListMarker: '-',
  codeBlockStyle: 'fenced',
  emDelimiter: '_',
  strongDelimiter: '**',
});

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
    return '<br>\n\n';
  }
});

function htmlToMarkdown(html) {
  const preservedHtml = html.replace(/&nbsp;/g, '\xA0');
  return turndown.turndown(preservedHtml);
}

function markdownToHtml(markdown) {
  let md = markdown;
  md = md.replace(/\n(\n+)/g, (match, newlines) => {
    if (newlines.length > 1) {
      return '\n\n' + '<br>\n\n'.repeat(newlines.length - 1);
    }
    return match;
  });
  return marked.parse(md, { async: false, breaks: true });
}

console.log("TEST 1: Soft Break");
let html = "<p>Hello<br>World</p>";
let md = htmlToMarkdown(html);
console.log("MD:", JSON.stringify(md));
console.log("HTML:", JSON.stringify(markdownToHtml(md)));

console.log("\nTEST 2: Empty lines");
html = "<p>Line 1</p><p></p><p>Line 3</p>";
md = htmlToMarkdown(html);
console.log("MD:", JSON.stringify(md));
console.log("HTML:", JSON.stringify(markdownToHtml(md)));

console.log("\nTEST 3: Multiple spaces");
html = "<p>A &nbsp;&nbsp;&nbsp; B</p>";
md = htmlToMarkdown(html);
console.log("MD:", JSON.stringify(md));
console.log("HTML:", JSON.stringify(markdownToHtml(md)));

