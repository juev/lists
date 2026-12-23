import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';

const page = readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
const script = page.split('<script>').at(-1).split('document.documentElement.lang = locale;')[0];
const renderSummary = runInNewContext(`${script}\n(x, showOrigin, scope = 'today') => {
  state.scope = scope;
  state.overview = {lists: [{id: 'work', name: 'Work'}]};
  return summary({tags: [], list: 'work', ...x}, showOrigin);
}`, {
  navigator: {language: 'en'},
  document: {
    getElementById: () => null,
    addEventListener() {},
    createElement: () => ({
      text: '',
      setAttribute() {},
      append(child) { this.text += child.text ?? String(child); },
    }),
  },
});

test('R167 shows the start alongside the due date', () => {
  const x = {effectiveStart: '2030-01-08', due: '2030-01-10T09:00', effectiveDue: '2030-01-10T09:00'};
  assert.match(renderSummary(x, false).text, /09:00.*Start: /);
});

test('R167 distinguishes completion from closure and shows the day only', () => {
  const x = {done: '2020-01-08T09:00', log: true};
  assert.match(renderSummary(x, false).text, /^Done: /);
  assert.doesNotMatch(renderSummary(x, false).text, /09:00/);
  assert.match(renderSummary({...x, wont: true}, false).text, /^Closed: /);
});

test('R167 keeps the origin where useful and no empty metadata', () => {
  assert.equal(renderSummary({}, false), null);
  assert.equal(renderSummary({parentTitle: 'Project'}, true).text, 'Work – Project');
  assert.equal(renderSummary({parentTitle: 'Project'}, true, 'all').text, 'Project');
});
