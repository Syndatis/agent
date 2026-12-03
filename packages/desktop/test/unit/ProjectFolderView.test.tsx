/**
 * @vitest-environment jsdom
 *
 * The project folder panel's previews: markdown rendered, HTML in a sandboxed
 * frame (a project file's scripts off until asked, a deliverable's on), PDF in
 * the browser's viewer, and the Deliverables mode with links that open in a
 * new tab or are copied.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const api = vi.hoisted(() => ({
  listProjectFiles: vi.fn(),
  readProjectFile: vi.fn(),
  projectFileObjectUrl: vi.fn(),
  listDeliverables: vi.fn(),
  getDeliverableLink: vi.fn(),
  deliverableUrl: vi.fn(async (href: string) => `http://srv${href}`),
}));
vi.mock('../../src/lib/api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../src/lib/api')>()), ...api }));
const download = vi.hoisted(() => ({ saveFromLink: vi.fn(async () => {}) }));
vi.mock('../../src/lib/download', () => download);

// react-resizable-panels v4 requires ResizeObserver, which jsdom does not implement.
if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}

// Imported after vi.mock above so the component picks up the mock.
import ProjectFolderView, { htmlPreviewTab, isDeliverablePath, previewKind } from '../../src/components/ProjectFolderView';

const ROOT = '/work/proj';
const file = (name: string, dir = ROOT) => ({ name, path: `${dir}/${name}`, type: 'file' as const, size: 10 });

beforeEach(() => {
  localStorage.clear();
  api.listProjectFiles.mockResolvedValue({
    path: ROOT, parent: '/work',
    entries: [file('notes.md'), file('report.html'), file('paper.pdf'), file('main.ts')],
  });
  api.getDeliverableLink.mockResolvedValue(null);
  api.projectFileObjectUrl.mockImplementation(async (p: string) => `blob:http://app/${p.split('/').pop()}`);
  (URL as unknown as { revokeObjectURL: (u: string) => void }).revokeObjectURL = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
// A row's accessible name is its icon and its name.
const open = async (name: string) => {
  fireEvent.click(await screen.findByRole('button', { name: new RegExp(`${escape(name)}$`) }));
};

describe('ProjectFolderView previews', () => {
  test('classifies what it previews', () => {
    expect(previewKind('a.HTML')).toBe('html');
    expect(previewKind('x.pdf')).toBe('pdf');
    expect(previewKind('r.md')).toBe('markdown');
    expect(previewKind('main.ts')).toBe('other');
    expect(isDeliverablePath('/w/.synagent/deliverables/r.html')).toBe(true);
    expect(isDeliverablePath('/w/deliverables/r.html')).toBe(false);
  });

  test('markdown is rendered, not shown as a code block', async () => {
    api.readProjectFile.mockResolvedValue({ kind: 'text', language: 'markdown', content: '# Results\n\n| a | b |\n|---|---|\n| 1 | 2 |\n' });
    const { container } = render(<ProjectFolderView root={ROOT} sessionId="s1" />);
    await open('notes.md');
    await waitFor(() => expect(container.querySelector('h1')?.textContent).toBe('Results'));
    expect(container.querySelector('table')).not.toBeNull();
    expect(container.querySelector('code.language-markdown')).toBeNull();
  });

  test('other text keeps the highlighted code view', async () => {
    api.readProjectFile.mockResolvedValue({ kind: 'text', language: 'typescript', content: 'const a = 1;' });
    const { container } = render(<ProjectFolderView root={ROOT} sessionId="s1" />);
    await open('main.ts');
    await waitFor(() => expect(container.querySelector('code.language-typescript')).not.toBeNull());
  });

  test('HTML renders in a sandboxed frame from its bytes, scripts off until turned on', async () => {
    const { container } = render(<ProjectFolderView root={ROOT} sessionId="s1" />);
    await open('report.html');
    await waitFor(() => expect(container.querySelector('iframe')).not.toBeNull());
    expect(api.projectFileObjectUrl).toHaveBeenCalledWith(`${ROOT}/report.html`, 's1', 'html');
    expect(api.readProjectFile).not.toHaveBeenCalled();
    let frame = container.querySelector('iframe')!;
    expect(frame.getAttribute('src')).toBe('blob:http://app/report.html');
    expect(frame.getAttribute('sandbox')).toBe('allow-downloads');
    // Not a deliverable: no link to copy.
    expect(screen.queryByTitle(/Copy link/)).toBeNull();
    expect(screen.queryByTitle('Download')).toBeNull();

    fireEvent.click(screen.getByRole('button', { pressed: false, name: '⚡' }));
    frame = container.querySelector('iframe')!;
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-downloads');
    expect(frame.getAttribute('sandbox')).not.toContain('allow-same-origin');
  });

  test('a PDF goes to the browser viewer, unsandboxed', async () => {
    const { container } = render(<ProjectFolderView root={ROOT} sessionId="s1" />);
    await open('paper.pdf');
    await waitFor(() => expect(container.querySelector('iframe')).not.toBeNull());
    const frame = container.querySelector('iframe')!;
    expect(frame.getAttribute('src')).toBe('blob:http://app/paper.pdf');
    expect(frame.hasAttribute('sandbox')).toBe(false);
  });

  test('closing a preview revokes its object URL', async () => {
    const { container } = render(<ProjectFolderView root={ROOT} sessionId="s1" />);
    await open('report.html');
    await waitFor(() => expect(container.querySelector('iframe')).not.toBeNull());
    fireEvent.click(screen.getByTitle('Close file'));
    await waitFor(() => expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:http://app/report.html'));
  });

  test('Refresh lists an open folder again, so a file an agent just wrote there shows', async () => {
    const dir = { name: 'out', path: `${ROOT}/out`, type: 'dir' as const, size: 0 };
    api.listProjectFiles.mockImplementation(async (path: string) => (path === ROOT
      ? { path: ROOT, parent: '/work', entries: [dir] }
      : { path, parent: ROOT, entries: [file('a.txt', `${ROOT}/out`)] }));
    render(<ProjectFolderView root={ROOT} sessionId="s1" />);
    fireEvent.click(await screen.findByRole('button', { name: /out$/ }));
    expect(await screen.findByRole('button', { name: /a\.txt$/ })).toBeTruthy();
    api.listProjectFiles.mockImplementation(async (path: string) => (path === ROOT
      ? { path: ROOT, parent: '/work', entries: [dir] }
      : { path, parent: ROOT, entries: [file('a.txt', `${ROOT}/out`), file('b.txt', `${ROOT}/out`)] }));
    fireEvent.click(screen.getByTitle('Refresh'));
    expect(await screen.findByRole('button', { name: /b\.txt$/ })).toBeTruthy();
  });

  test('opening project HTML in a tab preserves the sandbox in a wrapper document', async () => {
    const opened = vi.spyOn(window, 'open').mockReturnValue(null);
    URL.createObjectURL = vi.fn(() => 'blob:http://app/wrapper');
    render(<ProjectFolderView root={ROOT} sessionId="s1" />);
    await open('report.html');
    fireEvent.click(await screen.findByTitle('Open in a new tab'));
    expect(URL.createObjectURL).toHaveBeenCalledWith(expect.any(Blob));
    expect(opened).toHaveBeenCalledWith('blob:http://app/wrapper', '_blank', 'noopener,noreferrer');
    const read = (blob: Blob) => new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.readAsText(blob);
    });
    const html = await read(htmlPreviewTab('blob:http://app/report', true));
    const doc = new DOMParser().parseFromString(html, 'text/html');
    expect(doc.querySelector('iframe')?.getAttribute('sandbox')).toBe('allow-scripts allow-downloads');
    expect(doc.querySelector('iframe')?.getAttribute('src')).toBe('blob:http://app/report');
    expect(doc.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content')).toContain("default-src 'none'");
    expect(doc.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content')).toContain("script-src https: 'unsafe-inline' 'unsafe-eval'");
    const staticPage = new DOMParser().parseFromString(await read(htmlPreviewTab('blob:http://app/report', false)), 'text/html');
    expect(staticPage.querySelector('iframe')?.getAttribute('sandbox')).toBe('allow-downloads');
    expect(staticPage.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content')).toContain("script-src 'none'");
    opened.mockRestore();
  });

  test('switching sessions clears the old preview and ignores a late file read', async () => {
    let finish!: (value: unknown) => void;
    api.readProjectFile.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const { container, rerender } = render(<ProjectFolderView root={ROOT} sessionId="s1" />);
    await open('notes.md');
    await waitFor(() => expect(api.readProjectFile).toHaveBeenCalled());
    rerender(<ProjectFolderView root="/work/other" sessionId="s2" />);
    finish({ kind: 'text', content: '# Old session', language: 'markdown' });
    await waitFor(() => expect(screen.queryByTitle('Close file')).toBeNull());
    expect(container.querySelector('h1')).toBeNull();
  });
});

describe('ProjectFolderView deliverables', () => {
  const FOLDER = `${ROOT}/.synagent/deliverables`;
  const TOKEN_PATH = '/api/deliverables/s1/tok';

  beforeEach(() => {
    api.listDeliverables.mockResolvedValue({
      folder: FOLDER,
      folderHref: `${TOKEN_PATH}/`,
      folderUrl: `http://127.0.0.1:4040${TOKEN_PATH}/`,
      entries: [
        { path: 'bench/report.html', size: 5, modified: '2026-11-06T00:00:00Z', href: `${TOKEN_PATH}/bench/report.html`, url: '' },
      ],
    });
  });

  test('the Deliverables mode lists published files and frames them by their link', async () => {
    const opened = vi.spyOn(window, 'open').mockReturnValue(null);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

    const { container } = render(<ProjectFolderView root={ROOT} sessionId="s1" />);
    fireEvent.click(await screen.findByRole('button', { name: '📦' }));
    await open('bench/report.html');
    await waitFor(() => expect(container.querySelector('iframe')).not.toBeNull());
    expect(localStorage.getItem('syndatis.projectFolder.deliverablesOnly')).toBe('1');
    // A deliverable is framed by its link (relative assets resolve), not a
    // blob, and runs its scripts, as the link does in any browser.
    const frame = () => container.querySelector('iframe')!;
    expect(frame().getAttribute('src')).toBe(`http://srv${TOKEN_PATH}/bench/report.html`);
    expect(frame().getAttribute('sandbox')).toBe('allow-scripts allow-downloads');
    expect(screen.getByRole('button', { name: '⚡' }).getAttribute('aria-pressed')).toBe('true');
    expect(api.projectFileObjectUrl).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTitle(/Copy link/));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(`http://srv${TOKEN_PATH}/bench/report.html`));
    // Download saves the file by its link, whatever the scripts toggle says.
    fireEvent.click(screen.getByTitle('Download'));
    await waitFor(() => expect(download.saveFromLink).toHaveBeenCalledWith(`http://srv${TOKEN_PATH}/bench/report.html`, 'report.html'));
    fireEvent.click(screen.getByTitle('Open in a new tab'));
    expect(opened).toHaveBeenLastCalledWith(`http://srv${TOKEN_PATH}/bench/report.html`, '_blank', 'noopener,noreferrer');

    // Scripts off: the frame and the new tab tell the server so.
    fireEvent.click(screen.getByRole('button', { name: '⚡' }));
    expect(frame().getAttribute('src')).toBe(`http://srv${TOKEN_PATH}/bench/report.html?scripts=0`);
    expect(frame().getAttribute('sandbox')).toBe('allow-downloads');
    fireEvent.click(screen.getByTitle('Open in a new tab'));
    expect(opened).toHaveBeenLastCalledWith(`http://srv${TOKEN_PATH}/bench/report.html?scripts=0`, '_blank', 'noopener,noreferrer');
    opened.mockRestore();
  });

  test('an empty folder says how files get there', async () => {
    api.listDeliverables.mockResolvedValue({ folder: FOLDER, folderHref: `${TOKEN_PATH}/`, folderUrl: '', entries: [] });
    localStorage.setItem('syndatis.projectFolder.deliverablesOnly', '1');
    render(<ProjectFolderView root={ROOT} sessionId="s1" />);
    expect(await screen.findByText(/No deliverables yet/)).toBeTruthy();
    expect(api.listProjectFiles).not.toHaveBeenCalled();
  });

  test('a parent can choose the mode, and the 📦 toggle asks it to change', async () => {
    const onChange = vi.fn();
    const { rerender } = render(<ProjectFolderView root={ROOT} sessionId="s1" deliverablesOnly onDeliverablesOnlyChange={onChange} />);
    expect(await screen.findByRole('button', { name: /bench\/report\.html$/ })).toBeTruthy();
    expect(api.listProjectFiles).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '📦' }));
    expect(onChange).toHaveBeenCalledWith(false);
    expect(localStorage.getItem('syndatis.projectFolder.deliverablesOnly')).toBe('0');
    // Still the parent's choice until it passes the new one down.
    expect(screen.getByText('Deliverables')).toBeTruthy();
    rerender(<ProjectFolderView root={ROOT} sessionId="s1" deliverablesOnly={false} onDeliverablesOnlyChange={onChange} />);
    expect(await screen.findByText('Project files')).toBeTruthy();
    await waitFor(() => expect(api.listProjectFiles).toHaveBeenCalled());
  });

  test('a deliverable opened from the file tree gets its link looked up', async () => {
    api.listProjectFiles.mockResolvedValue({ path: FOLDER, parent: ROOT, entries: [file('summary.md', FOLDER)] });
    api.getDeliverableLink.mockResolvedValue({ href: `${TOKEN_PATH}/summary.md`, url: '' });
    api.readProjectFile.mockResolvedValue({ kind: 'text', language: 'markdown', content: '![chart](chart.png)' });
    const { container } = render(<ProjectFolderView root={ROOT} sessionId="s1" />);
    await open('summary.md');
    await waitFor(() => expect(container.querySelector('img')).not.toBeNull());
    expect(api.getDeliverableLink).toHaveBeenCalledWith('s1', `${FOLDER}/summary.md`);
    // Its images resolve against the link.
    expect(container.querySelector('img')!.getAttribute('src')).toBe(`http://srv${TOKEN_PATH}/chart.png`);
    expect(screen.getByTitle(/Copy link/)).toBeTruthy();
  });

  test("a previewed deliverable shows images from its own folder only, never another host's", async () => {
    api.listProjectFiles.mockResolvedValue({ path: FOLDER, parent: ROOT, entries: [file('summary.md', FOLDER)] });
    api.getDeliverableLink.mockResolvedValue({ href: `${TOKEN_PATH}/summary.md`, url: '' });
    api.readProjectFile.mockResolvedValue({
      kind: 'text', language: 'markdown',
      content: '![chart](chart.png)\n\n![pixel](https://tracker.example/x.png)\n\n![other](/api/deliverables/s2/tok2/x.png)',
    });
    const { container } = render(<ProjectFolderView root={ROOT} sessionId="s1" />);
    await open('summary.md');
    await waitFor(() => expect(container.querySelector('img')).not.toBeNull());
    expect([...container.querySelectorAll('img')].map((img) => img.getAttribute('src'))).toEqual([`http://srv${TOKEN_PATH}/chart.png`]);
  });

  test('the Deliverables mode sorts and filters, shows each file\'s age, and remembers the sort', async () => {
    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
    api.listDeliverables.mockResolvedValue({
      folder: FOLDER,
      folderHref: `${TOKEN_PATH}/`,
      folderUrl: '',
      entries: [
        { path: 'summary.md', size: 5, modified: at(5), href: `${TOKEN_PATH}/summary.md`, url: '' },
        { path: 'bench/report.html', size: 900, modified: at(90), href: `${TOKEN_PATH}/bench/report.html`, url: '' },
        { path: 'Appendix.pdf', size: 40, modified: at(3000), href: `${TOKEN_PATH}/Appendix.pdf`, url: '' },
      ],
    });
    localStorage.setItem('syndatis.projectFolder.deliverablesOnly', '1');
    const { container } = render(<ProjectFolderView root={ROOT} sessionId="s1" />);
    await screen.findByRole('button', { name: /summary\.md$/ });
    const rows = () => [...container.querySelectorAll('button[style]')].map((b) => b.querySelector('span[title]')?.textContent);
    expect(rows()).toEqual(['summary.md', 'bench/report.html', 'Appendix.pdf']);
    expect(screen.getByText('5 min ago')).toBeTruthy();
    expect(screen.getByText('2 days ago')).toBeTruthy();

    fireEvent.change(screen.getByRole('combobox', { name: 'Sort deliverables' }), { target: { value: 'name' } });
    expect(rows()).toEqual(['Appendix.pdf', 'bench/report.html', 'summary.md']);
    expect(localStorage.getItem('syndatis.deliverables.folder.sort')).toBe('name');
    fireEvent.change(screen.getByRole('combobox', { name: 'Sort deliverables' }), { target: { value: 'oldest' } });
    expect(rows()).toEqual(['Appendix.pdf', 'bench/report.html', 'summary.md']);
    fireEvent.change(screen.getByRole('combobox', { name: 'Sort deliverables' }), { target: { value: 'largest' } });
    expect(rows()).toEqual(['bench/report.html', 'Appendix.pdf', 'summary.md']);

    const filter = screen.getByRole('searchbox', { name: 'Filter deliverables' });
    fireEvent.change(filter, { target: { value: 'BENCH' } });
    expect(rows()).toEqual(['bench/report.html']);
    expect(screen.getByText('1 of 3')).toBeTruthy();
    fireEvent.change(filter, { target: { value: 'nope' } });
    expect(rows()).toEqual([]);
    expect(screen.getByText('No deliverables match “nope”.')).toBeTruthy();
  });
});
