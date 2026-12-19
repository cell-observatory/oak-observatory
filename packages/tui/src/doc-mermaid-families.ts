/**
 * Bounded sequence, state, class and ER diagrams. Adapted from OpenAI Codex 0.179.0 (Apache-2.0),
 * codex-rs/mermaid/src/{syntax,sequence,state,relations,draw}.rs. The grammars, limits, relationship
 * lanes and endpoint notation follow that renderer; labels wrap to fit the pane. Flowcharts keep
 * their independent layered layout in doc-mermaid.ts. No I/O; the Docs controller caches the result.
 */
import { displayWidth } from './textwidth';
import type { MermaidFailure, Role } from './doc-mermaid';

type Span = { text: string; role: Role };
type Result = { rows: Span[][]; topDown: boolean } | { failure: MermaidFailure };
type Cell = { ch: string; role: Role };
type Direction = 'TD' | 'TB' | 'BT' | 'LR' | 'RL';
interface Node { id: string; label: string; declared: boolean; members: string[] }
interface Edge { from: number; to: number; label: string; target: string; sourceTip: string; targetTip: string; dashed: boolean }
interface Graph { direction: Direction; nodes: Node[]; edges: Edge[] }
const MAX_SOURCE = 16 * 1024, MAX_LABEL = 40, MAX_CELLS = 64 * 1024;
/** Sequence message arrows, in the order a message is matched against them. */
const SEQUENCE_ARROWS = ['-->>', '->>', '-->', '->', '--x', '-x'] as const;

class Refused extends Error { constructor(readonly reason: MermaidFailure = 'unsupported') { super(reason); } }
const width = (text: string): number => /^[ -~]*$/.test(text) ? text.length : displayWidth(text);

function label(text: string): string {
  if (!text.trim() || /<[A-Za-z/!?]/.test(text)) throw new Refused();
  let sum = 0;
  for (const ch of text) {
    const w = width(ch);
    if (/[\p{Cc}\p{Cf}\p{Cs}]/u.test(ch) || '┌┐└┘├┤╪◄'.includes(ch) || w === 0) throw new Refused();
    sum += w;
  }
  if (sum !== width(text)) throw new Refused();
  if (sum > MAX_LABEL) throw new Refused('limit');
  return text;
}

function identifier(s: { rest: string }): string {
  s.rest = s.rest.trimStart();
  const id = /^[A-Za-z0-9_]*/.exec(s.rest)![0];
  if (!/^[A-Za-z]/.test(id) || id.length > MAX_LABEL) throw new Refused();
  s.rest = s.rest.slice(id.length);
  return id;
}

