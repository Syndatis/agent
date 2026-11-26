/**
 * Settings kept in the browser's storage, read and written so that a missing
 * or refused storage never throws: private windows refuse writes, and Node 22
 * exposes a `localStorage` global whose methods are undefined unless the
 * process was started with `--localstorage-file`, so the usual `typeof`
 * guard passes and the call then throws. The method itself is probed.
 */
export function settingsStorage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' && typeof localStorage.getItem === 'function' ? localStorage : null;
  } catch {
    return null;
  }
}

export function readSetting(key: string): string | null {
  try {
    return settingsStorage()?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

export function writeSetting(key: string, value: string): void {
  try {
    settingsStorage()?.setItem(key, value);
  } catch {
    // Remembered only where storage allows.
  }
}

export function removeSetting(key: string): void {
  try {
    settingsStorage()?.removeItem(key);
  } catch {
    // Nothing to forget.
  }
}
