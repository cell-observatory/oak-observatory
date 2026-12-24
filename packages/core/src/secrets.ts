/** A location in the exported document. Indexes are zero-based and null for non-array sections. */
export interface TraceSecret {
  kind: string;
  section: string;
  index: number | null;
  field: string;
  preview: string;
}

const patterns: ReadonlyArray<[string, RegExp]> = [
  ['aws-access-key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ['private-key', /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/],
  ['github-token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{50,255})\b/],
  ['slack-token', /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/],
  ['npm-token', /\bnpm_[A-Za-z0-9]{36}\b/],
  ['jwt', /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{8,}(?![\w-])/],
  ['credential-file', /(?:^|[\s/"'\\=])((?:\.env(?:\.(?!example\b|sample\b|template\b|dist\b)[\w-]+)?|id_(?:rsa|ed25519|ecdsa|dsa)|[\w.-]{1,255}\.pem))(?=$|[\s"'/:,;\\])/],
];

const assignment = /\b(?:[A-Z0-9]+_)*(?:password|secret|token|api_key)[ \t]*=[ \t]*(?:"([^"\r\n]{1,512})"|'([^'\r\n]{1,512})'|([^\s"';&|]{1,512}))/gi;
const placeholder = /^(?:\$|<|\{|%|\*|(?:your|example|placeholder|change[-_]?me|replace[-_]?me|dummy|redacted|none|null|true|false|test|xxx+)(?:[-_]|$))/i;

/** One flag per kind per field. The flag contains only a short prefix, never the matched text. */
export function scanTraceSecrets(section: string, value: unknown, index: number | null = null, field = ''): TraceSecret[] {
  const flags: TraceSecret[] = [];

  function scan(text: string, index: number | null, field: string): void {
    function flag(kind: string, match: string): void {
      const prefix = match.slice(0, Math.min(3, match.length - 1)).replace(/[^\w.\-]/g, '');
      flags.push({ kind, section, index, field, preview: prefix + '…' });
    }
    for (const [kind, pattern] of patterns) {
      const match = pattern.exec(text);
      if (match) flag(kind, match[1] ?? match[0]);
    }
    for (const match of text.matchAll(assignment)) {
      const value = match[1] ?? match[2] ?? match[3];
      if (value.length >= 4 && !placeholder.test(value)) {
        flag('credential-assignment', value);
        break;
      }
    }
  }

  function visit(item: unknown, index: number | null, field: string): void {
    if (typeof item === 'string') scan(item, index, field || section);
    else if (Array.isArray(item)) item.forEach((entry, n) =>
      visit(entry, field ? index : n, field ? `${field}[${n}]` : ''));
    else if (item && typeof item === 'object') {
      Object.entries(item).forEach(([key, entry], n) => {
        // Text can also be a map key. Keep those keys out of the flag's location when they match.
        const keyField = field ? `${field}[key ${n}]` : `[key ${n}]`;
        const before = flags.length;
        scan(key, index, keyField);
        const entryField = flags.length === before && /^[\w-]{1,80}$/.test(key)
          ? (field ? `${field}.${key}` : key)
          : keyField;
        visit(entry, index, entryField);
      });
    }
  }
  visit(value, index, field);
  return flags;
}
