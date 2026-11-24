import { describe, expect, it } from 'vitest';

import { rebaseServerLink, rebaseServerLinksInText, serverLinkPath } from '../../src/index.js';

const TOKEN = 'Tok3nForTestsOnly0123456789abcde';
const DELIVERABLE = `http://127.0.0.1:4040/api/deliverables/sess_1000000000000_00000000/${TOKEN}/ltx-chain-v2/chain-prefix-music.mp4`;
const ARTIFACT = `http://127.0.0.1:4040/api/artifacts/project%3Ademo%3Abench/${TOKEN}/index.html?run=chart.js`;

describe('serverLinkPath', () => {
  it('returns the path, query and fragment of a deliverable or artifact link', () => {
    expect(serverLinkPath(DELIVERABLE)).toBe(`/api/deliverables/sess_1000000000000_00000000/${TOKEN}/ltx-chain-v2/chain-prefix-music.mp4`);
    expect(serverLinkPath(ARTIFACT)).toBe(`/api/artifacts/project%3Ademo%3Abench/${TOKEN}/index.html?run=chart.js`);
    expect(serverLinkPath(`https://lan-box:8443/api/deliverables/s/${TOKEN}/#top`)).toBe(`/api/deliverables/s/${TOKEN}/#top`);
  });

  it('accepts an origin-relative link and a folder link with no trailing path', () => {
    expect(serverLinkPath(`/api/deliverables/s/${TOKEN}/report.html`)).toBe(`/api/deliverables/s/${TOKEN}/report.html`);
    expect(serverLinkPath(`/api/artifacts/global%3Adash/${TOKEN}`)).toBe(`/api/artifacts/global%3Adash/${TOKEN}`);
  });

  it('leaves every other URL alone', () => {
    for (const url of [
      'https://example.com/docs',
      'http://127.0.0.1:4040/api/deliverables?sessionId=s',
      'http://127.0.0.1:4040/api/deliverables/recent?limit=5',
      'http://127.0.0.1:4040/api/deliverables/link?sessionId=s&path=a',
      'http://127.0.0.1:4040/api/artifacts/files?id=global%3Adash',
      `http://127.0.0.1:4040/api/deliverables/s/${TOKEN.slice(1)}/short-token.txt`,
      `http://127.0.0.1:4040/api/agent-sessions/s/${TOKEN}/x`,
      `file:///api/deliverables/s/${TOKEN}/x`,
      'not a url at all',
      '',
    ]) {
      expect(serverLinkPath(url), url).toBeNull();
    }
  });
});

describe('rebaseServerLink', () => {
  it('moves a server link onto the base the client talks to', () => {
    expect(rebaseServerLink(DELIVERABLE, 'http://192.168.0.10:3333/')).toBe(
      `http://192.168.0.10:3333/api/deliverables/sess_1000000000000_00000000/${TOKEN}/ltx-chain-v2/chain-prefix-music.mp4`,
    );
  });

  it('returns other URLs unchanged', () => {
    expect(rebaseServerLink('https://example.com/a', 'http://192.168.0.10:3333')).toBe('https://example.com/a');
  });
});

describe('rebaseServerLinksInText', () => {
  it('rewrites bare and markdown links, keeping the text around them', () => {
    const text = `Done: ${DELIVERABLE}. Also [the dashboard](${ARTIFACT}) and https://example.com/x.`;
    expect(rebaseServerLinksInText(text, 'http://phone-reachable:4040')).toBe(
      `Done: http://phone-reachable:4040/api/deliverables/sess_1000000000000_00000000/${TOKEN}/ltx-chain-v2/chain-prefix-music.mp4. ` +
        `Also [the dashboard](http://phone-reachable:4040/api/artifacts/project%3Ademo%3Abench/${TOKEN}/index.html?run=chart.js) ` +
        'and https://example.com/x.',
    );
  });

  it('returns text with no server link as it was', () => {
    const text = 'Nothing to see at https://example.com/api/x';
    expect(rebaseServerLinksInText(text, 'http://elsewhere')).toBe(text);
  });
});
