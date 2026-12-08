const { marked } = require('marked');
console.log(marked.parse("Line 1\n\n<br>\n\nLine 3  \nLine 4", { async: false, breaks: true }));
