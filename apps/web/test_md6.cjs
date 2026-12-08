const { marked } = require('marked');

const md = "Line 1\n\n<br>\n\nLine 3";
console.log(marked.parse(md, { async: false, breaks: true }));
