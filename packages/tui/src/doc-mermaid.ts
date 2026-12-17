/**
 * Mermaid flowcharts in the docs pane, drawn as text: a port of the flowchart part of Codex's terminal renderer
 * (codex-rs/mermaid), its layout and its limits. Nodes stand in declaration order, top to bottom (TD, TB, BT) or left
 * to right (LR, RL); every edge has a lane of its own beside them, so no two routes share a segment, and a crossing
 * is drawn `╪`. Rectangles `[label]`, decisions `{label}` (a `◇` inside a box) and stadiums `([label])` (rounded
 * corners); solid and dashed edges with or without arrowheads; pipe and infix labels; `&` groups and chains. Labels
 * may be quoted and break lines at `<br>`, `<br/>` and `<br />`, edge labels included (Codex 0.173).
 *
 * Anything else (another diagram type, subgraphs, other shapes, styling, a diagram wider than the pane) returns null,
 * and the block stays a code block: never a partial diagram.
 */
import { displayWidth } from './textwidth';
import { hueParams } from './glyphs';

const MAX_SOURCE = 16 * 1024;
const MAX_NODES = 16;
const MAX_EDGES = 24;
const MAX_LABEL = 40;
const MAX_CELLS = 64 * 1024;

/** Why a flowchart is not drawn, as Codex words it: a feature outside the subset, a layout wider than the pane, or a size limit. */
export type MermaidFailure = 'unsupported' | 'wide' | 'limit';

class Unsupported extends Error {
  constructor(readonly reason: MermaidFailure = 'unsupported') { super(reason); }
}

type Direction = 'down' | 'up' | 'right' | 'left';
type Shape = 'rect' | 'decision' | 'stadium';
interface Node { id: string; label: string; shape: Shape; declared: boolean }
interface Edge { from: number; to: number; label: string; sourceTip: string; targetTip: string; dashed: boolean }
interface Graph { direction: Direction; nodes: Node[]; edges: Edge[] }

export type Role = 'node' | 'edge' | 'text';

const charWidth = (ch: string): number => displayWidth(ch);

