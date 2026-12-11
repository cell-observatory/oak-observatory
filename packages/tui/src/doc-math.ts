/**
 * TeX math in the docs pane's markdown, drawn in Unicode: Greek letters and symbols, sub- and superscripts, fractions
 * (stacked in display math), roots, accents including `\widetilde`, `\mathbb`, `\text`, delimiters, operators with
 * limits, and labelled `\underbrace`s. A port of the subset Codex's terminal renderer draws (its markdown_render/math),
 * with the same rule for when `$` starts math, so prices and shell variables stay text. Anything outside the subset is
 * left exactly as written: no partial rendering.
 */
import { displayWidth } from './textwidth';

const MAX_ROWS = 16;
const MAX_COLUMNS = 256;
const MAX_MATH = 4096;

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const graphemeCount = (s: string): number => {
  // One code point is one grapheme: the segmenter, slow per call, is only asked about longer text.
  if (s.length < 2 || (s.length === 2 && s.codePointAt(0)! > 0xffff)) return s.length ? 1 : 0;
  let n = 0;
  for (const _ of graphemes.segment(s)) n++;
  return n;
};
const width = (s: string): number => displayWidth(s);

class Layout {
  constructor(public rows: string[], public baseline = 0) {}
  static text(s: string): Layout { return new Layout([s]); }
  width(): number { return this.rows.reduce((m, r) => Math.max(m, width(r)), 0); }
  single(): string | null { return this.rows.length === 1 ? this.rows[0] : null; }
  join(right: Layout): Layout | null {
    const baseline = Math.max(this.baseline, right.baseline);
    const height = Math.max(baseline + this.rows.length - this.baseline, baseline + right.rows.length - right.baseline);
    // Neighbouring fraction bars are kept apart so their numerators do not read as one number.
    const w = this.width() + (this.rows.length > 1 && right.rows.length > 1 ? 1 : 0);
    if (height > MAX_ROWS || w + right.width() > MAX_COLUMNS) return null;
    const rows: string[] = [];
    for (let i = 0; i < height; i++) {
      let row = this.rows[i - (baseline - this.baseline)] ?? '';
      row += ' '.repeat(w - width(row));
      row += right.rows[i - (baseline - right.baseline)] ?? '';
      rows.push(row);
    }
    return new Layout(rows, baseline);
  }
  annotated(a: Layout, above: boolean): Layout | null {
    const w = Math.max(this.width(), a.width());
    if (this.rows.length + a.rows.length > MAX_ROWS || w > MAX_COLUMNS) return null;
    const parts = above ? [a, this] : [this, a];
    const rows = parts.flatMap((p) => { const pad = ' '.repeat(Math.floor((w - p.width()) / 2)); return p.rows.map((r) => pad + r); });
    return new Layout(rows, above ? this.baseline + a.rows.length : this.baseline);
  }
}

export type MathMode = 'inline' | 'display';

const SUP = ['0123456789+-=()abcdefghijklmnoprstuvwxyz', '⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ᵃᵇᶜᵈᵉᶠᵍʰⁱʲᵏˡᵐⁿᵒᵖʳˢᵗᵘᵛʷˣʸᶻ'].map((s) => [...s]);
const SUB = ['0123456789+-=()aehijklmnoprstuvx', '₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ₐₑₕᵢⱼₖₗₘₙₒₚᵣₛₜᵤᵥₓ'].map((s) => [...s]);

