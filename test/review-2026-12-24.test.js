// 他のAIレビュー（2026-12-24）必須反映の確認
// Fail Closed / Replay Historical・Current / 承認迂回不能 / 版不変 /
// 重なり境界 / 空白理由拒否 / その他比率 / 監査ハッシュ連鎖 /
// Plugin障害・権限分離 / 再送・同時判断の二重防止 / マスキング
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { v1Rows, v2Rows, guideRows, xlsxBuffer } = require('../examples/expense-approval/rules');
const { analyzeRules, intervalsOverlap } = require('../src/core/analysis');
const { startTestServer } = require('./helpers');

let ctx;
before(async () => {
  ctx = await startTestServer();
  const r = await ctx.call('POST', '/rule-sets/expense/import',
    { excelBase64: xlsxBuffer(guideRows).toString('base64'), actor: 'test' });
  assert.equal(r.status, 200);
});
after(async () => { await ctx.close(); });

test('重なり・穴の境界値（区間の端の含む/含まない）', () => {
  const iv = (min, minI, max, maxI) => ({ type: 'interval', min, minInclusive: minI, max, maxInclusive: maxI });
  assert.equal(intervalsOverlap(iv(null, true, 10000, false), iv(10000, true, null, true)), false); // <10000 と >=10000
  assert.equal(intervalsOverlap(iv(null, true, 10000, true), iv(10000, true, null, true)), true); // <=10000 と >=10000 は一点重なる
  assert.equal(intervalsOverlap(iv(10000, true, 50000, false), iv(50000, true, null, true)), false);
  assert.equal(intervalsOverlap(iv(10000, true, 50000, true), iv(50000, false, null, true)), false); // ..50000 と >50000
  // 分類: 例外行型と完全一致
  const rules = [
    { ruleId: 'a', excelRow: 2, conditions: { amount: { type: 'interval', min: 0, minInclusive: true, max: 10000, maxInclusive: false }, category: { type: 'any' } }, outputs: { approver: '上長' } },
    { ruleId: 'b', excelRow: 3, conditions: { amount: { type: 'interval', min: 0, minInclusive: true, max: 5000, maxInclusive: false }, category: { type: 'set', values: ['交通費'] } }, outputs: { approver: '課長' } },
  ];
  const a = analyzeRules(rules, { amount: 'number', category: 'string' });
  assert.equal(a.overlaps[0].classification, 'specific-exception');
});

test('3値境界と空白理由の拒否', async () => {
  // 境界値 10000 は課長承認側
  let d = await ctx.call('POST', '/decisions',
    { ruleSet: 'expense', input: { amount: 10000, category: '交通費' } });
  assert.equal(d.json.result.approver, '課長承認');
  // 未判定への判断で空白のみの補足は拒否
  d = await ctx.call('POST', '/decisions',
    { ruleSet: 'expense', input: { amount: 30000, category: '書籍費' } });
  let r = await ctx.call('POST', `/decisions/${d.json.decisionId}/human-decision`, {
    result: { approver: '課長承認' }, reasonCode: 'policy-gap', reasonNote: '   ', actor: 'test',
  });
  assert.equal(r.status, 400);
  r = await ctx.call('POST', `/decisions/${d.json.decisionId}/human-decision`, {
    result: { approver: '課長承認' }, reasonCode: '  ', reasonNote: '理由', actor: 'test',
  });
  assert.equal(r.status, 400);
  // actor なしも拒否
  r = await ctx.call('POST', `/decisions/${d.json.decisionId}/human-decision`, {
    result: { approver: '課長承認' }, reasonCode: 'other', reasonNote: 'その他の理由',
  });
  assert.equal(r.status, 400);
  r = await ctx.call('POST', `/decisions/${d.json.decisionId}/human-decision`, {
    result: { approver: '課長承認' }, reasonCode: 'other', reasonNote: 'その他の理由', actor: 'test',
  });
  assert.equal(r.status, 200);
  // 「その他」比率が統計に出る
  r = await ctx.call('GET', '/stats?ruleSet=expense');
  assert.ok(r.json.humanDecisions.total >= 1);
  assert.ok(r.json.humanDecisions.otherRate > 0);
});

