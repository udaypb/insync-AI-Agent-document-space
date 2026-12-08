import { marked } from "marked";
import TurndownService from "turndown";

const markdown = "This is **bold** and _italic_ and `code`.";
const html = marked.parse(markdown, { async: false });
console.log("HTML:", html);

const td = new TurndownService({ strongDelimiter: '**' });
const md = td.turndown(html);
console.log("MD:", md);
