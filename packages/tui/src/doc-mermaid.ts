/**
 * Mermaid flowcharts in the docs pane, drawn as text. The parser follows the flowchart part of Codex's terminal renderer
 * (codex-rs/mermaid) and widens its subset; the layout is layered:
 *
 * - Ranks: the longest path from a source, after a depth-first search turns round each edge that closes a cycle (it is
 *   still drawn with its arrow where the source puts it). A source moves down to just above its nearest successor.
 * - An edge label takes a rank of its own just below the edge's upper end, and an edge that spans several ranks passes
 *   each one as a channel beside that rank's nodes, so neither ever sits on a box or on another edge.
 * - Order within ranks: barycenter sweeps, keeping the order with the fewest crossings. A subgraph's members stay
 *   together, in one band of columns (TD) or rows (LR) through all its ranks.
 * - Positions: each rank as near its neighbours' centres as the order allows (pool adjacent violators).
 * - Edges run in the gaps between ranks: the edges that leave one port form a tree on one track, and the tracks are
 *   ordered to cross as little as possible. A port never lines up with another tree's port, so two trees meet only
 *   where one crosses the other (`╪`).
 *
 * LR and RL are TD and BT with the axes swapped; BT and RL are TD and LR mirrored. Labels wrap at word boundaries inside
 * their box (a word wider than the box breaks between characters), at the widest of a few widths that lets the diagram
 * fit the pane. An LR or RL diagram that does not fit with boxes at least 16 columns wide is drawn top-down instead and
 * says so; one that does not fit top-down either is refused.
 *
 * Shapes, each a box: rectangles `[ ]` ┌┐└┘; decisions `{ }` the same with `◇` before the label; stadiums `([ ])` and
 * rounded rectangles `( )` ╭╮╰╯ (they differ only in the radius of the corners, so they draw alike); circles `(( ))`
 * ╭╮╰╯ with `○` before the label; hexagons `{{ }}` ╱╲ above and ╲╱ below; databases `[( )]` ╭╮╰╯ with a line under the
 * top, a cylinder; parallelograms `[/ /]` with ╱ corners and `[\ \]` with ╲ corners; asymmetric shapes `> ]` with ╲ and
 * ╱ on the left. A subgraph is a double-lined frame ╔═╗ with its title on the top border; an edge crosses a frame as
 * `╪` or `╫`. Edges: solid and dashed, with or without arrowheads at either end (`-->`, `---`, `<-->`, `-.->`, `-.-`,
 * `<-.->`, longer stems spanning more ranks), pipe and infix labels, `&` groups and chains. `classDef`, `class`, `style`,
 * `linkStyle` and `click` lines, `:::class` suffixes and `direction` inside a subgraph are ignored (the subgraph is laid
 * out in the diagram's direction). Labels may be quoted and break lines at `<br>`, `<br/>` and `<br />`.
 *
 * Sequence, state, class and ER diagrams follow OpenAI Codex 0.179.0 (Apache-2.0) in doc-mermaid-families.ts.
 * Anything else (other diagram types, nested subgraphs, an edge to a subgraph, other shapes and arrows, a diagram over
 * the size limits) returns a failure, and the block stays a code block: never a partial diagram.
 */
import { displayWidth } from './textwidth';
import { hueParams } from './glyphs';
import { mermaidFamily } from './doc-mermaid-families';

const MAX_SOURCE = 16 * 1024;
const MAX_NODES = 64;
const MAX_EDGES = 128;
/** Nodes, edge labels and the places where a long edge passes a rank. */
const MAX_ITEMS = 1024;
const MAX_CELLS = 64 * 1024;
/** LR keeps boxes at least this wide (or as wide as the longest label); narrower, the diagram is drawn top-down. */
const MIN_WRAP_LR = 16;

/** Why a diagram is not drawn, as Codex words it: a feature outside the subset, a layout wider than the pane, or a size limit. */
export type MermaidFailure = 'unsupported' | 'wide' | 'limit';

class Unsupported extends Error {
  constructor(readonly reason: MermaidFailure = 'unsupported') { super(reason); }
}

type Direction = 'down' | 'up' | 'right' | 'left';
type Shape = 'rect' | 'decision' | 'stadium' | 'round' | 'circle' | 'hexagon' | 'database' | 'lean-right' | 'lean-left' | 'asymmetric';
interface Node { id: string; label: string; shape: Shape; declared: boolean; group: number }
interface Edge { from: number; to: number; label: string; tipFrom: boolean; tipTo: boolean; dashed: boolean; length: number }
interface Group { id: string; title: string; size: number }
interface Graph { direction: Direction; nodes: Node[]; edges: Edge[]; groups: Group[] }

export type Role = 'node' | 'edge' | 'text';

/** Display width of one character, at once for printable ASCII and box drawing (one column each, as displayWidth says). */
const charWidth = (ch: string): number => (ch.length === 1 && ((ch >= ' ' && ch <= '~') || (ch >= '\u2500' && ch <= '\u25ff')) ? 1 : displayWidth(ch));
/** Display width, at once for printable ASCII (most labels). */
const textWidth = (s: string): number => (/^[ -~]*$/.test(s) ? s.length : displayWidth(s));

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
          else if (close === null) close = ch === '[' ? ']' : ch === '{' ? '}' : ch === '(' ? ')' : ch === '|' ? '|' : null;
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
}

function multilineLabel(label: string): string {
  const text = flowchartLabel(label).replace(/<br\s*\/?>/g, '\n');
  if (!text.trim()) throw new Unsupported();
  // A blank line keeps its row.
  return text.split('\n').map((l) => { checkContent(l); return l.trim() ? l : ''; }).join('\n');
}

function identifier(s: { rest: string }): string {
  s.rest = s.rest.trimStart();
  const id = /^[A-Za-z0-9_]*/.exec(s.rest)![0];
  if (!id || !/^[A-Za-z]/.test(id)) throw new Unsupported();
  s.rest = s.rest.slice(id.length);
  return id;
}

/** A subgraph's id and title: `id`, `id [title]`, `"title"` or a title of several words. One line, no markup. */
function subgraphTitle(text: string): { id: string; title: string } {
  const m = /^([A-Za-z][A-Za-z0-9_]*)\s*\[(.*)\]$/.exec(text);
  const [id, raw] = m ? [m[1], m[2]] : [/^[A-Za-z][A-Za-z0-9_]*$/.test(text) ? text : '', text];
  const title = flowchartLabel(raw.trim());
  if (!title.trim() || /<br\s*\/?>/.test(title)) throw new Unsupported();
  checkContent(title);
  return { id, title: title.trim() };
}

