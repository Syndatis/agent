/**
 * What ties a claim to this machine or this session — a local path, a session
 * id, a LAN address. Such a claim is not true anywhere else, so it may not be
 * filed globally. (`/opt` and `/usr` are left alone: they name installs, which
 * hold on any machine with the same setup.)
 */
const LOCAL_DETAIL = /(?:^|[\s`'"(=:])((?:\/(?:devel|home|media|mnt|tmp|root)\/|~\/)[^\s`'")]*)|\b(sess_\d{10,}_[0-9a-f]+)\b|\b(192\.168\.\d{1,3}\.\d{1,3})\b/;

/** The first local detail in a would-be global claim, if any. */
export function localDetail(...texts: Array<string | undefined>): string | undefined {
  for (const text of texts) {
    const match = text ? LOCAL_DETAIL.exec(text) : null;
    if (match) return (match[1] ?? match[2] ?? match[3]).trim();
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