const SYMBOLS: Record<string, string> = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ϵ', varepsilon: 'ε', zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'ϑ',
  iota: 'ι', kappa: 'κ', varkappa: 'ϰ', lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', varpi: 'ϖ', rho: 'ρ', varrho: 'ϱ',
  sigma: 'σ', varsigma: 'ς', tau: 'τ', upsilon: 'υ', phi: 'ϕ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π', Sigma: 'Σ', Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  sum: '∑', prod: '∏', coprod: '∐', int: '∫', iint: '∬', iiint: '∭', oint: '∮', infty: '∞', partial: '∂', nabla: '∇',
  hbar: 'ℏ', ell: 'ℓ', Re: 'ℜ', Im: 'ℑ', aleph: 'ℵ', imath: 'ı', jmath: 'ȷ', prime: '′', angle: '∠', dagger: '†', ddagger: '‡',
  pm: '±', mp: '∓', times: '×', cdot: '·', div: '÷', circ: '∘', bullet: '∙', oplus: '⊕', otimes: '⊗', odot: '⊙',
  le: '≤', leq: '≤', ge: '≥', geq: '≥', ne: '≠', neq: '≠', approx: '≈', propto: '∝', sim: '∼', simeq: '≃', cong: '≅',
  lesssim: '≲', gtrsim: '≳', ll: '≪', gg: '≫', perp: '⊥', parallel: '∥', equiv: '≡', in: '∈', notin: '∉', ni: '∋',
  subset: '⊂', subseteq: '⊆', supset: '⊃', supseteq: '⊇', cup: '∪', cap: '∩', bigcup: '⋃', bigcap: '⋂', bigwedge: '⋀',
  setminus: '∖', emptyset: '∅', varnothing: '∅', land: '∧', wedge: '∧', lor: '∨', vee: '∨', neg: '¬', lnot: '¬',
  top: '⊤', bot: '⊥', forall: '∀', exists: '∃', nexists: '∄', to: '→', rightarrow: '→', leftarrow: '←', leftrightarrow: '↔',
  mapsto: '↦', uparrow: '↑', downarrow: '↓', updownarrow: '↕', Leftarrow: '⇐', impliedby: '⇐', Rightarrow: '⇒', implies: '⇒',
  Leftrightarrow: '⇔', iff: '⇔', ldots: '…', dots: '…', cdots: '⋯', vdots: '⋮', ddots: '⋱',
};
const DELIMITERS: Record<string, string> = {
  langle: '⟨', rangle: '⟩', lbrace: '{', '{': '{', rbrace: '}', '}': '}', lbrack: '[', rbrack: ']', vert: '|', lvert: '|', rvert: '|',
  Vert: '‖', lVert: '‖', rVert: '‖', '|': '‖', lfloor: '⌊', rfloor: '⌋', lceil: '⌈', rceil: '⌉',
};
const symbol = (name: string): string | undefined => (Object.hasOwn(SYMBOLS, name) ? SYMBOLS[name] : Object.hasOwn(DELIMITERS, name) ? DELIMITERS[name] : undefined);
const ACCENTS: Record<string, string> = { hat: '̂', widehat: '̂', bar: '̄', tilde: '̃', widetilde: '̃', vec: '⃗', dot: '̇', ddot: '̈' };
const BLACKBOARD: Record<string, string> = { R: 'ℝ', C: 'ℂ', N: 'ℕ', Z: 'ℤ', Q: 'ℚ', P: 'ℙ' };
const CALLIGRAPHIC = [...'𝒜ℬ𝒞𝒟ℰℱ𝒢ℋℐ𝒥𝒦ℒℳ𝒩𝒪𝒫𝒬ℛ𝒮𝒯𝒰𝒱𝒲𝒳𝒴𝒵'];

type End = 'input' | 'group' | 'cell';

class Parser {
  depth = 0;
  constructor(public rest: string, public mode: MathMode, public stack: boolean) {}

  take(): string | undefined {
    const ch = this.rest.codePointAt(0);
    if (ch === undefined) return undefined;
    const s = String.fromCodePoint(ch);
    this.rest = this.rest.slice(s.length);
    return s;
  }

