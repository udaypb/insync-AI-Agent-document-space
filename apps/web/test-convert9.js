import TurndownService from 'turndown';
const turndown = new TurndownService();
console.log(turndown.turndown('<p>Hello     World</p>'));
