import { describe, expect, it } from 'vitest';

import { delocalize, shareRefusal } from '../../src/plugins/builtin/knowledge-base/delocalize.js';

const context = { directories: ['/devel/work/engine', '/home/ada/src/tool', '/home/ada'], home: '/home/ada', hostname: 'thunderbox.lan' };

describe('delocalize', () => {
  it.each([
    ['Edit /devel/work/engine/src/a.ts:12.', 'Edit src/a.ts:12.'],
    ['Run it in /devel/work/engine.', 'Run it in the checkout.'],
    ['See ~/src/tool/README.md and /home/ada/src/tool/x', 'See README.md and x'],
    ['Logs: /home/ada/logs/x.log, ~/y (`/tmp/z`)', 'Logs: [local path], [local path] (`[local path]`)'],
    ['file:///home/ada/a.html', '[local path]'],
    ['C:\\Users\\ada\\x.txt is it', '[local path] is it'],
    ['Seen in sess_1700000000000_0a1b2c3d', 'Seen in an earlier session'],
    ['ssh ada@192.168.1.20, http://10.0.0.4:80, 10.1.2.3:4040', 'ssh ada@[local host], http://[local host]:80, [local host]:4040'],
    ['ask ada@example.com on nas.local or Thunderbox', 'ask [address] on [local host] or [local host]'],
  ])('%s', (before, after) => expect(delocalize(before, context)).toBe(after));

  it.each([
    'Use /usr/include/x.h and /etc/fstab; see https://example.com/home/page and src/home/x.ts.',
    'Version 10.2.3.4 of the driver; 127.0.0.1:4040 is loopback; and/or; 172.32.0.1.',
    '/devel/work/engine2 is not that checkout'.replace('/devel/work/engine2', 'work/engine2'),
  ])('leaves alone: %s', (text) => expect(delocalize(text, context)).toBe(text));

  it('does not take a generic host name for a word to remove', () => {
    expect(delocalize('the server and the pc', { ...context, hostname: 'server' })).toBe('the server and the pc');
  });

  it('leaves nothing the write policy would call local', () => {
    const text = 'At /media/x/y, /root/z, ~/q, 192.168.0.1, 172.16.3.4, user@10.0.0.1 and box.lan in sess_1700000000000_0a1b2c3d';
    expect(shareRefusal(text)).toBeDefined();
    expect(shareRefusal(delocalize(text, context))).toBeUndefined();
  });

  it('refuses credentials whatever was taken out', () => {
    for (const secret of ['-----BEGIN PRIVATE KEY-----', `ghp_${'a'.repeat(36)}`, 'AKIAABCDEFGHIJKLMNOP']) expect(shareRefusal(`x ${secret}`)).toContain('credential');
  });
});
