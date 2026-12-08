import { marked } from 'marked';
const md = "Hello  \nWorld";
console.log(marked.parse(md, { breaks: true }));