/** Statements: lines and `;`-separated parts, outside quotes and label delimiters; `%%` comments dropped. */
function statements(source: string): string[] {
  const out: string[] = [];
  for (const line of source.split(/\r?\n/)) {
    let rest = line.trim();
    if (rest.startsWith('%%{')) throw new Unsupported();
    if (rest.startsWith('%%')) continue;
    // Entities (`#quot;`, `&amp;`) need decoding this renderer does not do.
    if (/[#&][A-Za-z0-9_]+;/.test(rest)) throw new Unsupported();
    while (rest) {
      const flowchart = /^(flowchart|graph)\b/.test(out[0] ?? '');
      let close: string | null = null;
      let quoted = false;
      let end = -1;
      for (let i = 0; i < rest.length; i++) {
        const ch = rest[i];
        if (ch === '"') quoted = !quoted;
        else if (ch === ';' && !quoted && close === null) { end = i; break; }
        else if (flowchart && !quoted) {
          if (close !== null && ch === close) close = null;
          else if (close === null) close = ch === '[' ? ']' : ch === '{' ? '}' : ch === '|' ? '|' : null;
        }
      }
      const statement = end < 0 ? rest : rest.slice(0, end);
      if (statement.trim()) out.push(statement.trim());
      rest = end < 0 ? '' : rest.slice(end + 1).trim();
    }
  }
  return out;
}

/** A label up to its closing delimiter; a quoted label protects the delimiter. Returns the raw label and the rest. */
function delimited(text: string, close: string): [string, string] {
  if (text.startsWith('"')) {
    const q = text.indexOf('"', 1);
    if (q < 0 || !text.startsWith(close, q + 1)) throw new Unsupported();
    return [text.slice(0, q + 1), text.slice(q + 1 + close.length)];
  }
  const k = text.indexOf(close);
  if (k < 0) throw new Unsupported();
  return [text.slice(0, k), text.slice(k + close.length)];
}

function flowchartLabel(label: string): string {
  if (label.startsWith('"`')) throw new Unsupported();
  let text = label;
  if (label.startsWith('"')) {
    if (!label.endsWith('"') || label.length < 2) throw new Unsupported();
    text = label.slice(1, -1);
  } else if (/[[\]{}|]/.test(label)) throw new Unsupported();
  if (text.includes('"')) throw new Unsupported();
  return text;
}

function checkContent(line: string): void {
  // Markup needs decoding and layout; a printable `<` comparison is text.
  if (/<[A-Za-z/!?]/.test(line)) throw new Unsupported();
  for (const ch of line) {
    if (/\p{Cc}/u.test(ch) || '┌┐└┘├┤╪◄'.includes(ch) || charWidth(ch) === 0) throw new Unsupported();
  }
  if (displayWidth(line) > MAX_LABEL) throw new Unsupported('limit');
}

function multilineLabel(label: string): string {
  const text = flowchartLabel(label).replace(/<br\s*\/?>/g, '\n');
  if (!text.trim()) throw new Unsupported();
  // A blank line reserves its row but paints nothing over an edge.
  return text.split('\n').map((l) => { checkContent(l); return l.trim() ? l : ''; }).join('\n');
}

function identifier(s: { rest: string }): string {
  s.rest = s.rest.trimStart();
  const id = /^[A-Za-z0-9_]*/.exec(s.rest)![0];
  if (!id || !/^[A-Za-z]/.test(id)) throw new Unsupported();
  if (id.length > MAX_LABEL) throw new Unsupported('limit');
  s.rest = s.rest.slice(id.length);
  return id;
}

function parse(header: string, body: string[]): Graph {
  const tokens = header.split(/\s+/);
  if (tokens[0] !== 'flowchart' && tokens[0] !== 'graph') throw new Unsupported();
  const dirs: Record<string, Direction> = { TD: 'down', TB: 'down', BT: 'up', LR: 'right', RL: 'left' };
  if (tokens.length > 2 || (tokens.length === 2 && !dirs[tokens[1]])) throw new Unsupported();
  const g: Graph = { direction: tokens.length === 2 ? dirs[tokens[1]] : 'down', nodes: [], edges: [] };
  const nodeIndex = (id: string): number => {
    const at = g.nodes.findIndex((n) => n.id === id);
    if (at >= 0) return at;
    if (g.nodes.length === MAX_NODES) throw new Unsupported('limit');
    g.nodes.push({ id, label: id, shape: 'rect', declared: false });
    return g.nodes.length - 1;
  };
  const node = (s: { rest: string }): number => {
    const id = identifier(s);
    if (['end', 'subgraph', 'direction', 'style', 'class', 'classDef', 'linkStyle', 'click'].includes(id)) throw new Unsupported();
    if (['[(', '[[', '[/', '[\\', '{{'].some((o) => s.rest.startsWith(o))) throw new Unsupported();
    const decl: [string, string, Shape] | null = s.rest.startsWith('([') ? ['([', '])', 'stadium'] : s.rest.startsWith('[') ? ['[', ']', 'rect'] : s.rest.startsWith('{') ? ['{', '}', 'decision'] : null;
    const at = nodeIndex(id);
    if (decl) {
      const [raw, rest] = delimited(s.rest.slice(decl[0].length), decl[1]);
      const label = multilineLabel(raw);
      s.rest = rest;
      const n = g.nodes[at];
      if (n.declared && (n.label !== label || n.shape !== decl[2])) throw new Unsupported();
      n.label = label; n.shape = decl[2]; n.declared = true;
    }
    return at;
  };
  const nodes = (s: { rest: string }): number[] => {
    const list = [node(s)];
    while (s.rest.trimStart().startsWith('&')) {
      if (list.length === MAX_EDGES) throw new Unsupported('limit');
      s.rest = s.rest.trimStart().slice(1);
      list.push(node(s));
    }
    return list;
  };
  const OPS: [string, string, string, boolean][] = [['<-.->', '◄', '◄', true], ['<-->', '◄', '◄', false], ['-.->', '─', '◄', true], ['-.-', '─', '─', true], ['-->', '─', '◄', false], ['---', '─', '─', false]];
  for (const statement of body) {
    if (/^subgraph[ \t]/.test(statement) || statement === 'end') throw new Unsupported();
    const s = { rest: statement };
    let from = nodes(s);
    while (s.rest.trimStart()) {
      s.rest = s.rest.trimStart();
      let label = '';
      let tips: [string, string, boolean];
      const op = OPS.find(([t]) => s.rest.startsWith(t));
      if (op) {
        const after = s.rest.slice(op[0].length);
        // Circle and cross tips are not drawn; without a space they are not node ids either.
        if (op[2] === '─' && /^[ox]/.test(after)) throw new Unsupported();
        s.rest = after.trimStart();
        if (s.rest.startsWith('|')) {
          const [raw, rest] = delimited(s.rest.slice(1), '|');
          label = multilineLabel(raw);
          s.rest = rest;
        }
        tips = [op[1], op[2], op[3]];
      } else {
        const stem = s.rest.startsWith('--') ? '--' : s.rest.startsWith('-.') ? '.-' : null;
        if (!stem) throw new Unsupported();
        const after = s.rest.slice(2);
        const k = after.indexOf(stem);
        if (k < 0) throw new Unsupported();
        const text = after.slice(0, k);
        if (!/^\s/.test(text) || !/\s$/.test(text)) throw new Unsupported();
        const rest = after.slice(k + stem.length);
        if (!rest.startsWith('>')) throw new Unsupported();
        s.rest = rest.slice(1);
        label = multilineLabel(text.trim());
        tips = ['─', '◄', stem === '.-'];
      }
      const to = nodes(s);
      if (from.length * to.length > MAX_EDGES - g.edges.length) throw new Unsupported('limit');
      for (const f of from) for (const t of to) g.edges.push({ from: f, to: t, label, sourceTip: tips[0], targetTip: tips[1], dashed: tips[2] });
      from = to;
    }
  }
  if (!g.nodes.length) throw new Unsupported();
  return g;
}

const TRANSPOSE: Record<string, string> = { '─': '│', '│': '─', '┄': '┆', '┆': '┄', '┐': '└', '└': '┐', '╮': '╰', '╰': '╮', '├': '┬', '┬': '├', '◄': '▲', '▲': '◄' };

interface Cell { ch: string; role: Role }

function draw(g: Graph, maxWidth: number): Cell[][] {
  const horizontal = g.direction === 'right' || g.direction === 'left';
  const labels = g.nodes.map((n) => { const lines = n.label.split('\n'); if (n.shape === 'decision') lines[0] = '◇ ' + lines[0]; return lines; });
  const edgeLines = g.edges.map((e) => e.label.split('\n'));
  const labelWidth = Math.max(0, ...edgeLines.flat().map((l) => displayWidth(l)));
  const labelHeight = Math.max(1, ...edgeLines.map((l) => l.length));
  const boxCross = horizontal ? Math.max(0, ...labels.map((l) => l.length)) + 2 : Math.max(0, ...labels.flat().map((l) => displayWidth(l))) + 4;
  // A vertical port takes a row per label line; a horizontal one takes the label's width.
  const counts = g.nodes.map(() => 0);
  const ports = g.edges.map((e, i) => {
    const source = counts[e.from];
    counts[e.from] += horizontal ? 1 : edgeLines[i].length;
    const target = counts[e.to];
    counts[e.to] += 1;
    return [source, target];
  });
  const stride = horizontal ? labelWidth + 2 : 1;
  const sizes = labels.map((lines, i) => (horizontal ? Math.max(Math.max(0, ...lines.map((l) => displayWidth(l))) + 4, counts[i] * stride + 2) : lines.length + counts[i] + 2));
  const order = g.nodes.map((_, i) => i);
  if (g.direction === 'up' || g.direction === 'left') order.reverse();
  const starts = g.nodes.map(() => 0);
  let along = 0;
  for (const n of order) { starts[n] = along; along += sizes[n] + 2; }
  const firstLane = boxCross + (horizontal ? labelHeight + 3 : labelWidth + 5);
  const lanes = g.edges.map((_, i) => firstLane + i * 2);
  const across = lanes.length ? lanes[lanes.length - 1] + 1 : boxCross;
  const [width, height] = horizontal ? [along - 2, across] : [across, along - 2];
  if (width * height > MAX_CELLS) throw new Unsupported('limit');
  if (width > maxWidth) throw new Unsupported('wide');
  const cells: Cell[][] = Array.from({ length: height }, () => Array.from({ length: width }, () => ({ ch: ' ', role: 'edge' as Role })));
  const set = (a: number, l: number, ch: string, role: Role): void => {
    if (horizontal) cells[a][l] = { ch: TRANSPOSE[ch] ?? ch, role };
    else cells[l][a] = { ch, role };
  };
  const get = (a: number, l: number): string => (horizontal ? TRANSPOSE[cells[a][l].ch] ?? cells[a][l].ch : cells[l][a].ch);
  const put = (row: number, col: number, text: string): void => {
    for (const ch of text) {
      const w = charWidth(ch);
      cells[row][col] = { ch, role: 'text' };
      for (let k = 1; k < w; k++) cells[row][col + k] = { ch: '', role: 'text' };
      col += w;
    }
  };
  labels.forEach((lines, i) => {
    const start = starts[i], end = start + sizes[i] - 1;
    const [tl, tr, bl, br] = g.nodes[i].shape === 'stadium' ? ['╭', '╮', '╰', '╯'] : ['┌', '┐', '└', '┘'];
    set(0, start, tl, 'node'); set(boxCross - 1, start, tr, 'node'); set(0, end, bl, 'node'); set(boxCross - 1, end, br, 'node');
    for (let x = 1; x < boxCross - 1; x++) { set(x, start, '─', 'node'); set(x, end, '─', 'node'); }
    for (let y = start + 1; y < end; y++) { set(0, y, '│', 'node'); set(boxCross - 1, y, '│', 'node'); }
    lines.forEach((line, j) => (horizontal ? put(j + 1, start + 2, line) : put(start + j + 1, 2, line)));
  });
  const ends = g.edges.map((e, i) => {
    const offset = (n: number, port: number): number => starts[n] + (horizontal ? 1 + port * stride : labels[n].length + 1 + port);
    return [offset(e.from, ports[i][0]), offset(e.to, ports[i][1])];
  });
  // Lanes first, so every crossing is marked whatever the order of the edges.
  g.edges.forEach((e, i) => {
    const [s, t] = ends[i];
    for (let y = Math.min(s, t) + 1; y < Math.max(s, t); y++) set(lanes[i], y, e.dashed ? '┆' : '│', 'edge');
  });
  g.edges.forEach((e, i) => {
    const [s, t] = ends[i];
    const lane = lanes[i];
    for (const y of [s, t]) for (let x = boxCross; x < lane; x++) set(x, y, get(x, y) === '│' || get(x, y) === '┆' ? '╪' : e.dashed ? '┄' : '─', 'edge');
    set(boxCross - 1, s, '├', 'node'); set(boxCross - 1, t, '├', 'node');
    set(boxCross, s, e.sourceTip, 'edge'); set(boxCross, t, e.targetTip, 'edge');
    set(lane, s, s < t ? '┐' : '┘', 'edge'); set(lane, t, s < t ? '┘' : '┐', 'edge');
    edgeLines[i].forEach((line, k) => (horizontal ? put(boxCross + 1 + k, s + 1, line) : put(s + k, boxCross + 2, line)));
  });
  return cells;
}

/** A diagram's rows as text with their parts' roles, or why it is not a flowchart this draws within `maxWidth`. */
export function mermaidLayout(source: string, maxWidth: number): { rows: { text: string; role: Role }[][] } | { failure: MermaidFailure } {
  if (source.length > MAX_SOURCE) return { failure: 'limit' };
  try {
    const list = statements(source);
    if (!list.length) return { failure: 'unsupported' };
    const cells = draw(parse(list[0], list.slice(1)), maxWidth);
    return { rows: cells.map((row) => {
      const spans: { text: string; role: Role }[] = [];
      for (const c of row) {
        if (!c.ch) continue;
        const last = spans[spans.length - 1];
        if (last && last.role === c.role) last.text += c.ch;
        else spans.push({ text: c.ch, role: c.role });
      }
      while (spans.length) {
        const last = spans[spans.length - 1];
        last.text = last.text.replace(/\s+$/, '');
        if (last.text) break;
        spans.pop();
      }
      return spans;
    }) };
  } catch (e) {
    if (e instanceof Unsupported) return { failure: e.reason };
    throw e;
  }
}

/** A diagram's rows as text with their parts' roles, or null when it is not a flowchart this draws within `maxWidth`. */
export function renderMermaid(source: string, maxWidth: number): { text: string; role: Role }[][] | null {
  const r = mermaidLayout(source, maxWidth);
  return 'rows' in r ? r.rows : null;
}

/** The diagram's rows, plain or tinted: edges in code's hue (OAK's amber), boxes and text as written. */
export function mermaidRows(source: string, maxWidth: number, depth: string): string[] | null {
  const rows = renderMermaid(source, maxWidth);
  if (!rows) return null;
  return rows.map((spans) => spans.map((s) => (depth !== 'none' && s.role === 'edge' && s.text.trim() ? `\x1b[${hueParams('pending', depth)}m${s.text}\x1b[39m` : s.text)).join(''));
}
