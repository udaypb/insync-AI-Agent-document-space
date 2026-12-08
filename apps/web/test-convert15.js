import TurndownService from 'turndown';
import { marked } from 'marked';

const turndown = new TurndownService();

function markdownToHtml(markdown) {
  let md = markdown.replace(/\n(\n+)/g, (match, newlines) => {
    if (newlines.length > 1) {
      return '\n\n' + '<br>\n'.repeat(newlines.length - 1);
    }
    return match;
  });
  return marked.parse(md, { breaks: true });
}

function htmlToMarkdown(html) {
  // preprocess spaces?
  // let processedHtml = html.replace(/  /g, ' &nbsp;');
  return turndown.turndown(html);
}

const originalMd = "Hello\n\n\n\nWorld";
const html = markdownToHtml(originalMd);
const newMd = htmlToMarkdown(html);
const newHtml = markdownToHtml(newMd);

console.log("Original MD:", JSON.stringify(originalMd));
console.log("HTML:", JSON.stringify(html));
console.log("New MD:", JSON.stringify(newMd));
console.log("New HTML:", JSON.stringify(newHtml));
