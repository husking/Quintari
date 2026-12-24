// ガバナンス層（旧 verify-governance.js 25件相当の回帰）
// 理由の種類分け・3値の内訳・記録スキーマ・再現・未判定率を確認する。
// 注意: 競合ルールの取り込みは、v0.1で重なり検出が既定で止めるようになったため、
// 意図的な競合として allowOverlaps + 理由を明示して取り込む（決定 2026-12-18 の反映）。
// 実行時に競合が undecided/conflict になる確認そのものは従来どおり。
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { v1Rows, v2Rows, xlsxBuffer } = require('../examples/expense-approval/rules');
const { startTestServer } = require('./helpers');

let ctx;
before(async () => { ctx = await startTestServer(); });
after(async () => { await ctx.close(); });

test('ガバナンス一式', async () => {
  const call = ctx.call;
  let r = await call('POST', '/rule-sets/expense-approval/import',
    { excelBase64: xlsxBuffer(v1Rows).toString('base64') });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const version1 = r.json.version;

  r = await call('POST', '/decisions',
    { ruleSet: 'expense-approval', input: { amount: 12000, category: 'travel' } });
  const d1 = r.json;
  assert.equal(d1.status, 'decided');
  assert.equal(d1.result.approver, 'manager');
  assert.equal(d1.engine.name, 'gorules-zen-engine');
  assert.ok(d1.engine.version);

  r = await call('POST', '/decisions',
    { ruleSet: 'expense-approval', input: { amount: 30000, category: 'equipment' } });
  const dUndecided = r.json;
  assert.equal(dUndecided.status, 'undecided');
  assert.equal(dUndecided.statusDetail, 'no-match');

  // 例外判断: 理由なし→400、コードのみ→400、kind申告で緩められない、コード+補足→200
  r = await call('POST', `/decisions/${dUndecided.decisionId}/human-decision`,
    { result: { approved: true, approver: 'director' }, actor: 'approver-a' });
  assert.equal(r.status, 400);
  r = await call('POST', `/decisions/${dUndecided.decisionId}/human-decision`,
    { result: { approved: true, approver: 'director' }, reasonCode: 'urgent', actor: 'approver-a' });
  assert.equal(r.status, 400);
  r = await call('POST', `/decisions/${dUndecided.decisionId}/human-decision`,
    { result: { approved: true, approver: 'director' }, kind: 'routine', actor: 'approver-a' });
  assert.equal(r.status, 400);
  assert.equal(r.json.kind, 'exception');
  r = await call('POST', `/decisions/${dUndecided.decisionId}/human-decision`, {
    result: { approved: true, approver: 'director' }, reasonCode: 'urgent',
    reasonNote: '検証用機材で急ぎのため', actor: 'approver-a',
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.humanDecision.kind, 'exception');

  // workflow: コード必須、otherは補足必須
  r = await call('POST', `/decisions/${d1.decisionId}/human-decision`,
    { result: { approved: true, approver: 'manager' }, kind: 'workflow', actor: 'manager-a' });
  assert.equal(r.status, 400);
  r = await call('POST', `/decisions/${d1.decisionId}/human-decision`,
    { result: { approved: true, approver: 'manager' }, kind: 'workflow', reasonCode: 'other', actor: 'manager-a' });
  assert.equal(r.status, 400);
  r = await call('POST', `/decisions/${d1.decisionId}/human-decision`, {
    result: { approved: true, approver: 'manager' }, kind: 'workflow',
    reasonCode: 'business-necessity', actor: 'manager-a',
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.humanDecision.kind, 'workflow');

  // routine: 理由なしで通る
  r = await call('POST', '/decisions',
    { ruleSet: 'expense-approval', input: { amount: 3000, category: 'meal' } });
  const dRoutine = r.json;
  r = await call('POST', `/decisions/${dRoutine.decisionId}/human-decision`,
    { result: dRoutine.result, kind: 'routine', actor: 'clerk-a' });
  assert.equal(r.status, 200);
  assert.equal(r.json.humanDecision.kind, 'routine');
  assert.equal(r.json.humanDecision.reasonCode, null);

  // 判断記録は不変: 既に判断済みへの再判断は 409（訂正は新規記録）
  r = await call('POST', `/decisions/${d1.decisionId}/human-decision`,
    { result: { approved: true, approver: 'director' }, kind: 'routine', actor: 'manager-a' });
  assert.equal(r.status, 409);
  // 訂正は例外判断として理由コード＋補足必須。元の記録は履歴に残る
  r = await call('POST', `/decisions/${d1.decisionId}/corrections`,
    { result: { approved: true, approver: 'director' }, actor: 'manager-a' });
  assert.equal(r.status, 400);
  assert.equal(r.json.kind, 'exception');
  r = await call('POST', `/decisions/${d1.decisionId}/corrections`, {
    result: { approved: true, approver: 'director' }, reasonCode: 'data-error',
    reasonNote: '承認者を誤って記録したため訂正', actor: 'manager-a',
  });
  assert.equal(r.status, 200);
  assert.ok(r.json.humanDecision.supersedes);
  r = await call('GET', `/decisions/${d1.decisionId}`);
  assert.equal(r.json.humanDecisionHistory.length, 2);
  assert.equal(r.json.humanDecision.result.approver, 'director');

  // 入力欠損 → undecided/missing-input（記録される）
  r = await call('POST', '/decisions',
    { ruleSet: 'expense-approval', input: { category: 'travel' } });
  assert.equal(r.json.status, 'undecided');
  assert.equal(r.json.statusDetail, 'missing-input');
  assert.ok(r.json.missingFields.includes('amount'));
  const dMissing = r.json;
  r = await call('GET', `/decisions/${dMissing.decisionId}`);
  assert.equal(r.json.statusDetail, 'missing-input');
  assert.equal(r.json.engine.name, 'gorules-zen-engine');
  assert.equal(r.json.input.category, 'travel');
  assert.equal(r.json.ruleVersion, version1);

  // 型不正 → error（記録されない）
  r = await call('POST', '/decisions',
    { ruleSet: 'expense-approval', input: { amount: '12000', category: 'travel' } });
  assert.equal(r.status, 400);
  assert.equal(r.json.status, 'error');

  // 競合: 結果が食い違う複数行ヒット → undecided/conflict
  const conflictRows = [
    ['in:amount', 'in:category', 'out:approved', 'out:approver'],
    ['1万円以上', '（指定なし）', 'true', 'manager'],
    ['（指定なし）', 'travel', 'true', 'director'],
    ['（指定なし）', 'meal', 'true', 'manager'],
  ];
  r = await call('POST', '/rule-sets/expense-conflict/import', {
    excelBase64: xlsxBuffer(conflictRows).toString('base64'),
    allowOverlaps: true, overlapReason: '競合時の未判定挙動を確認するテスト用', actor: 'test',
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  r = await call('POST', '/decisions',
    { ruleSet: 'expense-conflict', input: { amount: 20000, category: 'travel' } });
  assert.equal(r.json.status, 'undecided');
  assert.equal(r.json.statusDetail, 'conflict');
  assert.equal(r.json.candidates.length, 2);
  // 結果が一致する複数行ヒット → decided + alsoMatched
  r = await call('POST', '/decisions',
    { ruleSet: 'expense-conflict', input: { amount: 20000, category: 'meal' } });
  assert.equal(r.json.status, 'decided');
  assert.equal(r.json.result.approver, 'manager');
  assert.equal(r.json.alsoMatched.length, 1);

  // 再現: v2取り込み後も旧版で再現できる
  r = await call('POST', '/rule-sets/expense-approval/import',
    { excelBase64: xlsxBuffer(v2Rows).toString('base64') });
  assert.equal(r.status, 200);
  assert.notEqual(r.json.version, version1);
  r = await call('POST', `/decisions/${d1.decisionId}/replay`);
  assert.equal(r.json.reproduced, true);
  assert.equal(r.json.mode, 'historical');
  assert.equal(r.json.recordedRuleVersion, version1);
  r = await call('POST', `/decisions/${dUndecided.decisionId}/replay`);
  assert.equal(r.json.reproduced, true);
  assert.equal(r.json.replayed.statusDetail, 'no-match');

  // 未判定率: decided 2 / undecided 2 = 0.5
  r = await call('GET', '/stats?ruleSet=expense-approval');
  assert.equal(r.json.total, 4);
  assert.equal(r.json.undecided, 2);
  assert.equal(r.json.undecidedRate, 0.5);
  assert.equal(r.json.undecidedByDetail['no-match'], 1);
  assert.equal(r.json.undecidedByDetail['missing-input'], 1);
  r = await call('GET', `/stats?ruleSet=expense-approval&ruleVersion=${version1}`);
  assert.equal(r.json.total, 4);
  assert.equal(r.json.undecidedRate, 0.5);

  // 記録スキーマ
  r = await call('GET', `/decisions/${dUndecided.decisionId}`);
  assert.ok(r.json.engine.version);
  assert.equal(r.json.humanDecision.reasonCode, 'urgent');
  assert.equal(r.json.humanDecision.kind, 'exception');
  assert.ok('confidence' in r.json && 'proposalId' in r.json);
});