/** Node shapes by their opening delimiter, longest first; null is a shape this renderer does not draw. */
const SHAPES: [string, string, Shape | null][] = [
  ['(((', ')))', null], ['((', '))', 'circle'], ['([', '])', 'stadium'], ['(', ')', 'round'],
  ['[[', ']]', null], ['[(', ')]', 'database'], ['[/', '/]', 'lean-right'], ['[\\', '\\]', 'lean-left'], ['[', ']', 'rect'],
  ['{{', '}}', 'hexagon'], ['{', '}', 'decision'], ['>', ']', 'asymmetric'],
];
/** Styling and interaction: lines that change no part of the layout. */
const IGNORED = /^(classDef|class|style|linkStyle|click)\s/;
const KEYWORDS = ['end', 'subgraph', 'direction', 'style', 'class', 'classDef', 'linkStyle', 'click'];
/** An arrow: `-->`, `---`, `<-->`, `-.->`, `-.-`, `<-.->`; a longer stem (`--->`, `-..->`) spans more ranks. */
const ARROW = /^(<?)(?:(-{2,})|-(\.+)-)(>?)/;

function parse(header: string, body: string[]): Graph {
  const tokens = header.split(/\s+/);
  if (tokens[0] !== 'flowchart' && tokens[0] !== 'graph') throw new Unsupported();
  const dirs: Record<string, Direction> = { TD: 'down', TB: 'down', BT: 'up', LR: 'right', RL: 'left' };
  if (tokens.length > 2 || (tokens.length === 2 && !dirs[tokens[1]])) throw new Unsupported();
  const g: Graph = { direction: tokens.length === 2 ? dirs[tokens[1]] : 'down', nodes: [], edges: [], groups: [] };
  let group = -1;
  const nodeIndex = (id: string): number => {
    const at = g.nodes.findIndex((n) => n.id === id);
    if (at >= 0) return at;
    if (g.nodes.length === MAX_NODES) throw new Unsupported('limit');
    g.nodes.push({ id, label: id, shape: 'rect', declared: false, group: -1 });
    return g.nodes.length - 1;
  };
  const node = (s: { rest: string }): number => {
    const id = identifier(s);
    if (KEYWORDS.includes(id)) throw new Unsupported();
    const shape = SHAPES.find(([open]) => s.rest.startsWith(open));
    const at = nodeIndex(id);
    const n = g.nodes[at];
    if (shape) {
      if (!shape[2]) throw new Unsupported();
      const [raw, rest] = delimited(s.rest.slice(shape[0].length), shape[1]);
      const label = multilineLabel(raw);
      s.rest = rest;
      if (n.declared && (n.label !== label || n.shape !== shape[2])) throw new Unsupported();
      n.label = label; n.shape = shape[2]; n.declared = true;
    }
    const style = /^:::[A-Za-z0-9_-]+/.exec(s.rest);
    if (style) s.rest = s.rest.slice(style[0].length);
    // A node belongs to the first subgraph that names it.
    if (group >= 0 && n.group < 0) { n.group = group; g.groups[group].size++; }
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
  for (const statement of body) {
    if (IGNORED.test(statement)) continue;
    const sub = /^subgraph(?:[ \t]+(.*))?$/.exec(statement);
    if (sub) {
      // Nested subgraphs are not drawn.
      if (group >= 0 || !sub[1]?.trim()) throw new Unsupported();
      g.groups.push({ ...subgraphTitle(sub[1].trim()), size: 0 });
      group = g.groups.length - 1;
      continue;
    }
    if (statement === 'end') {
      if (group < 0 || !g.groups[group].size) throw new Unsupported();
      group = -1;
      continue;
    }
    if (/^direction\s/.test(statement)) {
      if (group < 0) throw new Unsupported();
      continue;
    }
    const s = { rest: statement };
    let from = nodes(s);
    while (s.rest.trimStart()) {
      s.rest = s.rest.trimStart();
      let label = '';
      let tips: [boolean, boolean, boolean, number];
      const m = ARROW.exec(s.rest);
      if (m && !(m[2] === '--' && !m[1] && !m[4])) {
        const [tipFrom, tipTo, dashed] = [m[1] === '<', m[4] === '>', m[3] !== undefined];
        if (tipFrom && !tipTo) throw new Unsupported();
        const after = s.rest.slice(m[0].length);
        // Circle and cross tips are not drawn; without a space they are not node ids either.
        if (!tipTo && /^[ox]/.test(after)) throw new Unsupported();
        s.rest = after.trimStart();
        if (s.rest.startsWith('|')) {
          const [raw, rest] = delimited(s.rest.slice(1), '|');
          label = multilineLabel(raw);
          s.rest = rest;
        }
        tips = [tipFrom, tipTo, dashed, dashed ? m[3].length : m[2].length - (tipTo ? 1 : 2)];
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
        tips = [false, true, stem === '.-', 1];
      }
      const to = nodes(s);
      if (from.length * to.length > MAX_EDGES - g.edges.length) throw new Unsupported('limit');
      for (const f of from) for (const t of to) g.edges.push({ from: f, to: t, label, tipFrom: tips[0], tipTo: tips[1], dashed: tips[2], length: tips[3] });
      from = to;
    }
  }
  if (group >= 0 || !g.nodes.length) throw new Unsupported();
  // An edge to a subgraph is not drawn.
  if (g.groups.some((G) => G.id && g.nodes.some((n) => n.id === G.id))) throw new Unsupported();
  return g;
}

// --- layout -------------------------------------------------------------------------------------------------------------

/**
 * A node, an edge label or a place where a long edge passes a rank ('dummy'), in its rank ('layer'). A 'pad' keeps a
 * subgraph's band in a rank where it has nothing. Coordinates are abstract: `rank` along the edges' direction (rows in
 * TD, columns in LR) and `cross` across it.
 */
interface Item {
  kind: 'node' | 'dummy' | 'label' | 'pad';
  node: number; edge: number; layer: number; group: number;
  ups: Seg[]; downs: Seg[]; trees: number;
  pos: number; key: number;
  // Per attempt: the wrapped label, the box (screen width and height), the extent, the position, the line of a dummy.
  lines: string[]; loopLines: string[]; boxW: number; boxH: number; cross: number; rank: number; slack: number; x: number; line: number;
}
/** An edge's part in one gap: from `up` (ranks above) to `down`, with the arrowheads that touch each end. */
interface Seg { edge: number; up: Item; down: Item; upTip: boolean; downTip: boolean; dashed: boolean; key: string; u: number; l: number; net: Net | null }
/** The edges that leave one port: a tree on one track of the gap. */
interface Net { up: Item; segs: Seg[]; u: number; lo: number; hi: number; track: number; wire: number; dashed: boolean; upTip: boolean }
interface Plan { g: Graph; layers: Item[][]; loops: number[]; span: [number, number][] }

/** Edges that leave a port together: the same line and the same arrowheads at both ends of the whole edge. */
const netKey = (s: Seg): string => s.key;
const widest = (lines: string[]): number => Math.max(0, ...lines.map(textWidth));
const mean = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;

function plan(g: Graph): Plan {
  const n = g.nodes.length;
  const loops = g.nodes.map(() => -1);
  const out: number[][] = g.nodes.map(() => []);
  g.edges.forEach((e, i) => {
    if (e.from !== e.to) out[e.from].push(i);
    else if (loops[e.from] >= 0) throw new Unsupported();
    else loops[e.from] = i;
  });
  // Cycles: a depth-first search in declaration order turns round each edge to a node still on its stack.
  const reversed = g.edges.map(() => false);
  const state = new Uint8Array(n);
  const visit = (v: number): void => {
    state[v] = 1;
    for (const i of out[v]) {
      const w = g.edges[i].to;
      if (state[w] === 1) reversed[i] = true;
      else if (!state[w]) visit(w);
    }
    state[v] = 2;
  };
  for (let v = 0; v < n; v++) if (!state[v]) visit(v);
  const upper = (i: number): number => (reversed[i] ? g.edges[i].to : g.edges[i].from);
  const lower = (i: number): number => (reversed[i] ? g.edges[i].from : g.edges[i].to);
  // Ranks: the longest path from a source, each edge at least as long as its stem asks.
  const below: number[][] = g.nodes.map(() => []);
  const indegree = g.nodes.map(() => 0);
  g.edges.forEach((e, i) => { if (e.from !== e.to) { below[upper(i)].push(i); indegree[lower(i)]++; } });
  const rank = g.nodes.map(() => 0);
  const queue = g.nodes.map((_, v) => v).filter((v) => !indegree[v]);
  const sources = new Set(queue);
  for (let k = 0; k < queue.length; k++) {
    for (const i of below[queue[k]]) {
      const w = lower(i);
      rank[w] = Math.max(rank[w], rank[queue[k]] + g.edges[i].length);
      if (!--indegree[w]) queue.push(w);
    }
  }
  // A source sits just above its nearest successor.
  for (const v of sources) if (below[v].length) rank[v] = Math.min(...below[v].map((i) => rank[lower(i)] - g.edges[i].length));
  // Edge labels: a rank of their own below the upper end.
  const maxRank = Math.max(...rank);
  const labelled = new Array<boolean>(maxRank + 1).fill(false);
  g.edges.forEach((e, i) => { if (e.from !== e.to && e.label) labelled[rank[upper(i)]] = true; });
  const layerOf: number[] = [];
  let count = 0;
  for (let r = 0; r <= maxRank; r++) { layerOf.push(count); count += labelled[r] ? 2 : 1; }
  const layers: Item[][] = Array.from({ length: layerOf[maxRank] + 1 }, () => []);
  let items = 0;
  const item = (kind: Item['kind'], layer: number, node: number, edge: number, group: number): Item => {
    if (++items > MAX_ITEMS) throw new Unsupported('limit');
    const it: Item = { kind, node, edge, layer, group, ups: [], downs: [], trees: 0, pos: layers[layer].length, key: 0, lines: [], loopLines: [], boxW: 0, boxH: 0, cross: 0, rank: 0, slack: 0, x: 0, line: 0 };
    layers[layer].push(it);
    return it;
  };
  const nodeItems = g.nodes.map((nd, v) => item('node', layerOf[rank[v]], v, -1, nd.group));
  g.edges.forEach((e, i) => {
    if (e.from === e.to) return;
    const [a, b] = [upper(i), lower(i)];
    const group = g.nodes[a].group >= 0 && g.nodes[a].group === g.nodes[b].group ? g.nodes[a].group : -1;
    const [top, bottom] = [layerOf[rank[a]], layerOf[rank[b]]];
    let prev = nodeItems[a];
    for (let L = top + 1; L <= bottom; L++) {
      const next = L === bottom ? nodeItems[b] : item(L === top + 1 && e.label ? 'label' : 'dummy', L, -1, i, group);
      const seg: Seg = { edge: i, up: prev, down: next, upTip: prev === nodeItems[a] && (reversed[i] ? e.tipTo : e.tipFrom),
        downTip: next === nodeItems[b] && (reversed[i] ? e.tipFrom : e.tipTo), dashed: e.dashed,
        key: `${e.dashed}${e.tipFrom}${e.tipTo}${reversed[i]}`, u: 0, l: 0, net: null };
      prev.downs.push(seg); next.ups.push(seg);
      prev = next;
    }
  });
  const span = g.groups.map((_, S): [number, number] => {
    const at = nodeItems.filter((it) => it.group === S).map((it) => it.layer);
    return [Math.min(...at), Math.max(...at)];
  });
  for (const layer of layers) for (const it of layer) it.trees = new Set(it.downs.map(netKey)).size;
  span.forEach(([first, last], S) => { for (let L = first; L <= last; L++) if (!layers[L].some((it) => it.group === S)) item('pad', L, -1, -1, S); });
  order(layers);
  return { g, layers, loops, span };
}

/** A layer in the order of its items' keys, each subgraph's items together and the subgraphs in declaration order. */
function arrange(layer: Item[]): Item[] {
  interface Unit { key: number; group: number; items: Item[] }
  const units: Unit[] = [];
  const blocks = new Map<number, Unit>();
  for (const it of layer) {
    if (it.group < 0) { units.push({ key: it.key, group: -1, items: [it] }); continue; }
    let u = blocks.get(it.group);
    if (!u) { u = { key: 0, group: it.group, items: [] }; blocks.set(it.group, u); units.push(u); }
    u.items.push(it);
  }
  for (const u of blocks.values()) { u.key = mean(u.items.map((it) => it.key)); u.items.sort((a, b) => a.key - b.key); }
  units.sort((a, b) => a.key - b.key);
  const slots = units.flatMap((u, i) => (u.group >= 0 ? [i] : []));
  const sorted = slots.map((i) => units[i]).sort((a, b) => a.group - b.group);
  slots.forEach((s, k) => { units[s] = sorted[k]; });
  return units.flatMap((u) => u.items);
}

/** Order within ranks: barycenter sweeps down and up, keeping the order with the fewest crossings. */
function order(layers: Item[][]): void {
  const index = (L: number): void => layers[L].forEach((it, i) => { it.pos = i; });
  const sweep = (L: number, above: boolean): void => {
    for (const it of layers[L]) {
      const ns = above ? it.ups.map((s) => s.up) : it.downs.map((s) => s.down);
      it.key = ns.length ? mean(ns.map((x) => x.pos)) : it.pos;
    }
    layers[L] = arrange(layers[L]);
    index(L);
  };
  const crossings = (): number => {
    let total = 0;
    for (let L = 0; L + 1 < layers.length; L++) {
      const pairs = layers[L].flatMap((it) => it.downs.map((s) => [it.pos, s.down.pos]));
      for (let i = 0; i < pairs.length; i++) for (let j = i + 1; j < pairs.length; j++) if ((pairs[i][0] - pairs[j][0]) * (pairs[i][1] - pairs[j][1]) < 0) total++;
    }
    return total;
  };
  sweep(0, true);
  for (let L = 1; L < layers.length; L++) sweep(L, true);
  let best = crossings();
  let kept = layers.map((l) => [...l]);
  for (let round = 0; round < 4 && best > 0; round++) {
    for (let L = 1; L < layers.length; L++) sweep(L, true);
    for (let L = layers.length - 2; L >= 0; L--) sweep(L, false);
    const now = crossings();
    if (now < best) { best = now; kept = layers.map((l) => [...l]); }
  }
  kept.forEach((l, L) => { layers[L] = l; index(L); });
}

/** Left edges for items of `widths` in order, `gap` apart, as near `want` as the order allows (pool adjacent violators). */
function pack(want: number[], widths: number[], gap: number): number[] {
  const offsets: number[] = [];
  let o = 0;
  for (const w of widths) { offsets.push(o); o += w + gap; }
  // x[i] - offsets[i] never decreases: fit it to want[i] - offsets[i].
  const pools: { sum: number; n: number }[] = [];
  for (let i = 0; i < want.length; i++) {
    pools.push({ sum: want[i] - offsets[i], n: 1 });
    while (pools.length > 1 && pools[pools.length - 2].sum / pools[pools.length - 2].n > pools[pools.length - 1].sum / pools[pools.length - 1].n) {
      const last = pools.pop()!;
      pools[pools.length - 1].sum += last.sum;
      pools[pools.length - 1].n += last.n;
    }
  }
  const out: number[] = [];
  for (const p of pools) for (let k = 0; k < p.n; k++) out.push(Math.round(p.sum / p.n) + offsets[out.length]);
  return out;
}

/** Ports in [lo, hi], two apart and in order, each as near its `want` as `ok` allows; null when they do not fit. */
function choose(want: number[], lo: number, hi: number, ok: (j: number, c: number) => boolean): number[] | null {
  const k = want.length;
  const n = hi - lo + 1;
  if (n <= 0) return null;
  const cost = new Float64Array(k * n).fill(Infinity);
  const from = new Int32Array(k * n).fill(-1);
  for (let j = 0; j < k; j++) {
    let best = j ? Infinity : 0;
    let arg = -1;
    for (let c = 0; c < n; c++) {
      if (j && c >= 2 && cost[(j - 1) * n + c - 2] < best) { best = cost[(j - 1) * n + c - 2]; arg = c - 2; }
      if (best === Infinity || !ok(j, lo + c)) continue;
      cost[j * n + c] = best + Math.abs(lo + c - want[j]);
      from[j * n + c] = arg;
    }
  }
  let c = -1;
  for (let x = 0; x < n; x++) if (cost[(k - 1) * n + x] < (c < 0 ? Infinity : cost[(k - 1) * n + c])) c = x;
  if (c < 0) return null;
  const out = new Array<number>(k);
  for (let j = k - 1; j >= 0; j--) { out[j] = lo + c; c = from[j * n + c]; }
  return out;
}

/** Text wrapped at word boundaries to `width`; a word wider than that breaks between characters. Never cut short. */
function wrapText(text: string, width: number): string[] {
  const out: string[] = [];
  for (const para of text.split('\n')) {
    if (!para.trim()) { out.push(''); continue; }
    let line = '';
    let used = 0;
    for (let word of para.split(/\s+/).filter(Boolean)) {
      let w = textWidth(word);
      while (w > width) {
        if (line) { out.push(line); line = ''; used = 0; }
        let head = '';
        let hw = 0;
        for (const ch of word) { const cw = charWidth(ch); if (hw + cw > width) break; head += ch; hw += cw; }
        out.push(head);
        word = word.slice(head.length);
        w -= hw;
      }
      if (!line) { line = word; used = w; } else if (used + 1 + w <= width) { line += ' ' + word; used += 1 + w; } else { out.push(line); line = word; used = w; }
    }
    if (line) out.push(line);
  }
  return out;
}

// --- drawing ------------------------------------------------------------------------------------------------------------

/** Abstract directions: toward the rank above or below, and across. */
const RM = 0, RP = 1, CM = 2, CP = 3;
/** Screen directions, as bits. */
const U = 1, D = 2, L = 4, R = 8;
const LINES: Record<number, string> = {
  [U]: '│', [D]: '│', [U | D]: '│', [L]: '─', [R]: '─', [L | R]: '─', [D | R]: '┌', [D | L]: '┐', [U | R]: '└', [U | L]: '┘',
  [U | D | R]: '├', [U | D | L]: '┤', [D | L | R]: '┬', [U | L | R]: '┴', [U | D | L | R]: '┼',
};
const DASHED: Record<string, string> = { '│': '┆', '─': '┄' };
const TIPS: Record<number, string> = { [U]: '▲', [D]: '▼', [L]: '◄', [R]: '►' };
const TEES: Record<number, string> = { [U]: '┴', [D]: '┬', [L]: '┤', [R]: '├' };
const CORNERS: Record<Shape, string> = {
  rect: '┌┐└┘', decision: '┌┐└┘', stadium: '╭╮╰╯', round: '╭╮╰╯', circle: '╭╮╰╯', database: '╭╮╰╯',
  hexagon: '╱╲╲╱', 'lean-right': '╱╱╱╱', 'lean-left': '╲╲╲╲', asymmetric: '╲┐╱┘',
};
const MARKS: Partial<Record<Shape, string>> = { decision: '◇ ', circle: '○ ' };

interface Cell { ch: string; role: Role }

/**
 * The screen, written in abstract coordinates. Edges are arms per cell, by wire (the edges of one tree and its long
 * edges' channels); two wires may share a cell only where one crosses the other straight, and an edge may cross a frame
 * only straight. Anything else is a layout fault, and the diagram is refused rather than drawn wrong.
 */
class Canvas {
  readonly rows: number;
  readonly cols: number;
  private readonly text: (string | null)[];
  private readonly roles: Role[];
  private readonly wire: Int32Array;
  private readonly arms: Uint8Array;
  private readonly dash: Uint8Array;
  private readonly tips: (string | null)[];
  private readonly frames: (string | null)[];

  constructor(private readonly lr: boolean, private readonly mirror: boolean, private readonly R: number, C: number) {
    [this.rows, this.cols] = lr ? [C, R] : [R, C];
    const n = this.rows * this.cols;
    this.text = new Array(n).fill(null);
    this.roles = new Array(n).fill('node');
    this.wire = new Int32Array(n * 2).fill(-1);
    this.arms = new Uint8Array(n * 2);
    this.dash = new Uint8Array(n * 2);
    this.tips = new Array(n).fill(null);
    this.frames = new Array(n).fill(null);
  }

  private at(r: number, c: number): number {
    const rr = this.mirror ? this.R - 1 - r : r;
    const [row, col] = this.lr ? [c, rr] : [rr, c];
    if (row < 0 || col < 0 || row >= this.rows || col >= this.cols) throw new Unsupported();
    return row * this.cols + col;
  }

  private dir(d: number): number {
    const s = (this.lr ? [L, R, U, D] : [U, D, L, R])[d];
    if (!this.mirror || d > RP) return s;
    return s === U ? D : s === D ? U : s === L ? R : L;
  }

  /** The screen rectangle [top, left, height, width] of an abstract one. */
  rect(r0: number, c0: number, rankSize: number, crossSize: number): [number, number, number, number] {
    const rr = this.mirror ? this.R - r0 - rankSize : r0;
    return this.lr ? [c0, rr, crossSize, rankSize] : [rr, c0, rankSize, crossSize];
  }

  arm(wire: number, dashed: boolean, r: number, c: number, d: number): void {
    const k = this.at(r, c) * 2;
    const slot = this.wire[k] < 0 || this.wire[k] === wire ? k : this.wire[k + 1] < 0 || this.wire[k + 1] === wire ? k + 1 : -1;
    if (slot < 0) throw new Unsupported();
    this.wire[slot] = wire;
    this.arms[slot] |= this.dir(d);
    if (dashed) this.dash[slot] = 1;
  }

  /** A straight run of one wire from one cell to another, both included. */
  link(wire: number, dashed: boolean, r0: number, c0: number, r1: number, c1: number): void {
    const [dr, dc] = [Math.sign(r1 - r0), Math.sign(c1 - c0)];
    if (dr && dc) throw new Unsupported();
    for (let [r, c] = [r0, c0]; r !== r1 || c !== c1; r += dr, c += dc) {
      const forward = dr > 0 ? RP : dr < 0 ? RM : dc > 0 ? CP : CM;
      this.arm(wire, dashed, r, c, forward);
      this.arm(wire, dashed, r + dr, c + dc, forward ^ 1);
    }
  }

  tip(r: number, c: number, d: number): void {
    const i = this.at(r, c);
    if (this.tips[i]) throw new Unsupported();
    this.tips[i] = TIPS[this.dir(d)];
  }

  /** A port on a box's border: the edge leaves in direction `d`. */
  tee(r: number, c: number, d: number): void {
    const i = this.at(r, c);
    this.text[i] = TEES[this.dir(d)];
    this.roles[i] = 'node';
  }

  put(row: number, col: number, text: string, role: Role): void {
    for (const ch of text) {
      const w = charWidth(ch);
      if (row < 0 || row >= this.rows || col < 0 || col + w > this.cols) throw new Unsupported();
      this.text[row * this.cols + col] = ch;
      this.roles[row * this.cols + col] = role;
      for (let k = 1; k < w; k++) { this.text[row * this.cols + col + k] = ''; this.roles[row * this.cols + col + k] = role; }
      col += w;
    }
  }

  box(top: number, left: number, w: number, h: number, shape: Shape, lines: string[]): void {
    const [tl, tr, bl, br] = CORNERS[shape];
    this.put(top, left, tl + '─'.repeat(w - 2) + tr, 'node');
    this.put(top + h - 1, left, bl + '─'.repeat(w - 2) + br, 'node');
    for (let y = top + 1; y < top + h - 1; y++) this.put(y, left, '│' + ' '.repeat(w - 2) + '│', 'node');
    let y0 = top + 1;
    if (shape === 'database') this.put(y0++, left, '├' + '─'.repeat(w - 2) + '┤', 'node');
    lines.forEach((line, j) => { if (line) this.put(y0 + j, left + 2, line, 'text'); });
  }

  frame(top: number, left: number, bottom: number, right: number): void {
    const set = (row: number, col: number, ch: string): void => {
      const i = row * this.cols + col;
      if (this.frames[i]) throw new Unsupported();
      this.frames[i] = ch;
    };
    for (let col = left; col <= right; col++) {
      set(top, col, col === left ? '╔' : col === right ? '╗' : '═');
      set(bottom, col, col === left ? '╚' : col === right ? '╝' : '═');
    }
    for (let row = top + 1; row < bottom; row++) { set(row, left, '║'); set(row, right, '║'); }
  }

  /** A frame's title on its top border, at the first stretch nothing crosses; false when there is none. */
  title(top: number, left: number, right: number, title: string): boolean {
    const need = displayWidth(title) + 2;
    for (let col = left + 2; col + need <= right; col++) {
      let free = true;
      for (let k = 0; k < need && free; k++) {
        const i = top * this.cols + col + k;
        free = this.frames[i] === '═' && this.text[i] === null && this.wire[i * 2] < 0 && !this.tips[i];
      }
      if (free) { this.put(top, col, ` ${title} `, 'text'); return true; }
    }
    return false;
  }

  cells(): Cell[][] {
    const out: Cell[][] = [];
    for (let row = 0; row < this.rows; row++) {
      const line: Cell[] = [];
      for (let col = 0; col < this.cols; col++) line.push(this.cell(row * this.cols + col));
      out.push(line);
    }
    return out;
  }

  private cell(i: number): Cell {
    const [w1, w2, a1, a2] = [this.wire[i * 2], this.wire[i * 2 + 1], this.arms[i * 2], this.arms[i * 2 + 1]];
    const frame = this.frames[i];
    if (this.text[i] !== null) {
      if (w1 >= 0 || this.tips[i]) throw new Unsupported();
      return { ch: this.text[i]!, role: this.roles[i] };
    }
    if (this.tips[i]) {
      if (w1 >= 0 || frame) throw new Unsupported();
      return { ch: this.tips[i]!, role: 'edge' };
    }
    if (w1 >= 0) {
      if (w2 >= 0 || frame) {
        const other = w2 >= 0 && !frame ? a2 : frame === '═' && w2 < 0 ? L | R : frame === '║' && w2 < 0 ? U | D : 0;
        if (!((a1 === (U | D) && other === (L | R)) || (a1 === (L | R) && other === (U | D)))) throw new Unsupported();
        return { ch: frame === '║' ? '╫' : '╪', role: 'edge' };
      }
      const ch = LINES[a1];
      return { ch: this.dash[i * 2] ? DASHED[ch] ?? ch : ch, role: 'edge' };
    }
    if (frame) return { ch: frame, role: 'node' };
    return { ch: ' ', role: 'edge' };
  }
}

/** A layout to try: the direction, and the label width with its wrapping (memoised across attempts). */
interface Attempt { lr: boolean; mirror: boolean; wrap: (text: string) => string[] }

/** One layout at one label width: the cells, null when wider than `maxWidth`, or 'retry' after widening an item. */
function attempt(p: Plan, a: Attempt, maxWidth: number, bump: Map<Item, number>, pad: number[]): Cell[][] | null | 'retry' {
  const { g, layers } = p;
  const { lr } = a;
  const gap = lr ? 1 : 2;
  const margin = lr ? 0 : 1;
  // Sizes. A box has room for its ports two apart on each side that has them.
  for (const layer of layers) for (const it of layer) {
    const extra = bump.get(it) ?? 0;
    if (it.kind === 'node') {
      const n = g.nodes[it.node];
      const lines = [...a.wrap(n.label)];
      if (MARKS[n.shape]) lines[0] = MARKS[n.shape] + lines[0];
      const db = n.shape === 'database' ? 1 : 0;
      const ports = Math.max(1, it.ups.length, it.trees);
      const loop = p.loops[it.node];
      const loopLines = loop >= 0 && g.edges[loop].label ? a.wrap(g.edges[loop].label) : [];
      let [w, h] = [widest(lines) + 4, lines.length + 2 + db];
      if (lr) {
        h = Math.max(h, 2 * ports + 1 + db) + extra;
        if (loop >= 0) w = Math.max(w, 5, widest(loopLines) + 2);
      } else {
        w = Math.max(w, 2 * ports + 1) + extra;
        if (loop >= 0) h = Math.max(h, 3 + db + Math.max(1, loopLines.length - 1));
      }
      Object.assign(it, { lines, loopLines, boxW: w, boxH: h, rank: lr ? w : h });
      const loopCross = loop < 0 ? 0 : 2 + (loopLines.length ? (lr ? loopLines.length : 1 + widest(loopLines)) : 0);
      it.cross = (lr ? h : w) + loopCross;
    } else if (it.kind === 'label') {
      it.lines = a.wrap(g.edges[it.edge].label);
      it.slack = extra;
      it.cross = (lr ? it.lines.length : 1 + widest(it.lines)) + extra;
      it.rank = lr ? widest(it.lines) + 2 : it.lines.length;
    } else if (it.kind === 'dummy') {
      Object.assign(it, { slack: extra, cross: 1 + extra, rank: 1 });
    } else Object.assign(it, { cross: 0, rank: 0 });
  }
  // Subgraph bands: as wide as their widest rank, the frame and a margin, and in TD the title.
  const band = g.groups.map((G, S) => {
    let inner = 0;
    for (let L = p.span[S][0]; L <= p.span[S][1]; L++) {
      const members = layers[L].filter((it) => it.group === S && it.kind !== 'pad');
      inner = Math.max(inner, members.reduce((s, it) => s + it.cross, 0) + gap * Math.max(0, members.length - 1));
    }
    const w = inner + 2 * (1 + margin) + pad[S];
    return lr ? w : Math.max(w, displayWidth(G.title) + 6);
  });
  // Units: a free item, or one subgraph's items in a rank.
  interface Unit { items: Item[]; group: number; w: number; x: number; off: number[] }
  const units: Unit[][] = layers.map((layer) => {
    const list: Unit[] = [];
    for (const it of layer) {
      const last = list[list.length - 1];
      if (it.group >= 0 && last?.group === it.group) last.items.push(it);
      else list.push({ items: [it], group: it.group, w: it.cross, x: 0, off: [0] });
    }
    for (const u of list) {
      if (u.group < 0) continue;
      const real = u.items.filter((it) => it.kind !== 'pad');
      const content = real.reduce((s, it) => s + it.cross, 0) + gap * Math.max(0, real.length - 1);
      u.w = band[u.group];
      let x = 1 + margin + pad[u.group] + Math.floor((u.w - 2 * (1 + margin) - pad[u.group] - content) / 2);
      u.off = u.items.map((it) => { const o = x; if (it.kind !== 'pad') x += it.cross + gap; return o; });
    }
    return list;
  });
  const place = (list: Unit[]): void => list.forEach((u) => u.items.forEach((it, k) => { it.x = u.x + u.off[k]; }));
  const spread = units.map((list) => list.reduce((s, u) => s + u.w, 0) + gap * (list.length - 1));
  const full = Math.max(...spread);
  // Too wide however it is placed: the widest rank packed tight (TD), or the ranks and the narrowest gaps (LR).
  if (!lr && full > maxWidth) return null;
  if (lr && layers.reduce((s, layer) => s + Math.max(1, ...layer.map((it) => it.rank)), 0) + 2 * (layers.length - 1) > maxWidth) return null;
  units.forEach((list, L) => {
    let x = Math.floor((full - spread[L]) / 2);
    for (const u of list) { u.x = x; x += u.w + gap; }
    place(list);
  });
  // Positions: down, up, down, up, then both ways, each rank toward its neighbours' centres.
  const centre = (it: Item): number => it.x + it.cross / 2;
  for (const pass of [0, 1, 0, 1, 2]) {
    for (let i = 0; i < units.length; i++) {
      const list = units[pass === 1 ? units.length - 1 - i : i];
      const want: number[] = [];
      for (const u of list) {
        let sum = 0;
        let count = 0;
        u.items.forEach((it, k) => {
          let at = 0;
          let n = 0;
          if (pass !== 1) for (const seg of it.ups) { at += centre(seg.up); n++; }
          if (pass !== 0) for (const seg of it.downs) { at += centre(seg.down); n++; }
          if (n) { sum += at / n - u.off[k] - it.cross / 2; count++; }
        });
        want.push(count ? sum / count : u.x);
      }
      const widths = list.map((u) => u.w);
      pack(want, widths, gap).forEach((x, k) => { list[k].x = x; });
      place(list);
    }
  }
  // A subgraph's band has one position through all its ranks; whatever overlaps moves right.
  if (g.groups.length) {
    const blocks: Unit[][] = g.groups.map(() => []);
    units.forEach((list) => list.forEach((u) => { if (u.group >= 0) blocks[u.group].push(u); }));
    const common = blocks.map((list) => Math.round(mean(list.map((u) => u.x))));
    for (let changed = true; changed;) {
      changed = false;
      blocks.forEach((list, S) => list.forEach((u) => { u.x = common[S]; }));
      for (const list of units) {
        for (let k = 1; k < list.length; k++) {
          const min = list[k - 1].x + list[k - 1].w + gap;
          if (list[k].x >= min) continue;
          list[k].x = min;
          if (list[k].group >= 0) { common[list[k].group] = min; changed = true; }
        }
      }
    }
  }
  const left = Math.min(...units.flat().map((u) => u.x));
  units.forEach((list) => { list.forEach((u) => { u.x -= left; }); place(list); });
  const C = Math.max(...units.flat().map((u) => u.x + u.w));
  if (!lr && C > maxWidth) return null;
  // Ports and trees, gap by gap from the top. A lower port never lines up with another tree's upper port.
  const range = (it: Item): [number, number] => {
    const db = lr && g.nodes[it.node].shape === 'database' ? 1 : 0;
    return [it.x + 1 + db, it.x + (lr ? it.boxH : it.boxW) - 2];
  };
  const nets: Net[][] = [];
  const grow: [Item, number][] = [];
  let wires = 0;
  for (let G = 0; G + 1 < layers.length; G++) {
    const list: Net[] = [];
    for (const it of layers[G]) {
      if (!it.downs.length) continue;
      const trees = new Map<string, Seg[]>();
      for (const s of it.downs) trees.set(netKey(s), [...(trees.get(netKey(s)) ?? []), s]);
      const sorted = [...trees.values()].map((segs) => ({ segs, want: mean(segs.map((s) => s.down.x + (s.down.cross - 1) / 2)) })).sort((x, y) => x.want - y.want);
      let cols = [it.x + it.line];
      if (it.kind === 'node') {
        const [lo, hi] = range(it);
        cols = pack(sorted.map((t) => Math.min(hi, Math.max(lo, t.want))), sorted.map(() => 1), 1);
        // Into the box's side, still two apart (the box has room for them all).
        for (let k = 0; k < cols.length; k++) cols[k] = Math.max(cols[k], k ? cols[k - 1] + 2 : lo);
        for (let k = cols.length - 1; k >= 0; k--) cols[k] = Math.min(cols[k], k + 1 < cols.length ? cols[k + 1] - 2 : hi);
        if (cols[0] < lo) throw new Unsupported();
      }
      sorted.forEach((t, k) => {
        const net: Net = { up: it, segs: t.segs, u: cols[k], lo: 0, hi: 0, track: -1, wire: wires++, dashed: t.segs[0].dashed, upTip: t.segs[0].upTip };
        for (const s of t.segs) { s.u = cols[k]; s.net = net; }
        list.push(net);
      });
    }
    const hubs = new Set(list.map((n) => n.u));
    for (const it of layers[G + 1]) {
      if (!it.ups.length) continue;
      const segs = [...it.ups].sort((x, y) => x.u - y.u || x.edge - y.edge);
      if (it.kind === 'node') {
        const [lo, hi] = range(it);
        // An edge in line with the box runs straight; any other comes into the middle of the box.
        const mid = Math.round((lo + hi) / 2);
        const cols = choose(segs.map((s) => (s.u >= lo && s.u <= hi ? s.u : mid)), lo, hi, (j, c) => !hubs.has(c) || c === segs[j].u);
        if (!cols) { grow.push([it, 2]); continue; }
        segs.forEach((s, j) => { s.l = cols[j]; });
      } else {
        const s = segs[0];
        let best = -1;
        for (let c = it.x; c <= it.x + it.slack; c++) if ((!hubs.has(c) || c === s.u) && (best < 0 || Math.abs(c - s.u) < Math.abs(best - s.u))) best = c;
        if (best < 0) { grow.push([it, 1]); best = it.x; }
        s.l = best;
        it.line = best - it.x;
      }
    }
    for (const n of list) {
      const pins = [n.u, ...n.segs.map((s) => s.l)];
      [n.lo, n.hi] = [Math.min(...pins), Math.max(...pins)];
    }
    nets.push(list);
  }
  if (grow.length) {
    for (const [it, by] of grow) bump.set(it, (bump.get(it) ?? 0) + by);
    return 'retry';
  }
  // Wires: a long edge's trees are one wire through its channels.
  const parent = Array.from({ length: wires }, (_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (const layer of layers) for (const it of layer) if ((it.kind === 'dummy' || it.kind === 'label') && it.ups[0]?.net && it.downs[0]?.net) parent[find(it.ups[0].net.wire)] = find(it.downs[0].net.wire);
  // Tracks: trees that overlap take different tracks, the one that crosses less above.
  const trackCount = nets.map((list) => {
    const routed = list.filter((n) => n.lo < n.hi);
    const overlap = (x: Net, y: Net): boolean => x.lo <= y.hi + 1 && y.lo <= x.hi + 1;
    const cost = (x: Net, y: Net): number => x.segs.filter((s) => s.l >= y.lo && s.l <= y.hi).length + (y.u >= x.lo && y.u <= x.hi ? 1 : 0);
    const above = routed.map(() => 0);
    const after: number[][] = routed.map(() => []);
    for (let i = 0; i < routed.length; i++) for (let j = i + 1; j < routed.length; j++) {
      if (!overlap(routed[i], routed[j])) continue;
      const [ij, ji] = [cost(routed[i], routed[j]), cost(routed[j], routed[i])];
      if (ij < ji) { after[i].push(j); above[j]++; } else if (ji < ij) { after[j].push(i); above[i]++; }
    }
    const done = routed.map(() => false);
    const placed: Net[] = [];
    let count = 0;
    while (placed.length < routed.length) {
      let pick = -1;
      for (let i = 0; i < routed.length; i++) {
        if (done[i]) continue;
        if (pick < 0 || (!above[i] && above[pick]) || (!above[i] === !above[pick] && routed[i].lo < routed[pick].lo)) pick = i;
      }
      done[pick] = true;
      for (const j of after[pick]) above[j]--;
      const n = routed[pick];
      n.track = Math.max(0, ...placed.filter((m) => overlap(m, n)).map((m) => m.track + 1));
      count = Math.max(count, n.track + 1);
      placed.push(n);
    }
    return count;
  });
  // Ranks and gaps, top to bottom. A gap: a row for arrowheads into the rank above, the bottom of frames that end,
  // the tracks, the top of frames that start, and a row for arrowheads into the rank below.
  const layerSize = layers.map((layer) => Math.max(1, ...layer.map((it) => it.rank)));
  if (lr) g.groups.forEach((G, S) => {
    const need = displayWidth(G.title) + 4;
    const [first, last] = p.span[S];
    if (Math.max(...layerSize.slice(first, last + 1)) < need) layerSize[first] = need;
  });
  interface Gap { start: number; g0: number; fbot: number; track: number; ftop: number; g1: number; end: number }
  const gaps: Gap[] = [];
  const layerStart: number[] = [];
  let r = 0;
  for (let G = -1; G < layers.length; G++) {
    if (G >= 0) { layerStart.push(r); r += layerSize[G]; }
    const list = G >= 0 && G < nets.length ? nets[G] : [];
    const ends = p.span.some(([, last]) => last === G);
    const starts = p.span.some(([first]) => first === G + 1);
    const full = (it: Item): boolean => it.kind === 'node' && it.rank === layerSize[G];
    const first = list.filter((n) => n.track === 0);
    const g0 = list.some((n) => n.upTip && full(n.up))
      || (!ends && list.some((m) => m.track !== 0 && full(m.up) && first.some((n) => n !== m && n.lo <= m.u && m.u <= n.hi)));
    const start = r;
    const gp: Gap = { start, g0: g0 ? r++ : -1, fbot: ends ? r++ : -1, track: r, ftop: -1, g1: -1, end: -1 };
    r += G >= 0 && G < nets.length ? trackCount[G] : 0;
    const min = G >= 0 && G + 1 < layers.length ? (lr ? 2 : 1) : 0;
    r += Math.max(0, min - (r - start) - (starts ? 1 : 0) - (list.some((n) => n.segs.some((s) => s.down.kind === 'node')) ? 1 : 0));
    if (starts) gp.ftop = r++;
    // Arrowheads and tees need the last row; edges that go on into channels end on their track.
    if (list.some((n) => n.segs.some((s) => s.down.kind === 'node'))) gp.g1 = r++;
    gp.end = r - 1;
    gaps.push(gp);
  }
  const Rk = r;
  if ((lr ? Rk : C) > maxWidth) return null;
  if (Rk * C > MAX_CELLS) throw new Unsupported('limit');
  const cv = new Canvas(lr, a.mirror, Rk, C);
  // Boxes, self-loops, channels and edge labels.
  layers.forEach((layer, G) => {
    const r0 = layerStart[G];
    for (const it of layer) {
      if (it.kind === 'node') {
        const n = g.nodes[it.node];
        const [boxCross, boxRank] = lr ? [it.boxH, it.boxW] : [it.boxW, it.boxH];
        const [top, left] = cv.rect(r0, it.x, boxRank, boxCross);
        cv.box(top, left, it.boxW, it.boxH, n.shape, it.lines);
        const loop = p.loops[it.node];
        if (loop < 0) continue;
        const e = g.edges[loop];
        const wire = wires++;
        const r1 = r0 + 1 + (!lr && n.shape === 'database' ? 1 : 0);
        const r2 = r1 + (lr ? 2 : 1);
        const border = it.x + boxCross - 1;
        const lane = border + 2;
        cv.link(wire, e.dashed, r1, lane, r2, lane);
        for (const [row, tip] of [[r1, e.tipFrom], [r2, e.tipTo]] as [number, boolean][]) {
          cv.tee(row, border, CP);
          if (tip) { cv.tip(row, border + 1, CM); cv.arm(wire, e.dashed, row, lane, CM); }
          else { cv.link(wire, e.dashed, row, border + 1, row, lane); cv.arm(wire, e.dashed, row, border + 1, CM); }
        }
        const w = widest(it.loopLines);
        const [lt, ll] = lr ? cv.rect(r1, lane + 1, w, it.loopLines.length) : cv.rect(r1, lane + 2, it.loopLines.length, w);
        it.loopLines.forEach((line, j) => { if (line) cv.put(lt + j, ll, line, 'text'); });
      } else if (it.kind === 'dummy' || it.kind === 'label') {
        const c = it.x + it.line;
        const net = it.downs[0].net!;
        const wire = find(net.wire);
        const w = widest(it.lines);
        const first = it.kind === 'label' ? displayWidth(it.lines[0]) : 0;
        // In LR a label's first line is on the edge: the line breaks for it.
        const skip = lr && first ? (a.mirror ? [r0 + 1 + w - first, r0 + 1 + w] : [r0 + 1, r0 + 1 + first]) : [0, 0];
        for (let row = r0; row < r0 + layerSize[G]; row++) {
          if (row >= skip[0] && row < skip[1]) continue;
          cv.arm(wire, net.dashed, row, c, RM);
          cv.arm(wire, net.dashed, row, c, RP);
        }
        if (it.kind === 'label') {
          const [top, left] = lr ? cv.rect(r0 + 1, c, w, it.lines.length) : cv.rect(r0, c + 1, it.lines.length, w);
          it.lines.forEach((line, j) => { if (line) cv.put(top + j, left, line, 'text'); });
        }
      }
    }
  });
  // Edges in the gaps.
  nets.forEach((list, G) => {
    const gp = gaps[G + 1];
    for (const n of list) {
      const wire = find(n.wire);
      const d = n.dashed;
      let s = gp.start;
      if (n.up.kind === 'node') {
        const border = layerStart[G] + n.up.rank - 1;
        cv.tee(border, n.u, RP);
        s = border + 1;
        if (n.upTip) cv.tip(s++, n.u, RM);
      }
      const ends = n.segs.map((seg) => gp.end - (seg.downTip ? 1 : 0));
      for (const seg of n.segs) {
        if (seg.down.kind === 'node') cv.tee(layerStart[G + 1], seg.l, RM);
        if (seg.downTip) cv.tip(gp.g1, seg.l, RP);
      }
      if (n.lo === n.hi) {
        // Straight down: one run from the upper end to the lower.
        if (s <= ends[0]) { cv.link(wire, d, s, n.u, ends[0], n.u); cv.arm(wire, d, s, n.u, RM); cv.arm(wire, d, ends[0], n.u, RP); }
        continue;
      }
      const t = gp.track + n.track;
      cv.link(wire, d, s, n.u, t, n.u);
      cv.arm(wire, d, s, n.u, RM);
      cv.link(wire, d, t, n.lo, t, n.hi);
      n.segs.forEach((seg, k) => { cv.link(wire, d, t, seg.l, ends[k], seg.l); cv.arm(wire, d, ends[k], seg.l, RP); });
    }
  });
  // Frames, then their titles where no edge crosses.
  g.groups.forEach((_, S) => {
    const [first, last] = p.span[S];
    const block = units[first].find((u) => u.group === S)!;
    const [top, left, h, w] = cv.rect(gaps[first].ftop, block.x, gaps[last + 1].fbot - gaps[first].ftop + 1, block.w);
    cv.frame(top, left, top + h - 1, left + w - 1);
  });
  let retry = false;
  g.groups.forEach((G, S) => {
    const [first, last] = p.span[S];
    const block = units[first].find((u) => u.group === S)!;
    const [top, left, , w] = cv.rect(gaps[first].ftop, block.x, gaps[last + 1].fbot - gaps[first].ftop + 1, block.w);
    if (cv.title(top, left, left + w - 1, G.title)) return;
    if (lr || pad[S]) throw new Unsupported();
    pad[S] = displayWidth(G.title) + 2;
    retry = true;
  });
  return retry ? 'retry' : cv.cells();
}

/** The cells of the first layout that fits: the given direction at the widest label width that fits, then top-down. */
function layout(g: Graph, maxWidth: number): { cells: Cell[][]; topDown: boolean } {
  const p = plan(g);
  const horizontal = g.direction === 'right' || g.direction === 'left';
  const longest = Math.max(1, ...[...g.nodes, ...g.edges].flatMap((x) => x.label.split('\n').map((l) => displayWidth(l))));
  const first = Math.min(longest, Math.max(16, Math.min(48, Math.floor(maxWidth * 0.4))));
  const widths = [first, ...[32, 24, 20, 16, 12, 10, 8].filter((w) => w < first)];
  const wrapped = new Map<number, Map<string, string[]>>();
  for (const lr of horizontal ? [true, false] : [false]) {
    const mirror = lr ? g.direction === 'left' : g.direction === 'up';
    for (const width of lr ? widths.filter((w) => w >= Math.min(MIN_WRAP_LR, first)) : widths) {
      const memo = wrapped.get(width) ?? wrapped.set(width, new Map()).get(width)!;
      const wrap = (text: string): string[] => memo.get(text) ?? memo.set(text, wrapText(text, width)).get(text)!;
      const bump = new Map<Item, number>();
      const pad = g.groups.map(() => 0);
      for (let round = 0; ; round++) {
        if (round === 32) throw new Unsupported();
        const cells = attempt(p, { lr, mirror, wrap }, maxWidth, bump, pad);
        if (cells === 'retry') continue;
        if (cells) return { cells, topDown: horizontal && !lr };
        break;
      }
    }
  }
  throw new Unsupported('wide');
}

/**
 * A diagram's rows as text with their parts' roles, or why it cannot be drawn within `maxWidth`.
 * `topDown`: an LR or RL diagram drawn top-down because it does not fit the width left to right.
 */
export function mermaidLayout(source: string, maxWidth: number): { rows: { text: string; role: Role }[][]; topDown: boolean } | { failure: MermaidFailure } {
  if (source.length > MAX_SOURCE) return { failure: 'limit' };
  const family = mermaidFamily(source, maxWidth);
  if (family) return family;
  try {
    const list = statements(source);
    if (!list.length) return { failure: 'unsupported' };
    const { cells, topDown } = layout(parse(list[0], list.slice(1)), maxWidth);
    return { topDown, rows: cells.map((row) => {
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

/** A diagram's rows as text with their parts' roles, or null when it cannot be drawn within `maxWidth`. */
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
