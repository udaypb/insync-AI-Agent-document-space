import { marked } from 'marked';
const md = "Hello\n\n<br>\n\n<br>\n\nWorld";
console.log(marked.parse(md, { breaks: true }));
