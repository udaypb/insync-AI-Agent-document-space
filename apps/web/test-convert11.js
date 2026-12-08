import { marked } from 'marked';
let md = "Hello\n\n\n\nWorld";
// replace 3 or more newlines with newlines separated by <br>
md = md.replace(/\n\n+/g, match => '\n\n' + '<br>\n'.repeat(match.length - 2) + '\n');
console.log(marked.parse(md, { breaks: true }));
