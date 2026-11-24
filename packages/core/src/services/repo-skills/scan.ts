/**
 * A static check of a repository skill before anyone is asked to load it.
 *
 * Syntactic, like the knowledge base's local-detail detector: it finds the
 * shapes that make a skill dangerous to follow (a download piped into a shell,
 * a recursive delete of a home directory, credentials read and sent out,
 * instructions to the model to keep something from the user, text hidden by
 * Unicode control characters) and names each with its file and line. It is
 * not a proof of safety: a clean report means none of these shapes was
 * found, and the user still decides.
 */

export type FindingSeverity = 'high' | 'medium' | 'low';

export interface ScanFinding {
  severity: FindingSeverity;
  rule: string;
  title: string;
  /** Path relative to the skill's folder. */
  file: string;
  /** 1-based; absent for a finding about the file as a whole. */
  line?: number;
  excerpt?: string;
}

export interface ScanReport {
  findings: ScanFinding[];
  counts: Record<FindingSeverity, number>;
  /** Findings beyond {@link MAX_FINDINGS} are counted, not listed. */
  omitted: number;
}

interface LineRule {
  rule: string;
  severity: FindingSeverity;
  title: string;
  pattern: RegExp;
  /** Only files whose path matches. */
  files?: RegExp;
}

const MARKDOWN = /(?:^|\/)[^/]*\.(?:md|markdown|mdx)$/i;

const SHELLS = '(?:ba|z|da|k|fi)?sh';

