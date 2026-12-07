/**
 * shell_exec runs its command through a POSIX sh. Windows has no /bin/sh, so
 * the command there goes to Git for Windows' sh.exe, or to SYNDATIS_SH.
 */
import { describe, expect, test } from 'vitest';

import { posixShell } from '../../src/lib/run-command.js';

const only = (...files: string[]) => (file: string) => files.includes(file);

describe('posixShell', () => {
  test('is /bin/sh everywhere but Windows', () => {
    expect(posixShell('linux', {}, () => false)).toBe('/bin/sh');
    expect(posixShell('darwin', { SYNDATIS_SH: 'C:\\x\\sh.exe' }, () => false)).toBe('/bin/sh');
  });

  test('on Windows, SYNDATIS_SH wins', () => {
    expect(posixShell('win32', { SYNDATIS_SH: 'D:\\tools\\sh.exe', ProgramFiles: 'C:\\Program Files' }, () => true)).toBe('D:\\tools\\sh.exe');
  });

  test("on Windows, Git for Windows' sh.exe under Program Files", () => {
    const sh = 'C:\\Program Files\\Git\\bin\\sh.exe';
    expect(posixShell('win32', { ProgramFiles: 'C:\\Program Files' }, only(sh))).toBe(sh);
  });

  test('on Windows, a per-user Git install, or the Git folder on PATH', () => {
    const user = 'C:\\Users\\ada\\AppData\\Local\\Programs\\Git\\bin\\sh.exe';
    expect(posixShell('win32', { LOCALAPPDATA: 'C:\\Users\\ada\\AppData\\Local' }, only(user))).toBe(user);
    const portable = 'D:\\PortableGit\\bin\\sh.exe';
    expect(posixShell('win32', { Path: 'C:\\Windows;D:\\PortableGit\\cmd\\' }, only(portable))).toBe(portable);
    const usr = 'E:\\Git\\usr\\bin\\sh.exe';
    expect(posixShell('win32', { PATH: 'E:\\Git\\cmd' }, only(usr))).toBe(usr);
  });

  test('on Windows with no sh, says what to install', () => {
    expect(() => posixShell('win32', { ProgramFiles: 'C:\\Program Files', PATH: 'C:\\Windows' }, () => false))
      .toThrow(/Git for Windows.*SYNDATIS_SH/);
  });
});
