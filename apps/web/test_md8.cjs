const TurndownService = require('turndown');
const turndown = new TurndownService();

const html = "<p>A &nbsp;&nbsp;&nbsp; B</p>";
const preserved = html.replace(/&nbsp;/g, '\xA0');
console.log("Turndown:", JSON.stringify(turndown.turndown(preserved)));

const { marked } = require('marked');
console.log("Marked:", JSON.stringify(marked.parse(turndown.turndown(preserved))));

