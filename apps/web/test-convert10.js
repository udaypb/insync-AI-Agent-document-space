import TurndownService from 'turndown';
const turndown = new TurndownService();
const html = '<p>Hello     World</p>'.replace(/  /g, ' &nbsp;');
console.log(turndown.turndown(html));
