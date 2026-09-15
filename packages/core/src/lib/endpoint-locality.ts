/**
 * Is this base URL served from this machine or its LAN?
 *
 * The streaming watchdog gives a local model minutes before the first token,
 * because prefill on a large context genuinely takes that long on consumer
 * hardware. A hosted gateway gets no such benefit of the doubt: one that has
 * sent nothing for two minutes is not prefilling, it is down — and waiting ten
 * minutes for it, three times over, is how a dead provider once held a chat
 * for half an hour with nothing on screen.
 *
 * Local means loopback, a private or link-local address, a bare host name, or
 * a name under a LAN-only suffix. Anything that cannot be parsed is treated
 * as local: the generous allowance is the safe default, the short one is not.
 */
export function isLocalEndpoint(baseUrl: string | undefined): boolean {
  if (!baseUrl) return true;
  let host: string;
  try {
    host = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return true;
  }
  if (!host) return true;
  // URL keeps the brackets on IPv6 literals.
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;

  if (bare === 'localhost' || bare.endsWith('.localhost')) return true;
  if (bare === '::1' || bare === '::' || bare === '0.0.0.0') return true;
  if (/^(fc|fd)[0-9a-f]{2}:/i.test(bare) || /^fe[89ab][0-9a-f]:/i.test(bare)) return true;

  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(bare);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return (
      a === 10 ||
      a === 127 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254)
    );
  }

  if (!bare.includes('.')) return true; // a bare LAN host name
  return /\.(local|lan|internal|home|home\.arpa|intranet|corp)$/.test(bare);
}
