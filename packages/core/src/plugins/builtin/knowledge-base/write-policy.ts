const OCTET = '(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)';

/**
 * What ties a claim to this machine or this session — a local path, a session
 * id, a LAN address or host. Such a claim is not true anywhere else, so it may
 * not be filed globally. (`/opt` and `/usr` are left alone: they name installs,
 * which hold on any machine with the same setup. Loopback is left alone too:
 * `localhost:8080` as a tool's default is true on every machine.) A 10.x
 * address counts only where it reads as one (in a URL, after `@`, or before a
 * port), since a four-part version number looks the same.
 */
const LOCAL_DETAILS: RegExp[] = [
  /(?:^|[\s`'"(=:])((?:\/(?:devel|home|media|mnt|tmp|root)\/|~\/)[^\s`'")]*)/,
  /\b(sess_\d{10,}_[0-9a-f]+)\b/,
  new RegExp(`\\b(192\\.168\\.${OCTET}\\.${OCTET})\\b`),
  new RegExp(`\\b(172\\.(?:1[6-9]|2\\d|3[01])\\.${OCTET}\\.${OCTET})\\b`),
  new RegExp(`(?:\\/\\/|@)(10\\.${OCTET}\\.${OCTET}\\.${OCTET})\\b|\\b(10\\.${OCTET}\\.${OCTET}\\.${OCTET}):\\d`),
  /\b([a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.(?:local|lan))(?![\w-]|\.\w)/i,
];

/** The first local detail in a would-be global claim, if any. */
export function localDetail(...texts: Array<string | undefined>): string | undefined {
  for (const text of texts) {
    if (!text) continue;
    for (const pattern of LOCAL_DETAILS) {
      const match = pattern.exec(text);
      const found = match?.slice(1).find((group) => group !== undefined);
      if (found) return found.trim();
    }
  }
  return undefined;
}

function refuseLocalGlobal(detail: string): string {
  return `A global entry is read by every project, and this one names '${detail}', which is only true on this machine or in this session. ` +
    "Record it with scope 'project' (or 'task'), or restate the claim without it if it really holds anywhere.";
}

/** Check every authored field of an agent's global write, including inherited evidence. */
export function checkGlobalFields(scope: string | undefined, ...texts: Array<string | undefined>): void {
  if (scope !== 'global') return;
  const detail = localDetail(...texts);
  if (detail) throw new Error(refuseLocalGlobal(detail));
}