  sequence(end: End): Layout | null {
    if (this.depth >= 32) return null;
    this.depth++;
    let result: Layout | null = Layout.text('');
    let scripts = 0;
    let hasBase = false;
    while (this.rest.length) {
      const ch = this.rest[0];
      const trimmed = this.rest.trimStart();
      if (end === 'cell' && (trimmed.startsWith('}') || trimmed.startsWith('\\\\'))) { this.rest = trimmed; this.depth--; return result; }
      if (ch === '}') {
        if (end !== 'group') return null;
        this.take();
        this.depth--;
        return result;
      }
      if (ch === '^' || ch === '_') {
        const bit = ch === '^' ? 1 : 2;
        if (!hasBase || scripts & bit) return null;
        scripts |= bit;
      } else if (!/\s/.test(ch)) scripts = 0;
      const atom = this.atom();
      if (!atom) return null;
      if (!/\s/.test(ch) && ch !== '^' && ch !== '_') {
        // Flattening a compound base would change the scope of a following script.
        const s = atom.single();
        hasBase = s !== null && graphemeCount(s) === 1;
      }
      result = result.join(atom);
      if (!result) return null;
    }
    this.depth--;
    return end === 'input' ? result : null;
  }

  argument(): Layout | null {
    this.rest = this.rest.trimStart();
    if (this.rest.startsWith('^') || this.rest.startsWith('_')) return null;
    return this.atom();
  }

  /** A single-line argument: annotations inside it are not stacked. */
  compact(): Layout | null {
    const stack = this.stack;
    this.stack = false;
    const a = this.argument();
    this.stack = stack;
    return a;
  }

  atom(): Layout | null {
    if (this.depth >= 32) return null;
    this.depth++;
    const r = this.atomInner();
    this.depth--;
    return r;
  }

  atomInner(): Layout | null {
    const ch = this.take();
    if (ch === undefined) return null;
    if (ch === '{') return this.sequence('group');
    if (ch === '\\') return this.command();
    if (ch === '^' || ch === '_') {
      const arg = this.compact();
      const text = arg?.single();
      if (text === null || text === undefined) return null;
      const [plain, alphabet] = ch === '^' ? SUP : SUB;
      let out = '';
      for (const c of text) {
        const i = plain.indexOf(c);
        if (i < 0) return Layout.text(`${ch}{${text}}`);
        out += alphabet[i];
      }
      return Layout.text(out);
    }
    if ('}$%#&`'.includes(ch)) return null;
    if (/\s/.test(ch)) { this.rest = this.rest.trimStart(); return Layout.text(' '); }
    if (/\p{Cc}/u.test(ch)) return null;
    return Layout.text(ch);
  }