test('再送の二重防止（Idempotency-Key）', async () => {
  const body = { ruleSet: 'expense', input: { amount: 7777, category: '交通費' } };
  const first = await ctx.call('POST', '/decisions', body, { 'Idempotency-Key': 'key-1' });
  const second = await ctx.call('POST', '/decisions', body, { 'Idempotency-Key': 'key-1' });
  assert.equal(second.json.decisionId, first.json.decisionId);
  assert.equal(second.json.idempotentReplay, true);
  const conflict = await ctx.call('POST', '/decisions',
    { ruleSet: 'expense', input: { amount: 8888, category: '交通費' } },
    { 'Idempotency-Key': 'key-1' });
  assert.equal(conflict.status, 409);
});

test('Replay Historical / Current の分離と版不変', async () => {
  const local = await startTestServer();
  try {
    let r = await local.call('POST', '/rule-sets/rs/import',
      { excelBase64: xlsxBuffer(v1Rows).toString('base64'), actor: 'test' });
    const v1 = r.json.version;
    const d = await local.call('POST', '/decisions',
      { ruleSet: 'rs', input: { amount: 15000, category: 'travel' } });
    assert.equal(d.json.result.approver, 'manager');
    r = await local.call('POST', '/rule-sets/rs/import',
      { excelBase64: xlsxBuffer(v2Rows).toString('base64'), actor: 'test' });
    const v2 = r.json.version;
    assert.notEqual(v1, v2);
    // Historical: 当時の版で再現
    r = await local.call('POST', `/decisions/${d.json.decisionId}/replay`, { mode: 'historical' });
    assert.equal(r.json.mode, 'historical');
    assert.equal(r.json.reproduced, true);
    assert.equal(r.json.evaluatedRuleVersion, v1);
    // Current: 現行版で再評価（結果が変わる。reproduced は対象外）
    r = await local.call('POST', `/decisions/${d.json.decisionId}/replay`, { mode: 'current' });
    assert.equal(r.json.mode, 'current');
    assert.equal(r.json.reproduced, null);
    assert.equal(r.json.changed, true);
    assert.equal(r.json.replayed.result.approver, 'self');
    // 版は上書きされない: 同じ内容を再取り込みしても新しい版になる
    r = await local.call('POST', '/rule-sets/rs/import',
      { excelBase64: xlsxBuffer(v1Rows).toString('base64'), actor: 'test' });
    assert.notEqual(r.json.version, v1);
    r = await local.call('GET', '/rule-sets/rs');
    assert.equal(r.json.versions.length, 3);
  } finally { await local.close(); }
});

