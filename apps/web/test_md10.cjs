const { marked } = require('marked');

function markdownToHtml(markdown) {
  let md = markdown;
  
  // Preserve consecutive newlines as <br> (marked drops them otherwise)
  md = md.replace(/\n(\n+)/g, (match, newlines) => {
    if (newlines.length > 1) {
      return '\n\n' + '<br>\n\n'.repeat(newlines.length - 1);
    }
    return match;
  });

  return marked.parse(md, { async: false, breaks: true });
}

console.log("Empty line in markdown:");
console.log(markdownToHtml("A\n\n\n\nB"));