  command(): Layout | null {
    const name = /^[A-Za-z]*/.exec(this.rest)![0];
    if (!name) {
      const c = this.take();
      return c === ',' || c === ';' || c === ':' || c === ' ' ? Layout.text(' ') : c === '!' ? Layout.text('') : c === '%' || c === '{' || c === '}' ? Layout.text(c) : c === '|' ? Layout.text('‖') : null;
    }
    this.rest = this.rest.slice(name.length);
    if ((name === 'sum' || name === 'bigwedge' || name === 'int') && this.stack && (name !== 'int' || this.mode === 'display')) return this.operator(symbol(name)!);
    switch (name) {
      case 'frac': case 'dfrac': case 'tfrac': {
        const num = this.compact()?.single();
        const den = num == null ? null : this.compact()?.single();
        if (num == null || den == null) return null;
        if (this.mode === 'inline') return Layout.text(`((${num})/(${den}))`);
        const w = Math.max(width(num), width(den), 1);
        if (w > MAX_COLUMNS) return null;
        return new Layout([' '.repeat(Math.floor((w - width(num)) / 2)) + num, '─'.repeat(w), ' '.repeat(Math.floor((w - width(den)) / 2)) + den], 1);
      }
      case 'sqrt': {
        if (this.rest.trimStart().startsWith('[')) return null;
        const r = this.compact()?.single();
        return r == null ? null : Layout.text(`√(${r})`);
      }
      case 'mathbb': {
        const t = this.argument()?.single();
        return t != null && Object.hasOwn(BLACKBOARD, t) ? Layout.text(BLACKBOARD[t]) : null;
      }
      case 'mathcal': {
        const t = this.argument()?.single();
        if (t == null) return null;
        let out = '';
        for (const c of t) { const i = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.indexOf(c); if (i < 0) return null; out += CALLIGRAPHIC[i]; }
        return Layout.text(out);
      }
      case 'hat': case 'widehat': case 'bar': case 'tilde': case 'widetilde': case 'vec': case 'dot': case 'ddot': {
        const t = this.argument()?.single();
        if (t == null || graphemeCount(t) !== 1 || !t.trim() || width(t) === 0) return null;
        return Layout.text(t + ACCENTS[name]);
      }
      case 'mathrm': case 'mathbf': case 'mathit': return this.argument();
      case 'text': case 'operatorname': {
        const r = this.rest.trimStart();
        if (!r.startsWith('{')) return null;
        const end = r.indexOf('}');
        if (end < 0) return null;
        const t = r.slice(1, end);
        if (/[{\\$%#&]/.test(t) || /\p{Cc}/u.test(t)) return null;
        this.rest = r.slice(end + 1);
        return Layout.text(t);
      }
      case 'left': case 'right': case 'bigl': case 'bigr': {
        this.rest = this.rest.trimStart();
        const c = this.take();
        if (c === '.') return Layout.text('');
        if (c && '()[]|'.includes(c)) return Layout.text(c);
        if (c === '<') return Layout.text('⟨');
        if (c === '>') return Layout.text('⟩');
        if (c === '\\') {
          const n = /^(?:[A-Za-z]+|[\s\S])/u.exec(this.rest)?.[0] ?? '';
          this.rest = this.rest.slice(n.length);
          return Object.hasOwn(DELIMITERS, n) ? Layout.text(DELIMITERS[n]) : null;
        }
        return null;
      }
      case 'quad': case 'qquad': return Layout.text(' ');
      case 'sin': case 'cos': case 'tan': case 'log': case 'ln': case 'exp': case 'lim': case 'max': case 'min': return Layout.text(name);
      case 'boxed': {
        if (this.mode === 'inline') return null;
        const inner = this.argument();
        if (!inner) return null;
        const w = inner.width();
        if (inner.rows.length + 2 > MAX_ROWS || w + 4 > MAX_COLUMNS) return null;
        const border = '─'.repeat(w + 2);
        return new Layout([`┌${border}┐`, ...inner.rows.map((r) => `│ ${r}${' '.repeat(w - width(r))} │`), `└${border}┘`], inner.baseline + 1);
      }
      case 'underset': case 'overset': {
        const a = this.compact();
        const base = a && this.argument();
        if (!a || !base) return null;
        if (this.stack) return base.annotated(a, name === 'overset');
        const at = a.single(), b = base.single();
        return at == null || b == null ? null : Layout.text(`(${b})${name === 'underset' ? '_' : '^'}{${at}}`);
      }
      case 'underbrace': return this.underbrace();
      case 'substack': {
        let r = this.rest.trimStart();
        if (!r.startsWith('{')) return null;
        this.rest = r.slice(1);
        const rows: string[] = [];
        for (;;) {
          if (rows.length === MAX_ROWS) return null;
          this.rest = this.rest.trimStart();
          const row = this.sequence('cell')?.single();
          if (row == null) return null;
          rows.push(row.trim());
          if (this.rest.startsWith('}')) { this.rest = this.rest.slice(1); break; }
          if (!this.rest.startsWith('\\\\')) return null;
          this.rest = this.rest.slice(2);
        }
        r = rows.join('; ');
        return Layout.text(`(${r})`);
      }
    }
    const s = symbol(name);
    return s === undefined ? null : Layout.text(s);
  }

  /** `\sum`, `\bigwedge` and display `\int` with their limits above and below. */
  operator(sym: string): Layout | null {
    let lower: Layout | null = null, upper: Layout | null = null;
    for (;;) {
      const r = this.rest.trimStart();
      const c = r[0];
      if (c !== '_' && c !== '^') break;
      if ((c === '_' ? lower : upper) !== null) return null;
      this.rest = r.slice(1);
      const a = this.compact();
      if (!a) return null;
      if (c === '_') lower = a; else upper = a;
    }
    const w = Math.max(1, lower?.width() ?? 0, upper?.width() ?? 0);
    const left = Math.floor((w - 1) / 2);
    let base: Layout | null = Layout.text(' '.repeat(left) + sym + ' '.repeat(w - 1 - left));
    if (lower) base = base.annotated(lower, false);
    if (base && upper) base = base.annotated(upper, true);
    return base;
  }

  /** `\underbrace{expression}_{label}`: a brace the expression's width, its label centred under the tip. */
  underbrace(): Layout | null {
    if (this.mode !== 'display' || !this.stack) return null;
    this.rest = this.rest.trimStart();
    if (!this.rest.startsWith('{')) return null;
    const expression = this.compact()?.single()?.trim();
    if (expression == null) return null;
    this.rest = this.rest.trimStart();
    if (!this.rest.startsWith('_')) return null;
    this.rest = this.rest.slice(1).trimStart();
    if (!this.rest.startsWith('{')) return null;
    const label = this.compact()?.single()?.trim();
    if (label == null) return null;
    const w = width(expression), lw = width(label);
    if (!w || !lw) return null;
    const tip = Math.floor((w - 1) / 2), centre = Math.floor((lw - 1) / 2);
    const ePad = Math.max(0, centre - tip), lPad = Math.max(0, tip - centre);
    if (Math.max(ePad + w, lPad + lw) > MAX_COLUMNS) return null;
    const marker = w === 1 ? '┬' : w === 2 ? '└┘' : `└${'─'.repeat(Math.floor((w - 3) / 2))}┬${'─'.repeat(Math.floor((w - 2) / 2))}┘`;
    const pad = ' '.repeat(ePad);
    return new Layout([pad + expression, pad + marker, ' '.repeat(lPad) + label], 0);
  }
}

/** `source` (without its delimiters) as Unicode rows, or null when it is outside the subset. */
export function renderMath(source: string, mode: MathMode): string[] | null {
  if (source.length >= MAX_MATH) return null;
  const p = new Parser(source.trim(), mode, mode === 'display');
  const r = p.sequence('input');
  if (!r || r.rows.every((row) => !row.trim())) return null;
  return r.rows.map((row) => row.replace(/\s+$/, ''));
}

const escaped = (s: string, at: number): boolean => {
  let n = 0;
  for (let i = at - 1; i >= 0 && s[i] === '\\'; i--) n++;
  return n % 2 === 1;
};

export interface MathSpan { start: number; end: number; text: string }

/**
 * The inline math in one line of prose, rendered: `$…$` and `\(…\)`. Codex's rule decides what is math: an opening
 * `$` is not followed by a space, `(` or `{`; the closing one is not preceded by a space nor followed by a letter or
 * digit; `$5 and $10`, `$HOME`, `${HOME}`, `$(cmd)` and `$PATH$` are text; escaped dollars and code spans never open.
 * `protect` lists ranges that are not prose (code spans, link targets). With `verbatim`, a candidate outside the subset
 * is returned as written, as Codex restores it, so markdown does not read its backslashes, `_` or `*`.
 */
export function inlineMath(line: string, protect: [number, number][] = [], verbatim = false): MathSpan[] {
  if (!line.includes('$') && !line.includes('\\(')) return [];
  const out: MathSpan[] = [];
  const inside = (i: number): [number, number] | undefined => protect.find(([a, b]) => i >= a && i < b);
  let i = 0;
  while (i < line.length) {
    const p = inside(i);
    if (p) { i = p[1]; continue; }
    const rest = line.slice(i);
    let open: string, close: string;
    if (rest.startsWith('$$')) {
      // A `$$` in prose (a shell's PID) is not display math, and it never opens inline math.
      i += 2;
      continue;
    } else if (rest.startsWith('\\(')) { open = '\\('; close = '\\)'; }
    else if (rest.startsWith('$')) { open = '$'; close = '$'; }
    else { i++; continue; }
    const start = i;
    i += open.length;
    if (escaped(line, start)) continue;
    const body = line.slice(i, i + MAX_MATH);
    if (open === '$' && (/^\s/.test(body) || body.startsWith('(') || body.startsWith('{'))) continue;
    let end = -1;
    for (let k = body.indexOf(close[0]); k >= 0; k = body.indexOf(close[0], k + 1)) {
      if (body.startsWith(close, k) && !escaped(line, i + k)) { end = i + k; break; }
    }
    if (end < 0) continue;
    const spanEnd = end + close.length;
    if (protect.some(([a]) => a >= start && a < spanEnd)) continue;
    const formula = line.slice(i, end);
    if (open === '$') {
      const next = line[spanEnd];
      if (/\s$/.test(formula) || (next !== undefined && /[\p{L}\p{N}]/u.test(next))) continue;
      if ((formula !== '0' && /^[0-9]/.test(formula) && !/[\\^_=+\-*/<>]/.test(formula)) || (formula.length > 1 && /^[A-Z]+$/.test(formula))) {
        i = spanEnd;
        continue;
      }
    }
    const rows = renderMath(formula, 'inline');
    if (rows && rows.length === 1) out.push({ start, end: spanEnd, text: rows[0] });
    else if (verbatim) out.push({ start, end: spanEnd, text: line.slice(start, spanEnd) });
    i = spanEnd;
  }
  return out;
}

/** A display block's opener at the start of a line (after indentation): `$$` or `\[`. */
export function displayOpener(line: string): { lead: string; open: string; close: string } | null {
  const m = /^(\s*)(\$\$|\\\[)/.exec(line);
  if (!m || escaped(line, m[1].length)) return null;
  return { lead: m[1], open: m[2], close: m[2] === '$$' ? '$$' : '\\]' };
}

/**
 * Display math starting at `lines[at]`, as Codex pairs it: a closer followed by text on its line ends a one-line
 * formula without rendering it, and is passed over by a formula of several lines, which then needs a later closer.
 * Returns the source lines the formula owns and its rows: null rows (outside the subset, or a layout wider than `cols` less four)
 * leave those lines as written. Null when no closer comes within the formula's size limit.
 */
export function displayMath(lines: string[], at: number, cols: number): { rows: string[] | null; used: number } | null {
  const o = displayOpener(lines[at]);
  if (!o) return null;
  let body = lines[at].slice(o.lead.length + o.open.length);
  let formula = '';
  for (let used = 1; ; used++) {
    for (let k = closerAt(body, o.close, 0); k >= 0; k = closerAt(body, o.close, k + o.close.length)) {
      if (!body.slice(k + o.close.length).trim()) {
        formula += body.slice(0, k);
        const rows = formula.trim() ? renderMath(formula.replace(/\n/g, ' '), 'display') : null;
        // One row wraps like text; a laid-out formula must fit with four columns to spare, as in Codex.
        return { rows: rows && (rows.length === 1 || rows.every((r) => width(o.lead) + width(r) <= cols - 4)) ? rows.map((r) => o.lead + r) : null, used };
      }
      if (used === 1) return { rows: null, used };
    }
    formula += body + '\n';
    if (at + used >= lines.length || formula.length > MAX_MATH) return null;
    body = lines[at + used];
  }
}

function closerAt(s: string, close: string, from: number): number {
  for (let k = s.indexOf(close, from); k >= 0; k = s.indexOf(close, k + 1)) if (!escaped(s, k)) return k;
  return -1;
}
