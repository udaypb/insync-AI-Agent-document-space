import { marked } from 'marked';
const md = "Hello\n\n\n\n\nWorld";
console.log(marked.parse(md, { breaks: true }));
