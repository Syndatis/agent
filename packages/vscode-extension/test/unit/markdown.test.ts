/**
 * Tests for the webview's hand-rolled Markdown renderer.
 *
 * The table rules carry most of the risk here. Recognition is deliberately
 * conservative — prose that merely contains a pipe must stay a paragraph —
 * and every cell has to come out escaped, since the renderer's whole safety
 * story is that no attacker-controlled text ever reaches the DOM as markup.
 */
import { describe, expect, it } from 'vitest';

import { renderMarkdown } from '../../src/webview/markdown';

describe('renderMarkdown tables', () => {
  it('renders a pipe table as a table', () => {
    const html = renderMarkdown(
      [
        '| Operation Kind | DSL Form |',
        '|---|---|',
        '| AffineMod | x = (x * multiplier + addend) mod modulus |',
        '| DivisibleAdd | if x is divisible by N, x = x + y / N |',
      ].join('\n'),
    );

    expect(html).toContain('<th>Operation Kind</th><th>DSL Form</th>');
    expect(html).toContain('<td>AffineMod</td>');
    expect(html).toContain('<td>x = (x * multiplier + addend) mod modulus</td>');
    expect(html).toContain('<td>DivisibleAdd</td>');
    // Two body rows, not four; the delimiter row is framing.
    expect(html.match(/<tr>/g)).toHaveLength(3);
    expect(html).not.toContain('---');
  });

  it('scrolls wide tables inside their own wrapper', () => {
    const html = renderMarkdown('| a | b |\n| - | - |\n| 1 | 2 |');
    expect(html.startsWith('<div class="table-wrap">')).toBe(true);
  });

  it('honours alignment colons', () => {
    const html = renderMarkdown('| l | c | r |\n|:--|:-:|--:|\n| 1 | 2 | 3 |');

    // `:--` is explicit rather than merely default, so it keeps its class.
    expect(html).toContain('<th class="align-left">l</th>');
    expect(html).toContain('<th class="align-center">c</th>');
    expect(html).toContain('<th class="align-right">r</th>');
    expect(html).toContain('<td class="align-right">3</td>');
  });

  it('accepts rows without leading and trailing pipes', () => {
    const html = renderMarkdown('a | b\n--- | ---\n1 | 2');

    expect(html).toContain('<th>a</th><th>b</th>');
    expect(html).toContain('<td>1</td><td>2</td>');
  });

  it('pads short rows and truncates long ones', () => {
    const html = renderMarkdown('| a | b | c |\n|---|---|---|\n| 1 |\n| 1 | 2 | 3 | 4 |');

    expect(html).toContain('<tr><td>1</td><td></td><td></td></tr>');
    expect(html).toContain('<tr><td>1</td><td>2</td><td>3</td></tr>');
  });

  it('treats an escaped pipe as content, not a cell break', () => {
    const html = renderMarkdown('| op | form |\n|---|---|\n| or | a \\| b |');

    expect(html).toContain('<td>a | b</td>');
    expect(html.match(/<td/g)).toHaveLength(2);
  });

  it('applies inline formatting inside cells', () => {
    const html = renderMarkdown('| name | note |\n|---|---|\n| `x` | **bold** |');

    expect(html).toContain('<td><code>x</code></td>');
    expect(html).toContain('<td><strong>bold</strong></td>');
  });

  it('escapes cell content', () => {
    const html = renderMarkdown('| a |\n|---|\n| <img src=x onerror=alert(1)> |');

    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img');
  });

  it('ends the table at the first non-row line', () => {
    const html = renderMarkdown('| a |\n|---|\n| 1 |\n\nAfter the table.');

    expect(html).toContain('</table></div>');
    expect(html).toContain('<p>After the table.</p>');
  });

  it('leaves prose containing a pipe alone', () => {
    const html = renderMarkdown('Run `a | b` to pipe.\nThen read the output.');

    expect(html).not.toContain('<table');
    expect(html).toContain('<p>');
  });

  it('does not treat a lone delimiter-looking line as a table', () => {
    const html = renderMarkdown('| a | b | c |\n|---|---|');

    expect(html).not.toContain('<table');
  });

  it('does not read a table out of a fenced code block', () => {
    const html = renderMarkdown('```\n| a |\n|---|\n| 1 |\n```');

    expect(html).not.toContain('<table');
    expect(html).toContain('<pre class="code">');
  });

  it('starts a table straight after a paragraph', () => {
    const html = renderMarkdown('Here it is:\n| a |\n|---|\n| 1 |');

    expect(html).toContain('<p>Here it is:</p>');
    expect(html).toContain('<table>');
  });
});

