import TurndownService from 'turndown';
import { marked } from 'marked';

const turndown = new TurndownService({
  headingStyle: 'atx',
  bulletListMarker: '-',
  codeBlockStyle: 'fenced',
});

const html = '<p>Hello</p><p><br></p><p>World</p><p>  spaces  </p>';
const md = turndown.turndown(html);
console.log("MARKDOWN:\n" + md);
console.log("\nHTML:\n" + marked.parse(md, { breaks: true }));
