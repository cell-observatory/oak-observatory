// Node has no layout engine. These contracts cover the CSS responsible for the measured browser
// regressions; the smoke suite separately exercises the built webviews, fold state and resize weights.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../src/extension.ts'), 'utf8');
function rule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const matches = [...source.matchAll(new RegExp(escaped + ' \\{([^}]+)\\}', 'g'))];
  assert.ok(matches.length, `missing ${selector}`);
  return matches.map(m => m[1]).join(';');
}
function has(selector, declaration) {
  assert.ok(rule(selector).includes(declaration), `${selector} needs ${declaration}`);
}

test('Overview ledger wraps the file target and its metrics independently', () => {
  has('.cm-row', 'flex-wrap:wrap');
  has('.cm-open', 'flex-wrap:wrap');
  has('.cm-open', 'flex:1 1 200px');
  has('.cm-open', 'max-width:100%');
  has('.cm-fn', 'min-width:min(120px, 100%)');
  has('.cm-md', 'white-space:normal');
  has('.cm-md', 'overflow-wrap:anywhere');
  // The counts and the buttons each move to the next line whole: never one ✗ alone on a line.
  has('.cm-nums, .cm-acts', 'display:inline-flex');
  has('.cm-nums, .cm-acts', 'flex:none');
  const start = source.indexOf('<div class="cm-row"');
  const row = source.slice(start, source.indexOf("'</span></div>';", start));
  assert.match(row, /<span class="cm-nums">'\+[\s\S]*cm-pd[\s\S]*<\/span><span class="cm-acts">'\+[\s\S]*cm-stk[\s\S]*cm-keep[\s\S]*cm-undo/);
});

test('grouped columns wrap within their pane while keeping their resize weights', () => {
  for (const prefix of ['ov', 'tl']) {
    has(`.${prefix}-group`, 'flex-wrap:wrap');
    has(`.${prefix}-group`, 'overflow-y:auto');
    has(`.${prefix}-groupcol`, `flex: var(--${prefix}-cw, 1) 1 0`);
    has(`.${prefix}-groupcol`, 'max-height:100%');
    has(`.${prefix}-groupcol.rail .${prefix}-rail`, 'flex:1');
    assert.doesNotMatch(rule(`.${prefix}-groupcol.rail .${prefix}-rail`), /height:100%/);
  }
  has('.tl-group', 'height:100%');
});

test('workflow agent rows and metadata wrap instead of escaping their column', () => {
  has('.mt-wag', 'flex-wrap:wrap');
  for (const selector of ['.mt-meta', '.mt-wmeta']) {
    has(selector, 'white-space:normal');
    has(selector, 'overflow-wrap:anywhere');
    has(selector, 'max-width:100%');
  }
});

test('folder tiles and process labels keep their full text', () => {
  for (const selector of ['.cm-sl', '.mt-pid', '.mt-pcmd']) {
    has(selector, 'overflow-wrap:anywhere');
    assert.doesNotMatch(rule(selector), /text-overflow:ellipsis|overflow:hidden|white-space:nowrap/);
  }
  has('.cm-sg', 'min-height:17px');
  assert.doesNotMatch(rule('.cm-sg'), /(?:^|;)\s*height:17px/);
});

test('Timeline feed and tree rows wrap text and actions without truncation', () => {
  for (const selector of ['.tl-row', '.tl-ops', '.tlf-hrow']) has(selector, 'flex-wrap:wrap');
  has('.tlf-target', 'overflow-wrap:anywhere');
  assert.doesNotMatch(rule('.tlf-target'), /text-overflow:ellipsis|overflow:hidden|white-space:nowrap/);
  has('.tlf-dl', 'white-space:pre-wrap');
  has('.tlf-dl', 'overflow-wrap:anywhere');
  has('.rq-meta', 'max-width:100%');
});

test('a divider cannot resize columns on different wrapped rows', () => {
  // Execute the two shipped resize handlers with measured-box stand-ins. This tests the interaction
  // created by wrapping, without asking a mock DOM to invent CSS layout.
  const handlers = [...source.matchAll(/function setFrom\(ev\)\{(\s+var ra=a\.getBoundingClientRect\(\), rb=b\.getBoundingClientRect\(\);[\s\S]*?)\n      \}/g)];
  assert.equal(handlers.length, 2, 'Overview and Timeline column dividers');
  for (const [, body] of handlers) {
    const weights = [1, 1];
    let top = 200, applied = 0;
    const resize = new Function('ev', 'a', 'b', 'COLW', 'colWeights', 'COL_MIN', 'p', 'm', 'gr', 'applyColWidths', body);
    const args = [{ clientX: 200 }, { getBoundingClientRect: () => ({ left: 0, right: 300, top: 0 }) },
      { getBoundingClientRect: () => ({ left: 300, right: 600, top }) }, weights, () => weights, 150, 0, 1, {}, () => applied++];
    resize(...args);
    assert.deepEqual(weights, [1, 1], 'a different row leaves both saved shares unchanged');
    assert.equal(applied, 0);
    top = 0;
    resize(...args);
    assert.ok(weights[0] < 1 && weights[1] > 1, 'columns on the same row still resize');
    assert.equal(weights[0] + weights[1], 2, 'the pair keeps its combined share');
    assert.equal(applied, 1);
  }
});