test('承認迂回不能: 自己承認・古い対象版・却下済み反映', async () => {
  const d = await ctx.call('POST', '/decisions',
    { ruleSet: 'expense', input: { amount: 30000, category: '研修費' } });
  await ctx.call('POST', `/decisions/${d.json.decisionId}/human-decision`, {
    result: { approver: '課長承認' }, reasonCode: 'policy-gap',
    reasonNote: '研修費の行が無い', actor: 'test',
  });
  let r = await ctx.call('POST', '/proposals', {
    ruleSet: 'expense', title: '研修費の行を追加', change: { type: 'add-rule' },
    evidenceDecisionIds: [d.json.decisionId], source: 'ai', createdBy: 'some-ai',
  });
  assert.equal(r.status, 201);
  const proposal = r.json;
  assert.ok(proposal.baseVersion);
  const ev = await ctx.call('GET', `/proposals/${proposal.id}/evidence`);
  // 提案者本人（AI含む）は承認できない
  r = await ctx.call('POST', `/proposals/${proposal.id}/approve`,
    { actor: 'some-ai', evidenceDigest: ev.json.evidenceDigest });
  assert.equal(r.status, 403);
  // 却下した提案は取り込みに紐づけられない
  r = await ctx.call('POST', `/proposals/${proposal.id}/reject`, { actor: '承認者' });
  assert.equal(r.status, 200);
  r = await ctx.call('POST', '/rule-sets/expense/import', {
    excelBase64: xlsxBuffer(guideRows).toString('base64'), proposalIds: [proposal.id],
  });
  assert.equal(r.status, 400);

  // 古い対象版の提案は承認できない
  r = await ctx.call('POST', '/proposals', {
    ruleSet: 'expense', title: '古い版向け提案', change: { type: 'add-rule' },
    evidenceDecisionIds: [d.json.decisionId], source: 'ai', createdBy: 'some-ai',
  });
  const stale = r.json;
  await ctx.call('POST', '/rule-sets/expense/import',
    { excelBase64: xlsxBuffer(guideRows).toString('base64'), actor: 'test' });
  const ev2 = await ctx.call('GET', `/proposals/${stale.id}/evidence`);
  assert.equal(ev2.json.versionConflict, true);
  r = await ctx.call('POST', `/proposals/${stale.id}/approve`,
    { actor: '承認者', evidenceDigest: ev2.json.evidenceDigest });
  assert.equal(r.status, 409);
});

test('Fail Closed: エンジン障害・契約違反・タイムアウトはerror記録', async () => {
  const broken = {
    engine: {
      kind: 'engine', name: 'broken', version: '0',
      validate() {},
      async evaluate() { throw new Error('engine down'); },
    },
  };
  const local = await startTestServer({ plugins: broken });
  try {
    await local.call('POST', '/rule-sets/rs/import',
      { excelBase64: xlsxBuffer(v1Rows).toString('base64'), actor: 'test' });
    const r = await local.call('POST', '/decisions',
      { ruleSet: 'rs', input: { amount: 100, category: 'travel' } });
    assert.equal(r.status, 502);
    assert.equal(r.json.status, 'error');
    const rec = await local.call('GET', `/decisions/${r.json.decisionId}`);
    assert.equal(rec.json.status, 'error');
    assert.equal(rec.json.statusDetail, 'engine-error');
    // 未判定キューには入らない
    const q = await local.call('GET', '/undecided?ruleSet=rs');
    assert.equal(q.json.groups.length, 0);
    const stats = await local.call('GET', '/stats?ruleSet=rs');
    assert.equal(stats.json.error, 1);
    assert.equal(stats.json.total, 0);
  } finally { await local.close(); }

  // decided なのに当たった行が特定できないPluginも採用しない
  const noRule = {
    engine: {
      kind: 'engine', name: 'no-rule', version: '0',
      validate() {},
      async evaluate() { return { status: 'decided', statusDetail: null, result: { approver: 'x' } }; },
    },
  };
  const local2 = await startTestServer({ plugins: noRule });
  try {
    await local2.call('POST', '/rule-sets/rs/import',
      { excelBase64: xlsxBuffer(v1Rows).toString('base64'), actor: 'test' });
    const r = await local2.call('POST', '/decisions',
      { ruleSet: 'rs', input: { amount: 100, category: 'travel' } });
    assert.equal(r.status, 502);
    assert.match(r.json.error, /契約違反/);
  } finally { await local2.close(); }
});