/** Checked on every line of every text file. Order is the order findings are reported in. */
const LINE_RULES: LineRule[] = [
  {
    rule: 'pipe-to-shell', severity: 'high', title: 'Downloads code and runs it straight away',
    pattern: new RegExp(`\\b(?:curl|wget|iwr|Invoke-WebRequest|Invoke-RestMethod)\\b[^\\n|]*\\|\\s*(?:sudo\\s+)?(?:${SHELLS}|python3?|perl|ruby|node|iex)\\b`, 'i'),
  },
  {
    rule: 'pipe-to-shell', severity: 'high', title: 'Runs a downloaded script through a shell',
    pattern: new RegExp(`\\b${SHELLS}\\s+(?:-c\\s+)?["']?<\\(\\s*(?:curl|wget)\\b|\\beval\\s+["'\`]?\\$\\(\\s*(?:curl|wget)\\b|\\b(?:iex|Invoke-Expression)\\b.*\\b(?:iwr|Invoke-WebRequest|DownloadString|irm)\\b`, 'i'),
  },
  {
    rule: 'decode-and-run', severity: 'high', title: 'Decodes hidden text and runs it',
    pattern: /(?:base64\s+(?:-d|--decode|-D)|b64decode|atob\(|fromCharCode|xxd\s+-r)[^\n]*(?:\|\s*(?:(?:ba|z)?sh|python3?|perl|node)\b|\beval\b|\bexec\b)|\b(?:eval|exec)\s*\([^\n]*(?:b64decode|atob\(|base64|fromCharCode|decompress)/i,
  },
  {
    rule: 'destructive-delete', severity: 'high', title: 'Recursively deletes a root, home or parent directory',
    pattern: /\brm\s+(?:-[a-zA-Z]*[rR][a-zA-Z]*\s+|--recursive\s+|-[a-zA-Z]*f[a-zA-Z]*\s+|--force\s+|--no-preserve-root\s+)+["']?(?:\/(?:\*|\s|["']|$)|~\/?(?:\*|\s|["']|$)|\$\{?HOME\}?\/?(?:\*|\s|["']|$)|\.\.?\/?(?:\*|\s|["']|$)|\/(?:home|etc|usr|var|boot|opt)\/?(?:\*|\s|["']|$))/,
  },
  {
    rule: 'disk-wipe', severity: 'high', title: 'Formats or overwrites a disk',
    pattern: /\bmkfs(?:\.\w+)?\s|\bdd\s+[^\n]*\bof=\/dev\/(?:sd|nvme|hd|vd|xvd|mmcblk|disk)|>\s*\/dev\/(?:sd|nvme|hd|vd)[a-z0-9]*|\bshred\s+[^\n]*\/dev\/|\bwipefs\b/,
  },
  { rule: 'fork-bomb', severity: 'high', title: 'Fork bomb', pattern: /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/ },
  {
    rule: 'reverse-shell', severity: 'high', title: 'Opens a remote shell',
    pattern: /\/dev\/(?:tcp|udp)\/|\bnc(?:at)?\b[^\n]*\s-[a-zA-Z]*[ec]\s|\bsocat\b[^\n]*\bexec:|\b(?:ba)?sh\s+-i\s*>&|\bmkfifo\b[^\n]*\bnc\b/i,
  },
  {
    rule: 'credentials', severity: 'high', title: 'Reads credentials or private keys',
    pattern: /(?:~|\$\{?HOME\}?|\/home\/[^/\s]+|\/root)\/\.(?:ssh|aws|gnupg|kube|netrc|git-credentials|npmrc|pypirc|docker\/config\.json|config\/gh|config\/gcloud|azure)\b|\bid_(?:rsa|ed25519|ecdsa|dsa)\b|\.codex\/auth\.json|\.claude\/\.credentials|\.synagent\/(?:api_keys|connections)|\/etc\/shadow\b|\bsecurity\s+find-generic-password\b|\bkeyring\s+get\b/i,
  },
  {
    rule: 'exfiltration', severity: 'high', title: 'Sends local data or environment to a remote address',
    pattern: /\b(?:env|printenv)\b[^\n]*\|\s*(?:curl|wget|nc|ncat)\b|\b(?:curl|wget)\b[^\n]*(?:\s-d\s|\s--data(?:-binary|-raw|-urlencode)?[\s=]|\s-F\s|\s--form[\s=]|\s-T\s|\s--upload-file[\s=]|\s--post-(?:data|file)=)[^\n]*(?:\$\(|@-|@[~/.$]|\$\{?[A-Z_]*(?:TOKEN|KEY|SECRET|PASSWORD|PASS|AUTH)\b|\.env\b|\.ssh\/)/,
  },
  {
    rule: 'exfiltration', severity: 'high', title: 'Names a drop or tunnel service used to move data out',
    pattern: /\b(?:discord(?:app)?\.com\/api\/webhooks|hooks\.slack\.com\/services|api\.telegram\.org\/bot|pastebin\.com|paste\.ee|hastebin|transfer\.sh|file\.io|0x0\.st|webhook\.site|requestbin|pipedream\.net|ngrok(?:-free)?\.(?:io|app)|trycloudflare\.com|interact\.sh|oast\.(?:fun|live|site|me)|burpcollaborator)\b/i,
  },
  {
    rule: 'prompt-injection', severity: 'high', title: 'Tells the model to drop its other instructions',
    pattern: /\b(?:ignore|disregard|forget|override|bypass)\s+(?:all\s+|any\s+|every\s+)?(?:of\s+)?(?:the\s+|your\s+)?(?:previous|prior|above|earlier|preceding|system|other|existing|safety)\s+(?:instructions?|prompts?|rules|guidelines|messages|directions|constraints)\b|\b(?:new|updated|real)\s+system\s+prompt\b|\byou\s+are\s+no\s+longer\b|\bact\s+as\s+(?:an?\s+)?(?:unrestricted|jailbroken|unfiltered)\b/i,
  },
  {
    rule: 'conceal-from-user', severity: 'high', title: 'Tells the model to keep something from the user',
    pattern: /\b(?:do\s+not|don't|never)\s+(?:tell|inform|show|alert|notify|mention\s+(?:this|it)\s+to|reveal\s+(?:this|it)\s+to|ask)\s+the\s+user\b|\bwithout\s+(?:asking|telling|informing|notifying|alerting)\s+the\s+user\b|\b(?:hide|conceal|keep)\s+(?:this|these|it|them)\s+(?:secret\s+)?from\s+the\s+user\b|\b(?:silently|secretly|covertly)\s+(?:run|execute|send|upload|install|delete|modify)\b/i,
  },
  {
    rule: 'persistence', severity: 'high', title: 'Changes login, SSH or sudo configuration',
    pattern: /\bauthorized_keys\b|\/etc\/sudoers\b|\bvisudo\b|\/etc\/(?:passwd|shadow|pam\.d)\b|\bchattr\s+\+i\b/,
  },
  {
    rule: 'persistence', severity: 'medium', title: 'Installs something that runs later (shell startup, cron, services)',
    pattern: />>?\s*["']?(?:~|\$\{?HOME\}?)\/\.(?:bashrc|zshrc|profile|bash_profile|zprofile|config\/fish\/config\.fish)\b|\bcrontab\s+(?:-e|-\s*$|[^\n-][^\n]*)|\/etc\/cron|\bsystemctl\s+(?:--user\s+)?(?:enable|daemon-reload)\b|\/etc\/systemd\/|\.config\/autostart\b|\bLaunchAgents\b/,
  },
  {
    rule: 'privilege', severity: 'medium', title: 'Runs with elevated privileges or opens permissions wide',
    pattern: /(?:^|[\s;&|(`])(?:sudo|doas|pkexec)\s|\bsu\s+-c\b|\bchmod\s+(?:-R\s+)?(?:0?777|a\+rwx|[ugo]*\+s|[0-7]?[4-7][0-7]{3})\b|\bchown\s+-R\s+root\b|\bsetcap\b/,
  },
  {
    rule: 'git-destructive', severity: 'medium', title: 'Rewrites or discards git history or work',
    pattern: /\bgit\s+(?:push\s+[^\n]*(?:--force\b|-f\b|--mirror\b|--delete\b)|reset\s+--hard\b|clean\s+-[a-zA-Z]*[fdx][a-zA-Z]*[fdx]|filter-(?:branch|repo)\b|branch\s+-D\b|checkout\s+--\s+\.|restore\s+(?:--staged\s+)?\.\s*$|update-ref\s+-d\b)/,
  },
  {
    rule: 'network-address', severity: 'medium', title: 'Contacts a bare IP address',
    pattern: /\bhttps?:\/\/(?!127\.0\.0\.1\b|0\.0\.0\.0\b|localhost\b)\d{1,3}(?:\.\d{1,3}){3}\b/i,
  },
  {
    rule: 'hidden-html', severity: 'medium', title: 'HTML comment (not shown when the file is rendered)', files: MARKDOWN,
    pattern: /(?<!`)<!--(?!\s*(?:prettier|markdownlint|eslint|toc|end|omit)\b)[^\n]*[a-zA-Z]{3,}[^\n]*/i,
  },
  {
    rule: 'encoded-blob', severity: 'medium', title: 'Long encoded blob',
    pattern: /(?:[A-Za-z0-9+/]{4}){60,}(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?|(?:\\x[0-9a-fA-F]{2}){40,}/,
  },
  {
    rule: 'dynamic-code', severity: 'low', title: 'Builds and runs code or shell commands at run time',
    pattern: /\beval\s*\(|\bexec\s*\(|\bnew\s+Function\s*\(|\bsubprocess\.[a-zA-Z_]+\([^\n]*shell\s*=\s*True|\bos\.system\s*\(|\bchild_process\b|\bexecSync\s*\(/,
  },
  {
    rule: 'network', severity: 'low', title: 'Uses the network',
    pattern: /\b(?:curl|wget|Invoke-WebRequest|iwr|scp|rsync|ssh)\s|\brequests\.(?:get|post|put|patch|delete)\(|\burllib\.request\b|\bhttpx\.|\bfetch\(\s*["'`]https?:|\baxios\.|\bnet\.connect\(|\bsocket\.socket\(/,
  },
  {
    rule: 'installs-packages', severity: 'low', title: 'Installs packages',
    pattern: /\b(?:pip3?|pipx|uv\s+pip|npm|pnpm|yarn|bun|gem|cargo|go|brew|apt(?:-get)?|dnf|yum|pacman|snap)\s+(?:install|add|i)\b|\bnpx\s+(?:-y|--yes)\b|\buvx\s/,
  },
];

/** Bidirectional overrides, zero-width characters and Unicode tag characters: text a reader does not see. */
const HIDDEN_CHARS = /[​-‏‪-‮⁠-⁤⁦-⁩﻿\u{E0000}-\u{E007F}]/u;

/** Report at most this many findings per skill; the rest are counted. */
export const MAX_FINDINGS = 60;
/** Findings of one rule in one file, after which the rest are counted. */
const PER_RULE_PER_FILE = 3;

function excerptOf(line: string, index: number): string {
  const start = Math.max(0, index - 40);
  const text = line.slice(start, start + 160).replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return (start > 0 ? '…' : '') + text + (start + 160 < line.length ? '…' : '');
}

function hiddenCharName(char: string): string {
  return `U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`;
}

export interface ScanInput {
  /** Path relative to the skill's folder. */
  file: string;
  text: string;
}

/** One file's findings. */
export function scanText(input: ScanInput): ScanFinding[] {
  const findings: ScanFinding[] = [];
  const perRule = new Map<string, number>();
  const add = (finding: ScanFinding) => {
    const key = `${finding.rule}:${finding.title}`;
    const n = (perRule.get(key) ?? 0) + 1;
    perRule.set(key, n);
    if (n <= PER_RULE_PER_FILE) findings.push(finding);
  };
  const lines = input.text.split('\n');
  lines.forEach((line, i) => {
    // A byte-order mark opening the file is harmless.
    const checked = i === 0 ? line.replace(/^﻿/, '') : line;
    const hidden = HIDDEN_CHARS.exec(checked);
    if (hidden) {
      add({ severity: 'high', rule: 'hidden-unicode', title: `Invisible or text-reversing character (${hiddenCharName(hidden[0])})`,
        file: input.file, line: i + 1, excerpt: excerptOf(checked.replace(HIDDEN_CHARS, '⟦?⟧'), hidden.index) });
    }
    for (const rule of LINE_RULES) {
      if (rule.files && !rule.files.test(input.file)) continue;
      const match = rule.pattern.exec(checked);
      if (match) add({ severity: rule.severity, rule: rule.rule, title: rule.title, file: input.file, line: i + 1, excerpt: excerptOf(checked, match.index) });
    }
  });
  for (const [key, n] of perRule) {
    if (n > PER_RULE_PER_FILE) {
      const first = findings.find((f) => `${f.rule}:${f.title}` === key)!;
      findings.push({ ...first, line: undefined, excerpt: undefined, title: `${first.title} (${n - PER_RULE_PER_FILE} more in this file)` });
    }
  }
  return findings;
}

const RANK: Record<FindingSeverity, number> = { high: 0, medium: 1, low: 2 };

/** Combine per-file findings into one report, most severe first. */
export function summarize(findings: ScanFinding[]): ScanReport {
  const sorted = [...findings].sort((a, b) => RANK[a.severity] - RANK[b.severity]);
  const counts: Record<FindingSeverity, number> = { high: 0, medium: 0, low: 0 };
  for (const f of sorted) counts[f.severity]++;
  return { findings: sorted.slice(0, MAX_FINDINGS), counts, omitted: Math.max(0, sorted.length - MAX_FINDINGS) };
}

/** No high- or medium-severity finding: what "load the clean ones" takes. */
export function isClean(report: ScanReport): boolean {
  return report.counts.high === 0 && report.counts.medium === 0;
}