describe('renderMarkdown block constructs', () => {
  it('still renders the constructs the table rules had to be threaded past', () => {
    const html = renderMarkdown(
      ['# Title', '', '- one', '- two', '', '> quoted', '', '---'].join('\n'),
    );

    expect(html).toContain('<h1>Title</h1>');
    expect(html).toContain('<ul>\n<li>one</li>\n<li>two</li>\n</ul>');
    expect(html).toContain('<blockquote>quoted</blockquote>');
    expect(html).toContain('<hr />');
  });
});

describe('renderMarkdown ordered lists', () => {
  it('keeps blank-separated items in one list so numbering continues', () => {
    // A blank line used to close the <ol>, so each item reopened a fresh list
    // and every one rendered as "1.".
    const html = renderMarkdown('1. first\n\n2. second\n\n3. third');
    expect(html.match(/<ol/g) ?? []).toHaveLength(1);
    expect(html.match(/<li>/g) ?? []).toHaveLength(3);
  });

  it('honours a list that starts above 1', () => {
    expect(renderMarkdown('3. three\n4. four')).toContain('<ol start="3">');
  });

  it('does not add a start attribute for a list beginning at 1', () => {
    expect(renderMarkdown('1. one\n2. two')).toContain('<ol>');
  });

  it('closes the list when prose follows', () => {
    const html = renderMarkdown('1. one\n\nplain paragraph');
    expect(html).toContain('</ol>');
    expect(html).toContain('<p>plain paragraph</p>');
  });

  it('still separates a bullet list from an ordered one', () => {
    const html = renderMarkdown('- bullet\n\n1. numbered');
    expect(html).toContain('<ul>');
    expect(html).toContain('<ol>');
  });
});

describe('renderMarkdown links', () => {
  const url = 'http://127.0.0.1:4040/api/deliverables/sess_1000000000000_00000000/Tok3nForTestsOnly0123456789abcde/ltx_chain/a.mp4';

  it('links a bare URL, leaving sentence punctuation and its underscores alone', () => {
    expect(renderMarkdown(`Saved to ${url}.`)).toBe(`<p>Saved to <a href="${url}" title="${url}">${url}</a>.</p>`);
  });

  it('links a markdown link once, even when its label is the URL', () => {
    expect(renderMarkdown(`[${url}](${url})`)).toBe(`<p><a href="${url}" title="${url}">${url}</a></p>`);
    expect(renderMarkdown(`[the *clip*](${url})`)).toBe(`<p><a href="${url}" title="${url}">the <em>clip</em></a></p>`);
  });

  it('keeps an escaped ampersand in the link and stops at an escaped bracket', () => {
    expect(renderMarkdown('<https://example.com/a?b=1&c=2>')).toBe(
      '<p>&lt;<a href="https://example.com/a?b=1&amp;c=2" title="https://example.com/a?b=1&amp;c=2">https://example.com/a?b=1&amp;c=2</a>&gt;</p>',
    );
  });

  it('does not link a URL inside inline code', () => {
    expect(renderMarkdown('run `curl https://example.com/x`')).toBe('<p>run <code>curl https://example.com/x</code></p>');
  });
});