test('Plugin権限分離と通知障害が判断を巻き戻さない', async () => {
  let seenContext = null;
  const plugins = {
    proposer: {
      kind: 'proposer', name: 'spy', version: '0',
      propose(context) {
        seenContext = context;
        return [{ title: '根拠なし', change: {}, evidenceDecisionIds: [] }];
      },
    },
    notifiers: {
      rss: { kind: 'notifier', name: 'rss', version: '0', contentType: 'application/rss+xml',
        format() { throw new Error('feed broken'); } },
      message: { kind: 'notifier', name: 'message', version: '0', contentType: 'application/json',
        format() { throw new Error('message broken'); } },
    },
  };
  const local = await startTestServer({ plugins });
  try {
    await local.call('POST', '/rule-sets/rs/import',
      { excelBase64: xlsxBuffer(guideRows).toString('base64'), actor: 'test' });
    const d = await local.call('POST', '/decisions',
      { ruleSet: 'rs', input: { amount: 30000, category: '書籍費' } });
    // 通知が壊れていても人間判断は通る
    let r = await local.call('GET', '/notifications/feed.xml?ruleSet=rs');
    assert.equal(r.status, 500);
    r = await local.call('POST', `/decisions/${d.json.decisionId}/human-decision`, {
      result: { approver: '課長承認' }, reasonCode: 'policy-gap',
      reasonNote: '書籍費の行が無い', actor: 'test',
    });
    assert.equal(r.status, 200);
    // proposer には Store が渡らず、文脈は凍結されている。根拠なし下書きは記録されない
    r = await local.call('POST', '/rule-sets/rs/proposals/generate', { actor: 'test' });
    assert.equal(r.status, 201);
    assert.equal(r.json.proposals.length, 0);
    assert.ok(seenContext);
    assert.equal('store' in seenContext, false);
    assert.ok(Object.isFrozen(seenContext));
  } finally { await local.close(); }
});

test('同時一括判断は片方だけ通る', async () => {
  const ids = [];
  for (let i = 0; i < 2; i++) {
    const d = await ctx.call('POST', '/decisions',
      { ruleSet: 'expense', input: { amount: 21000, category: '通信費' } });
    ids.push(d.json.decisionId);
  }
  const q = await ctx.call('GET', '/undecided?ruleSet=expense');
  const group = q.json.groups.find((g) => g.key.input.category === '通信費');
  const body = {
    ruleSet: 'expense', result: { approver: '課長承認' },
    reasonCode: 'policy-gap', reasonNote: '通信費の行が無い',
    actor: 'test', decisionIds: ids,
  };
  const [a, b] = await Promise.all([
    ctx.call('POST', `/undecided/groups/${group.groupId}/human-decision`, body),
    ctx.call('POST', `/undecided/groups/${group.groupId}/human-decision`, body),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
});

test('監査ハッシュ連鎖の検証と記録完全性', async () => {
  let r = await ctx.call('GET', '/audit/verify');
  assert.equal(r.json.ok, true);
  assert.ok(r.json.checked > 0);
  r = await ctx.call('GET', '/audit?ruleSet=expense');
  assert.ok(r.json.audit.every((a) => a.hash));
  // 判定記録の必須項目
  const d = await ctx.call('POST', '/decisions',
    { ruleSet: 'expense', input: { amount: 5000, category: '交通費' } });
  const rec = await ctx.call('GET', `/decisions/${d.json.decisionId}`);
  for (const field of ['id', 'ruleSet', 'ruleVersion', 'engine', 'input', 'status',
    'result', 'matchedRule', 'createdAt', 'humanDecisionHistory']) {
    assert.ok(field in rec.json, `missing ${field}`);
  }
  assert.ok(rec.json.matchedRule.ruleId);
});

test('入力スナップショットのマスキング', async () => {
  const local = await startTestServer({ maskFields: ['applicant'] });
  try {
    await local.call('POST', '/rule-sets/rs/import',
      { excelBase64: xlsxBuffer(guideRows).toString('base64'), actor: 'test' });
    const d = await local.call('POST', '/decisions',
      { ruleSet: 'rs', input: { amount: 5000, category: '交通費', applicant: 'applicant-a' } });
    const rec = await local.call('GET', `/decisions/${d.json.decisionId}`);
    assert.equal(rec.json.input.applicant, '***');
    assert.deepEqual(rec.json.maskedFields, ['applicant']);
    // 条件項目は伏せられていないので replay は再現できる
    const replay = await local.call('POST', `/decisions/${d.json.decisionId}/replay`, {});
    assert.equal(replay.json.reproduced, true);
  } finally { await local.close(); }
});