/** Codex syntax.rs: quotes in sequence/colon text are literal; class member lines keep semicolons. */
function statements(source: string): string[] {
  const out: string[] = [];
  let classBody = false;
  for (const line of source.split(/\r?\n/)) {
    let rest = line.trim();
    if (rest.startsWith('%%{')) throw new Refused();
    if (rest.startsWith('%%')) continue;
    if (/[#&][A-Za-z0-9_]+;/.test(rest)) throw new Refused();
    while (rest) {
      const header = out[0];
      if (header === 'classDiagram' && (classBody || /^class [^{;]+\{/.test(rest))) {
        classBody = rest !== '}';
        out.push(rest); break;
      }
      let literal = header === 'sequenceDiagram', quoted = false, end = -1;
      for (let i = 0; i < rest.length; i++) {
        const ch = rest[i];
        if (ch === '"' && !literal) quoted = !quoted;
        else if (ch === ':' && !quoted && /^(classDiagram|stateDiagram(?:-v2)?)$/.test(header)) literal = true;
        else if (ch === ';' && !quoted) { end = i; break; }
      }
      const part = end < 0 ? rest : rest.slice(0, end);
      if (part.trim()) out.push(part.trim());
      rest = end < 0 ? '' : rest.slice(end + 1).trim();
    }
  }
  return out;
}

function node(g: Graph, id: string): number {
  const at = g.nodes.findIndex((n) => n.id === id);
  if (at >= 0) return at;
  if (g.nodes.length === 16) throw new Refused('limit');
  g.nodes.push({ id, label: id, declared: false, members: [] });
  return g.nodes.length - 1;
}
function member(n: Node, text: string): void {
  if (n.members.length === 16) throw new Refused('limit');
  n.members.push(text);
}
function description(n: Node, text: string): void {
  if (n.declared) member(n, text);
  else { n.label = text; n.declared = true; }
}
function edge(g: Graph, e: Edge): void {
  if (g.edges.length === 24) throw new Refused('limit');
  g.edges.push(e);
}
function direction(value: string): Direction {
  if (!/^(TD|TB|BT|LR|RL)$/.test(value)) throw new Refused();
  return value as Direction;
}
function colon(s: { rest: string }, required = false): string {
  const rest = s.rest.trim();
  if (!rest && !required) return '';
  if (!rest.startsWith(':') || rest.startsWith('::')) throw new Refused();
  return label(rest.slice(1).trim());
}
function messageText(s: { rest: string }): string {
  const rest = s.rest.trimStart();
  if (!rest.startsWith(':')) throw new Refused();
  return label(rest.slice(1).trim());
}

function state(body: string[]): Graph {
  const g: Graph = { direction: 'TD', nodes: [], edges: [] };
  let directed = false;
  for (const line of body) {
    if (/^(state|direction|note|end|hide)$/.test(line)) throw new Refused();
    if (line.startsWith('direction ')) {
      if (directed) throw new Refused();
      g.direction = direction(line.slice(10).trim()); directed = true; continue;
    }
    const alias = /^state "([^"]*)"\s+as (.*)$/.exec(line);
    if (alias) {
      const s = { rest: alias[2] }, at = node(g, identifier(s));
      if (s.rest.trim()) throw new Refused();
      description(g.nodes[at], label(alias[1])); continue;
    }
    const s = { rest: line };
    const endpoint = (initial: boolean): number => {
      s.rest = s.rest.trimStart();
      if (!s.rest.startsWith('[*]')) return node(g, identifier(s));
      s.rest = s.rest.slice(3);
      const at = node(g, initial ? '[initial]' : '[final]');
      g.nodes[at].label = initial ? '● initial' : '◎ final';
      return at;
    };
    const from = endpoint(true);
    s.rest = s.rest.trim();
    if (/^acc(title|descr)$/i.test(g.nodes[from].id) && s.rest.startsWith(':')) throw new Refused();
    if (!s.rest && g.nodes[from].id !== '[initial]') continue;
    if (s.rest.startsWith(':')) {
      if (g.nodes[from].id === '[initial]') throw new Refused();
      description(g.nodes[from], colon(s, true)); continue;
    }
    if (!s.rest.startsWith('-->')) throw new Refused();
    s.rest = s.rest.slice(3);
    const to = endpoint(false);
    edge(g, { from, to, label: colon(s), target: '', sourceTip: '─', targetTip: '◄', dashed: false });
  }
  if (!g.nodes.length) throw new Refused();
  return g;
}

function cardinality(s: { rest: string }): string {
  s.rest = s.rest.trimStart();
  if (!s.rest.startsWith('"')) return '';
  const end = s.rest.indexOf('"', 1);
  if (end < 0) throw new Refused();
  const text = label(s.rest.slice(1, end));
  s.rest = s.rest.slice(end + 1);
  return text;
}
function attribute(line: string): string {
  const s = { rest: line }, type = identifier(s);
  if (!/^\s/.test(s.rest)) throw new Refused();
  const name = identifier(s), rest = s.rest.trim();
  const quote = rest.indexOf('"');
  const keys = (quote < 0 ? rest : rest.slice(0, quote)).trim();
  let comment = '';
  if (quote >= 0) {
    if (!rest.endsWith('"') || quote === rest.length - 1) throw new Refused();
    comment = label(rest.slice(quote + 1, -1));
    if (comment.includes('"')) throw new Refused();
  }
  if (keys && !keys.split(',').every((k) => /^(PK|FK|UK)$/.test(k.trim()))) throw new Refused();
  return label(`${type} ${name}${keys ? ' ' + keys : ''}${comment ? ' — ' + comment : ''}`);
}

function relations(body: string[], er: boolean): Graph {
  const g: Graph = { direction: 'TD', nodes: [], edges: [] };
  let block = -1, directed = false;
  for (const line of body) {
    if (block >= 0) {
      if (line === '}') block = -1;
      else {
        if (!er && /[{}]/.test(line)) throw new Refused();
        member(g.nodes[block], er ? attribute(line) : label(line));
      }
      continue;
    }
    if (line.startsWith('direction ')) {
      if (directed) throw new Refused();
      g.direction = direction(line.slice(10).trim()); directed = true; continue;
    }
    const declaration = !er && line.startsWith('class ');
    const s = { rest: declaration ? line.slice(6) : line }, id = identifier(s);
    s.rest = s.rest.trimStart();
    if (!declaration && (er ? /^acc(title|descr)$/i : /^acc(Title|Descr)$/).test(id) && /^[:{]/.test(s.rest)) throw new Refused();
    const from = node(g, id);
    if (s.rest === '{' && (er || declaration)) { block = from; continue; }
    if (declaration || (er && !s.rest)) {
      if (s.rest) throw new Refused();
      continue;
    }
    if (!er && s.rest.startsWith(':')) { member(g.nodes[from], colon(s, true)); continue; }
    let sourceCard = er ? '' : cardinality(s), targetCard = '', sourceTip = '─', targetTip = '─';
    s.rest = s.rest.trimStart();
    const op = /^(.*?)(--|\.\.)/.exec(s.rest);
    if (!op || op[1].length > 2) throw new Refused();
    const left = op[1], dashed = op[2] === '..';
    s.rest = s.rest.slice(op[0].length);
    if (er) {
      sourceCard = ({ '||': '1', '|o': '0..1', '}|': '1..many', '}o': '0..many' } as Record<string, string>)[left];
      const right = /^(\|\||o\||\|\{|o\{)/.exec(s.rest)?.[0];
      if (!sourceCard || !right) throw new Refused();
      targetCard = ({ '||': '1', 'o|': '0..1', '|{': '1..many', 'o{': '0..many' } as Record<string, string>)[right];
      s.rest = s.rest.slice(right.length);
    } else {
      sourceTip = ({ '': '─', '<': '◄', '<|': '◁', '*': '◆', o: '◇' } as Record<string, string>)[left];
      if (!sourceTip) throw new Refused();
      for (const [token, tip] of [['|>', '◁'], ['>', '◄'], ['*', '◆'], ['o', '◇']]) {
        if (!s.rest.startsWith(token) || (token === 'o' && /^[A-Za-z0-9_]/.test(s.rest.slice(1)))) continue;
        targetTip = tip; s.rest = s.rest.slice(token.length); break;
      }
      targetCard = cardinality(s);
    }
    const to = node(g, identifier(s)), text = colon(s, er);
    if (er && text.includes('"')) throw new Refused();
    edge(g, { from, to, sourceTip, targetTip, dashed,
      label: [sourceCard ? `(${sourceCard})` : '', text].filter(Boolean).join(' '), target: targetCard ? `(${targetCard})` : '' });
  }
  if (block >= 0 || !g.nodes.length) throw new Refused();
  return g;
}

/** Wrap at words, splitting a long word at display cells; never elide a label or split a wide character. */
function wrap(text: string, columns: number): string[] {
  const rows: string[] = [];
  let line = '';
  for (let word of text.split(/\s+/).filter(Boolean)) {
    while (width(word) > columns) {
      if (line) { rows.push(line); line = ''; }
      let head = '', used = 0;
      for (const ch of word) { const w = width(ch); if (used + w > columns) break; head += ch; used += w; }
      if (!head) throw new Refused('wide');
      rows.push(head); word = word.slice(head.length);
    }
    if (!word) continue;
    if (line && width(line) + 1 + width(word) > columns) { rows.push(line); line = ''; }
    line += (line ? ' ' : '') + word;
  }
  if (line || !rows.length) rows.push(line);
  return rows;
}

class Canvas {
  readonly cells: Cell[][];
  constructor(readonly cols: number, readonly rows: number) {
    if (cols * rows > MAX_CELLS) throw new Refused('limit');
    this.cells = Array.from({ length: rows }, () => Array.from({ length: cols }, () => ({ ch: ' ', role: 'edge' as Role })));
  }
  put(x: number, y: number, ch: string, role: Role = 'edge'): void {
    if (x < 0 || y < 0 || x >= this.cols || y >= this.rows) throw new Refused();
    this.cells[y][x] = { ch, role };
  }
  text(x: number, y: number, text: string): void {
    for (const ch of text) {
      const w = width(ch);
      this.put(x, y, ch, 'text');
      for (let k = 1; k < w; k++) this.put(x + k, y, '', 'text');
      x += w;
    }
  }
  finish(): Span[][] {
    return this.cells.map((row) => {
      const spans: Span[] = [];
      for (const c of row) {
        if (!c.ch) continue;
        const last = spans[spans.length - 1];
        if (last?.role === c.role) last.text += c.ch;
        else spans.push({ text: c.ch, role: c.role });
      }
      while (spans.length) {
        const last = spans[spans.length - 1];
        last.text = last.text.trimEnd();
        if (last.text) break;
        spans.pop();
      }
      return spans;
    });
  }
}

const transpose = (ch: string): string => ({ '─': '│', '│': '─', '┄': '┆', '┆': '┄', '┐': '└', '└': '┐',
  '├': '┬', '┬': '├', '◄': '▲', '▲': '◄', '◁': '△', '△': '◁' } as Record<string, string>)[ch] ?? ch;

/** Codex draw.rs: each relationship has a separate lane and ports, with labels beside their own endpoint. */
function graphCanvas(g: Graph, columns: number, wrapWidth: number): Canvas {
  const horizontal = g.direction === 'LR' || g.direction === 'RL';
  const labels = g.nodes.map((n) => [...wrap(n.label, wrapWidth), ...(n.members.length ? ['─'.repeat(Math.min(width(n.label), wrapWidth)), ...n.members.flatMap((m) => wrap(m, wrapWidth))] : [])]);
  const edges = g.edges.map((e) => ({ ...e, labelRows: wrap(e.label, wrapWidth), targetRows: wrap(e.target, wrapWidth) }));
  const labelWidth = Math.max(0, ...edges.flatMap((e) => [...e.labelRows, ...e.targetRows].map(width)));
  const labelHeight = Math.max(1, ...edges.flatMap((e) => [e.labelRows.length, e.targetRows.length]));
  const boxCross = horizontal ? Math.max(...labels.map((ls) => ls.length)) + 2 : Math.max(...labels.flat().map(width)) + 4;
  const counts = g.nodes.map(() => 0);
  const ports = edges.map((e) => {
    const source = counts[e.from]; counts[e.from] += horizontal ? 1 : e.labelRows.length;
    const target = counts[e.to]; counts[e.to] += horizontal ? 1 : e.targetRows.length;
    return [source, target];
  });
  const stride = horizontal ? labelWidth + 2 : 1;
  const sizes = labels.map((ls, i) => horizontal ? Math.max(Math.max(...ls.map(width)) + 4, counts[i] * stride + 2) : ls.length + counts[i] + 2);
  const order = g.nodes.map((_, i) => i);
  if (g.direction === 'BT' || g.direction === 'RL') order.reverse();
  const starts = g.nodes.map(() => 0);
  let along = 0;
  for (const i of order) { starts[i] = along; along += sizes[i] + 2; }
  const firstLane = boxCross + (horizontal ? labelHeight + 3 : labelWidth + 5);
  const across = edges.length ? firstLane + (edges.length - 1) * 2 + 1 : boxCross;
  const cols = horizontal ? along - 2 : across, rows = horizontal ? across : along - 2;
  if (cols > columns) throw new Refused('wide');
  const canvas = new Canvas(cols, rows);
  const put = (across: number, along: number, ch: string, role: Role = 'edge'): void => {
    if (horizontal) canvas.put(along, across, transpose(ch), role); else canvas.put(across, along, ch, role);
  };
  const get = (across: number, along: number): string => horizontal ? transpose(canvas.cells[across][along].ch) : canvas.cells[along][across].ch;
  for (const [i, ls] of labels.entries()) {
    const start = starts[i], end = start + sizes[i] - 1;
    for (const [x, y, ch] of [[0, start, '┌'], [boxCross - 1, start, '┐'], [0, end, '└'], [boxCross - 1, end, '┘']] as [number, number, string][]) put(x, y, ch, 'node');
    for (let x = 1; x < boxCross - 1; x++) { put(x, start, '─', 'node'); put(x, end, '─', 'node'); }
    for (let y = start + 1; y < end; y++) { put(0, y, '│', 'node'); put(boxCross - 1, y, '│', 'node'); }
    ls.forEach((text, j) => canvas.text(horizontal ? start + 2 : 2, horizontal ? j + 1 : start + j + 1, text));
  }
  const endpoints = edges.map((e, i) => [e.from, e.to].map((n, j) => starts[n] + (horizontal ? 1 + ports[i][j] * stride : labels[n].length + 1 + ports[i][j])));
  // Lanes first: crossing another edge never depends on which relationship was declared first.
  edges.forEach((e, i) => {
    const [a, b] = endpoints[i], lane = firstLane + i * 2;
    for (let y = Math.min(a, b) + 1; y < Math.max(a, b); y++) put(lane, y, e.dashed ? '┆' : '│');
  });
  edges.forEach((e, i) => {
    const [a, b] = endpoints[i], lane = firstLane + i * 2;
    for (const y of [a, b]) for (let x = boxCross; x < lane; x++) put(x, y, /[│┆]/.test(get(x, y)) ? '╪' : e.dashed ? '┄' : '─');
    put(boxCross - 1, a, '├', 'node'); put(boxCross - 1, b, '├', 'node');
    put(boxCross, a, e.sourceTip); put(boxCross, b, e.targetTip);
    put(lane, a, a < b ? '┐' : '┘'); put(lane, b, a < b ? '┘' : '┐');
    for (const [port, ls] of [[a, e.labelRows], [b, e.targetRows]] as [number, string[]][]) {
      ls.forEach((text, j) => canvas.text(horizontal ? port + 1 : boxCross + 2, (horizontal ? boxCross + 1 : port) + j, text));
    }
  });
  return canvas;
}

type Event = { kind: 'message'; from: number; to: number; text: string; dashed: boolean; arrow: string }
  | { kind: 'open' | 'branch'; text: string } | { kind: 'close'; text: string }
  | { kind: 'note'; left: number; right: number; text: string };
interface Sequence { people: { id: string; label: string; declared: boolean }[]; events: Event[]; depth: number }
function sequence(body: string[]): Sequence {
  const people: Sequence['people'] = [], events: Event[] = [], blocks: { kind: string; branched: boolean }[] = [];
  let depth = 0;
  const participant = (id: string): number => {
    const at = people.findIndex((p) => p.id === id);
    if (at >= 0) return at;
    if (people.length === 8) throw new Refused('limit');
    people.push({ id, label: id, declared: false }); return people.length - 1;
  };
  for (const line of body) {
    const declaration = /^(participant|actor) (.*)$/.exec(line);
    if (declaration) {
      const s = { rest: declaration[2] }, at = participant(identifier(s));
      s.rest = s.rest.trimStart();
      if (people[at].declared || (s.rest && !s.rest.startsWith('as '))) throw new Refused();
      people[at].label = (s.rest ? label(s.rest.slice(3)) : people[at].id) + (declaration[1] === 'actor' ? ' (actor)' : '');
      people[at].declared = true; continue;
    }
    let event: Event;
    const open = /^(loop|alt|opt|critical|break) (.*)$/.exec(line);
    if (line === 'end') {
      if (!blocks.pop()) throw new Refused();
      event = { kind: 'close', text: '' };
    } else if (line.startsWith('else ')) {
      const b = blocks[blocks.length - 1];
      if (!b || b.kind !== 'alt' || b.branched) throw new Refused();
      b.branched = true; event = { kind: 'branch', text: `else ${label(line.slice(5))}` };
    } else if (open) {
      label(open[2]);
      if (blocks.length === 4) throw new Refused('limit');
      blocks.push({ kind: open[1], branched: false }); depth = Math.max(depth, blocks.length);
      event = { kind: 'open', text: line };
    } else if (/^[Nn]ote over /.test(line)) {
      const s = { rest: line.slice(10) }, a = participant(identifier(s));
      s.rest = s.rest.trimStart();
      let b = a;
      if (s.rest.startsWith(',')) { s.rest = s.rest.slice(1); b = participant(identifier(s)); }
      event = { kind: 'note', left: Math.min(a, b), right: Math.max(a, b), text: `Note: ${messageText(s)}` };
    } else {
      const s = { rest: line }, from = participant(identifier(s));
      s.rest = s.rest.trimStart();
      // The longest arrow first, so `-->>` is not read as `-->` and a `>`.
      const op = SEQUENCE_ARROWS.find((arrow) => s.rest.startsWith(arrow));
      if (!op) throw new Refused();
      s.rest = s.rest.slice(op.length);
      const to = participant(identifier(s)), dashed = op.startsWith('--');
      event = { kind: 'message', from, to, text: messageText(s), dashed,
        arrow: op.endsWith('>>') ? '▶' : op.endsWith('x') ? 'x' : dashed ? '┄' : '─' };
    }
    if (events.length === 64) throw new Refused('limit');
    events.push(event);
  }
  if (blocks.length || !people.length) throw new Refused();
  return { people, events, depth };
}

function sequenceCanvas(s: Sequence, columns: number, wrapWidth: number): Canvas {
  const names = s.people.map((p) => wrap(p.label, wrapWidth));
  const events = s.events.map((e) => ({ ...e, lines: wrap(e.text, wrapWidth) }));
  const boxWidth = Math.max(...names.flat().map(width)) + 4, header = Math.max(...names.map((n) => n.length)) + 2;
  const textWidth = Math.max(0, ...events.flatMap((e) => e.lines.map(width)));
  const stride = Math.max(boxWidth + 2, textWidth + 4), margin = s.depth ? s.depth * 2 + 2 : 0;
  const centers = names.map((_, i) => margin + Math.floor(boxWidth / 2) + stride * i), last = centers[centers.length - 1];
  let end = last + boxWidth - Math.floor(boxWidth / 2);
  for (const e of events) {
    const w = Math.max(...e.lines.map(width));
    if (e.kind === 'message') end = Math.max(end, centers[Math.min(e.from, e.to)] + w + 2, e.from === e.to ? centers[e.from] + 5 : 0);
    if (e.kind === 'note') end = Math.max(end, centers[e.left] + w + 4, centers[e.right] + 1);
  }
  const cols = Math.max(end + margin, s.depth ? textWidth + margin * 2 + 4 : 0);
  if (cols > columns) throw new Refused('wide');
  const heights = events.map((e) => e.kind === 'close' ? 2 : e.lines.length + (e.kind === 'message' ? (e.from === e.to ? 3 : 2) : 3));
  const canvas = new Canvas(cols, header + heights.reduce((a, b) => a + b, 0));
  const horizontal = (left: number, right: number, y: number, a: string, b: string): void => {
    for (let x = left; x <= right; x++) canvas.put(x, y, x === left ? a : x === right ? b : '─', 'node');
  };
  names.forEach((ls, i) => {
    const left = centers[i] - Math.floor(boxWidth / 2), right = left + boxWidth - 1;
    horizontal(left, right, 0, '┌', '┐'); horizontal(left, right, header - 1, '└', '┘');
    for (let y = 1; y < header - 1; y++) { canvas.put(left, y, '│', 'node'); canvas.put(right, y, '│', 'node'); }
    ls.forEach((text, j) => canvas.text(left + 2, j + 1, text));
  });
  let y = header, depth = 0;
  events.forEach((e, i) => {
    const top = y, count = heights[i];
    for (; y < top + count; y++) {
      centers.forEach((x) => canvas.put(x, y, '│'));
      for (let level = 0; level < depth; level++) { canvas.put(level * 2, y, '│', 'node'); canvas.put(cols - 1 - level * 2, y, '│', 'node'); }
    }
    if (e.kind === 'message') {
      const a = centers[e.from], b = centers[e.to], row = top + e.lines.length;
      const stroke = e.dashed ? '┄' : '─', arrow = a >= b && e.arrow === '▶' ? '◀' : e.arrow;
      e.lines.forEach((text, j) => canvas.text(Math.min(a, b) + 2, top + j, text));
      if (a === b) {
        for (let x = a; x < a + 4; x++) { canvas.put(x, row, stroke); canvas.put(x, row + 1, stroke); }
        canvas.put(a, row, '├'); canvas.put(a + 4, row, '┐'); canvas.put(a + 4, row + 1, '┘'); canvas.put(a, row + 1, arrow);
      } else {
        for (let x = Math.min(a, b); x <= Math.max(a, b); x++) canvas.put(x, row, centers.includes(x) ? '┼' : stroke);
        canvas.put(a, row, a < b ? '├' : '┤'); canvas.put(b, row, arrow);
      }
    } else if (e.kind === 'note') {
      const left = centers[e.left], right = Math.max(centers[e.right], left + Math.max(...e.lines.map(width)) + 3);
      horizontal(left, right, top, '┌', '┐'); horizontal(left, right, top + e.lines.length + 1, '└', '┘');
      e.lines.forEach((text, j) => {
        for (let x = left; x <= right; x++) canvas.put(x, top + 1 + j, x === left || x === right ? '│' : ' ', 'node');
        canvas.text(left + 2, top + 1 + j, text);
      });
    } else if (e.kind === 'close') {
      depth--;
      const left = depth * 2, right = cols - 1 - left;
      horizontal(left, right, top, '└', '┘'); canvas.put(left, top + 1, ' '); canvas.put(right, top + 1, ' ');
    } else {
      if (e.kind === 'open') depth++;
      const left = (depth - 1) * 2, right = cols - 1 - left;
      horizontal(left, right, top, e.kind === 'open' ? '┌' : '├', e.kind === 'open' ? '┐' : '┤');
      for (let j = 1; j < count; j++) { canvas.put(left, top + j, '│', 'node'); canvas.put(right, top + j, '│', 'node'); }
      e.lines.forEach((text, j) => {
        for (let x = left + 1; x < right; x++) canvas.put(x, top + 1 + j, ' ');
        canvas.text(left + 2, top + 1 + j, text);
      });
    }
  });
  return canvas;
}

/** Null means another family owns this source. Every recognized family either draws completely or gives a reason. */
export function mermaidFamily(source: string, columns: number): Result | null {
  const first = source.match(/^(?![ \t]*%%)[ \t]*([^\s;]+)/m)?.[1];
  if (!first || !/^(sequenceDiagram|stateDiagram(?:-v2)?|classDiagram|erDiagram)$/.test(first)) return null;
  try {
    if (Buffer.byteLength(source, 'utf8') > MAX_SOURCE) throw new Refused('limit');
    const [header, ...body] = statements(source);
    if (header !== first) throw new Refused();
    const seq = header === 'sequenceDiagram' ? sequence(body) : null;
    const graph = seq ? null : header.startsWith('state') ? state(body) : relations(body, header === 'erDiagram');
    let failure: MermaidFailure = 'wide';
    // Bound the retries, preferring less wrapping. A rejected attempt returns no rows to the caller.
    for (const wrapWidth of [40, 32, 24, 20, 16, 12, 10, 8, 6, 4, 2]) {
      try {
        const canvas = seq ? sequenceCanvas(seq, columns, wrapWidth) : graphCanvas(graph!, columns, wrapWidth);
        return { rows: canvas.finish(), topDown: false };
      } catch (e) {
        if (!(e instanceof Refused) || e.reason === 'unsupported') throw e;
        if (e.reason === 'limit') failure = 'limit';
      }
    }
    throw new Refused(failure);
  } catch (e) {
    if (e instanceof Refused) return { failure: e.reason };
    throw e;
  }
}
