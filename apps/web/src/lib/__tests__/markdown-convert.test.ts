import { describe, expect, it } from 'vitest';

import { htmlToMarkdown, markdownToHtml } from '../markdown-convert.js';

describe('table Markdown conversion', () => {
  it('serializes Tiptap paragraph-wrapped cells as a GFM table', () => {
    const html = `
      <table>
        <tbody>
          <tr><th><p>Name</p></th><th><p>Status</p></th></tr>
          <tr><td><p>Alpha</p></td><td><p>Ready</p></td></tr>
        </tbody>
      </table>
    `;

    expect(htmlToMarkdown(html)).toBe([
      '| Name | Status |',
      '| --- | --- |',
      '| Alpha | Ready |',
    ].join('\n'));
  });

  it('converts headerless tables and removes visual span wrappers from cells', () => {
    const html = `
      <table>
        <tbody>
          <tr>
            <td><p><span style="color: rgb(255, 0, 0)">Name</span></p></td>
            <td><p>Notes</p></td>
          </tr>
          <tr><td><p>Alpha</p></td><td><p>A | B</p></td></tr>
        </tbody>
      </table>
    `;

    expect(htmlToMarkdown(html)).toBe([
      '| Name | Notes |',
      '| --- | --- |',
      '| Alpha | A \\| B |',
    ].join('\n'));
  });

  it('parses a GFM table back into table HTML', () => {
    const html = markdownToHtml([
      '| Name | Status |',
      '| --- | --- |',
      '| Alpha | Ready |',
    ].join('\n'));

    expect(html).toContain('<table>');
    expect(html).toContain('<th>Name</th>');
    expect(html).toContain('<td>Alpha</td>');
  });
});

describe('Mermaid Markdown conversion', () => {
  it('hydrates Mermaid fences into renderable Tiptap nodes and serializes them back', () => {
    const markdown = [
      '```mermaid',
      'flowchart LR',
      '  User[User] --> Web[Web App]',
      '```',
    ].join('\n');

    const html = markdownToHtml(markdown);

    expect(html).toContain('data-type="mermaid"');
    expect(html).toContain('data-mermaid-code=');
    expect(htmlToMarkdown(html)).toBe(markdown);
  });
});
