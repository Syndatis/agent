import { openExternal } from './open-external';
import { isTauriMobile } from './surface';

/**
 * A deliverable's link told to save the file: the server answers `?download=1`
 * with `Content-Disposition: attachment`, which also works when the app and the
 * server are on different origins (the anchor's `download` attribute does not).
 */
export function downloadUrl(link: string): string {
  if (/[?&]download=1(&|$)/.test(link)) return link;
  return `${link}${link.includes('?') ? '&' : '?'}download=1`;
}

/**
 * Save the file a link points at. The Android app hands the link to the system
 * browser, since its webview has no download handling; elsewhere a hidden
 * anchor starts the download without leaving the page.
 */
export async function saveFromLink(link: string, name: string): Promise<void> {
  const href = downloadUrl(link);
  if (isTauriMobile()) {
    await openExternal(href);
    return;
  }
  const anchor = document.createElement('a');
  anchor.href = href;
  anchor.download = name;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}
