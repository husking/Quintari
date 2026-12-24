// 日本語表記の取り込み（旧 verify-japanese-notation.js 39件相当の回帰）
// 使える表記／使えない表記、ガイド記入例の判定、変な表記で取り込みが止まり
// 前の版が残ること、既存の数値表記が引き続き通ることを確認する
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { classifyCondition, excelToJdm } = require('../src/plugins/excel-importer');
const { v1Rows, guideRows, xlsxBuffer } = require('../examples/expense-approval/rules');
const { startTestServer } = require('./helpers');

const okCases = [
  ['1万円未満', '< 10000'],
  ['1万円以上5万円未満', '>= 10000 and < 50000'],
  ['5万円以上', '>= 50000'],
  ['10,000円以下', '<= 10000'],
  ['1万円超', '> 10000'],
  ['5000円', '== 5000'],
  ['5千円未満', '< 5000'],
  ['1万5千円以上', '>= 15000'],
  ['1.5万円未満', '< 15000'],
  ['一万円未満', '< 10000'],
  ['1万円から5万円未満', '>= 10000 and < 50000'],
  ['（指定なし）', ''],
  ['接待交際費', '"接待交際費"'],
  ['交通費、消耗品費、会議費', 'in ["交通費", "消耗品費", "会議費"]'],
  ['< 10000', '< 10000'],
  ['>= 10000 and < 50000', '>= 10000 and < 50000'],
  ['10000..50000', '[10000..50000]'],
  ['travel, meal', 'in ["travel", "meal"]'],
  ['>= 1万円', '>= 10000'],
];
for (const [cell, expected] of okCases) {
  test(`変換 ${cell} -> ${expected}`, () => {
    assert.equal(classifyCondition(cell).expr, expected);
  });
}

const ngCases = ['だいたい1万円くらい', '1万円まで', '約1万円', '1万円前後', '1万円〜5万円', '5万円くらいまで'];
for (const cell of ngCases) {
  test(`警告 ${cell}`, () => {
    const c = classifyCondition(cell);
    assert.equal(c.kind, 'invalid');
    assert.ok(c.problem);
  });
}

test('変な表記の取り込み拒否（セル位置付き）', () => {
  const badRows = [
    ['in:amount', 'in:category', 'out:approver'],
    ['だいたい1万円くらい', '交通費', '上長承認で可'],
    ['1万円まで', '交通費', '課長承認'],
  ];
  assert.throws(() => excelToJdm(xlsxBuffer(badRows)), (e) => {
    assert.equal(e.problems.length, 2);
    return true;
  });
});

let ctx;
before(async () => { ctx = await startTestServer(); });
after(async () => { await ctx.close(); });

test('ガイド記入例の取り込みと判定', async () => {
  let r = await ctx.call('POST', '/rule-sets/expense-approval/import',
    { excelBase64: xlsxBuffer(guideRows).toString('base64') });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.ruleCount, 4);
  const version = r.json.version;

  const cases = [
    [{ amount: 9999, category: '交通費' }, 'decided', '上長承認で可', 3],
    [{ amount: 10000, category: '交通費' }, 'decided', '課長承認', 4],
    [{ amount: 49999, category: '消耗品費' }, 'decided', '課長承認', 4],
    [{ amount: 50000, category: '会議費' }, 'decided', '部長承認', 5],
    [{ amount: 5000, category: '接待交際費' }, 'decided', '部長承認', 2],
    [{ amount: 30000, category: '書籍費' }, 'undecided', null, null],
  ];
  let undecidedId = null;
  for (const [input, status, approver, excelRow] of cases) {
    const d = await ctx.call('POST', '/decisions', { ruleSet: 'expense-approval', input });
    assert.equal(d.json.status, status, JSON.stringify(d.json));
    if (approver) assert.equal(d.json.result.approver, approver);
    if (excelRow) assert.equal(d.json.matchedRule.excelRow, excelRow);
    if (status === 'undecided') undecidedId = d.json.decisionId;
  }

  // 未判定への人間判断（理由必須）
  let h = await ctx.call('POST', `/decisions/${undecidedId}/human-decision`,
    { result: { approver: '課長承認' }, actor: 'staff-a' });
  assert.equal(h.status, 400);
  h = await ctx.call('POST', `/decisions/${undecidedId}/human-decision`, {
    result: { approver: '課長承認' }, reasonCode: 'policy-gap',
    reasonNote: '書籍費は消耗品費に準じるため', actor: 'staff-a',
  });
  assert.equal(h.status, 200);

  // 変な表記の取り込みは止まり、前の版が残る
  const badRows = [
    ['in:amount', 'in:category', 'out:approver'],
    ['だいたい1万円くらい', '交通費', '上長承認で可'],
    ['1万円まで', '交通費', '課長承認'],
  ];
  r = await ctx.call('POST', '/rule-sets/expense-approval/import',
    { excelBase64: xlsxBuffer(badRows).toString('base64') });
  assert.equal(r.status, 400);
  assert.equal(r.json.problems.length, 2);
  assert.equal(r.json.problems[0].excelRow, 2);
  assert.equal(r.json.problems[0].column, 'amount');
  r = await ctx.call('GET', '/rule-sets/expense-approval');
  assert.equal(r.json.currentVersion, version);
});

test('既存数値表記サンプルの取り込みと判定', async () => {
  let r = await ctx.call('POST', '/rule-sets/expense-approval-numeric/import',
    { excelBase64: xlsxBuffer(v1Rows).toString('base64') });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const d = await ctx.call('POST', '/decisions',
    { ruleSet: 'expense-approval-numeric', input: { amount: 12000, category: 'travel' } });
  assert.equal(d.json.status, 'decided');
  assert.equal(d.json.result.approver, 'manager');
});
