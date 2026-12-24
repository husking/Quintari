// v0.1 で実装した決定事項の確認
// - 未判定キューのグループ化（まとめて/1件ずつ/除外）
// - 重なりで取り込みを止める・穴は警告して通す
// - AI提案頻度の設定と提案取り込み（自動反映なし）
// - RSS/メッセージ通知の出口（生成まで）
// - 監査ログ、認証トークン、入力検証
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { v1Rows, guideRows, xlsxBuffer } = require('../examples/expense-approval/rules');
const { analyzeRules } = require('../src/core/analysis');
const { startTestServer } = require('./helpers');

let ctx;
before(async () => {
  ctx = await startTestServer();
  const r = await ctx.call('POST', '/rule-sets/expense/import',
    { excelBase64: xlsxBuffer(guideRows).toString('base64'), actor: 'test' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  // 穴の警告が返ること（書籍費など表に無いカテゴリ）
  assert.ok(r.json.warnings.some((w) => w.type === 'hole'), JSON.stringify(r.json.warnings));
});
after(async () => { await ctx.close(); });

test('重なりは既定で取り込みを止め、理由付き許可でのみ通る', async () => {
  const overlapRows = [
    ['in:amount', 'in:category', 'out:approver'],
    ['1万円以上', '（指定なし）', '課長承認'],
    ['（指定なし）', '交通費', '部長承認'],
  ];
  let r = await ctx.call('POST', '/rule-sets/overlap-test/import',
    { excelBase64: xlsxBuffer(overlapRows).toString('base64') });
  assert.equal(r.status, 400);
  assert.equal(r.json.overlaps.length, 1);
  assert.deepEqual(r.json.overlaps[0].excelRows, [2, 3]);

  // 許可だけでは駄目で、理由が必須
  r = await ctx.call('POST', '/rule-sets/overlap-test/import', {
    excelBase64: xlsxBuffer(overlapRows).toString('base64'), allowOverlaps: true,
  });
  assert.equal(r.status, 400);

  r = await ctx.call('POST', '/rule-sets/overlap-test/import', {
    excelBase64: xlsxBuffer(overlapRows).toString('base64'),
    allowOverlaps: true, overlapReason: '交通費は金額によらず部長承認とする例外運用のため',
    actor: 'test',
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.overlaps.length, 1);

  // 許可の理由が監査に残る
  r = await ctx.call('GET', '/audit?ruleSet=overlap-test');
  const imported = r.json.audit.find((a) => a.event === 'rule-set-imported');
  assert.ok(imported.detail.overlapReason.includes('例外運用'));
});

test('結果が同じ重なりは止めない（分析単体）', () => {
  const rules = [
    { ruleId: 'a', excelRow: 2, conditions: { amount: { type: 'interval', min: 10000, minInclusive: true, max: null, maxInclusive: true }, category: { type: 'any' } }, outputs: { approver: '課長承認', reason: 'x' } },
    { ruleId: 'b', excelRow: 3, conditions: { amount: { type: 'any' }, category: { type: 'set', values: ['交通費'] } }, outputs: { approver: '課長承認', reason: 'y' } },
  ];
  const a = analyzeRules(rules, { amount: 'number', category: 'string' });
  assert.equal(a.overlaps.length, 0);
  assert.equal(a.sameResultOverlaps.length, 1);
});

test('未判定キュー: 完全一致グループ・対象固定の一括判断・二重防止', async () => {
  // 完全一致の未判定を3件（同じ入力）、金額違いは別グループになる
  for (let i = 0; i < 3; i++) {
    const d = await ctx.call('POST', '/decisions',
      { ruleSet: 'expense', input: { amount: 30000, category: '書籍費' } });
    assert.equal(d.json.status, 'undecided');
  }
  await ctx.call('POST', '/decisions',
    { ruleSet: 'expense', input: { amount: 45000, category: '書籍費' } });
  await ctx.call('POST', '/decisions',
    { ruleSet: 'expense', input: { amount: 12000, category: '研修費' } });

  let r = await ctx.call('GET', '/undecided?ruleSet=expense');
  assert.equal(r.status, 200);
  const bookGroup = r.json.groups.find(
    (g) => g.key.input.category === '書籍費' && g.key.input.amount === 30000);
  assert.ok(bookGroup, JSON.stringify(r.json.groups));
  assert.equal(bookGroup.count, 3);
  assert.equal(bookGroup.openCount, 3);
  assert.equal(r.json.groups[0].groupId, bookGroup.groupId);
  assert.equal(r.json.aging.openCount, 5);
  assert.ok('oldestOpenAgeDays' in r.json.aging);

  // グループを開くと個別案件が出る
  r = await ctx.call('GET', `/undecided/groups/${bookGroup.groupId}?ruleSet=expense`);
  assert.equal(r.json.decisions.length, 3);

  // 対象IDなしの一括判断は止まる（対象固定）
  r = await ctx.call('POST', `/undecided/groups/${bookGroup.groupId}/human-decision`, {
    ruleSet: 'expense', result: { approver: '課長承認' },
    reasonCode: 'policy-gap', reasonNote: '書籍費は消耗品費に準じる', actor: 'test',
  });
  assert.equal(r.status, 400);

  // 理由なしの一括判断は止まる（必須度は緩めない）
  r = await ctx.call('POST', `/undecided/groups/${bookGroup.groupId}/human-decision`, {
    ruleSet: 'expense', result: { approver: '課長承認' }, actor: 'test',
    decisionIds: bookGroup.openDecisionIds,
  });
  assert.equal(r.status, 400);

  // 対象を固定してまとめて判断（共通理由＋個別補足）
  const [firstId, ...restIds] = bookGroup.openDecisionIds;
  r = await ctx.call('POST', `/undecided/groups/${bookGroup.groupId}/human-decision`, {
    ruleSet: 'expense', result: { approver: '課長承認' },
    reasonCode: 'policy-gap', reasonNote: '書籍費は消耗品費に準じる',
    actor: 'test', decisionIds: restIds,
    perDecisionNotes: { [restIds[0]]: 'この件は領収書確認済み' },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.appliedDecisionIds.length, 2);
  const judged = await ctx.call('GET', `/decisions/${restIds[0]}`);
  assert.match(judged.json.humanDecision.reasonNote, /領収書確認済み/);

  // 同じ対象への再送は二重処理にならず 409
  r = await ctx.call('POST', `/undecided/groups/${bookGroup.groupId}/human-decision`, {
    ruleSet: 'expense', result: { approver: '課長承認' },
    reasonCode: 'policy-gap', reasonNote: '再送', actor: 'test', decisionIds: restIds,
  });
  assert.equal(r.status, 409);

  // 外した1件は個別に判断できる
  r = await ctx.call('POST', `/decisions/${firstId}/human-decision`, {
    result: { approver: '上長承認で可' }, reasonCode: 'urgent',
    reasonNote: 'この1件だけ急ぎのため', actor: 'test',
  });
  assert.equal(r.status, 200);
});

test('AI提案: 生成しても自動反映されず、承認＋取り込みで初めて反映', async () => {
  // 書籍費グループには人間判断済みの根拠があるので提案の下書きができる
  let r = await ctx.call('POST', '/rule-sets/expense/proposals/generate', { actor: 'test' });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.ok(r.json.proposals.length >= 1);
  const proposal = r.json.proposals[0];
  assert.equal(proposal.status, 'proposed');
  assert.equal(proposal.source, 'ai');
  assert.ok(proposal.evidenceDecisionIds.length >= 1);

  // 承認前の提案を紐づけた取り込みは止まる
  r = await ctx.call('POST', '/rule-sets/expense/import', {
    excelBase64: xlsxBuffer(guideRows).toString('base64'),
    proposalIds: [proposal.id],
  });
  assert.equal(r.status, 400);
  assert.equal(r.json.proposalStatus, 'proposed');

  // 根拠を見ずには承認できない
  r = await ctx.call('POST', `/proposals/${proposal.id}/approve`,
    { actor: '承認者', note: '根拠を確認した' });
  assert.equal(r.status, 400);
  assert.ok(r.json.evidence.evidenceCount >= 1);
  // 根拠（件数・replay差分）を確認してから承認する
  const ev = await ctx.call('GET', `/proposals/${proposal.id}/evidence`);
  assert.equal(ev.status, 200);
  assert.ok(ev.json.evidenceDigest);
  assert.equal(ev.json.versionConflict, false);
  r = await ctx.call('POST', `/proposals/${proposal.id}/approve`,
    { actor: '承認者', note: '根拠を確認した', evidenceDigest: ev.json.evidenceDigest });
  assert.equal(r.status, 200);
  assert.equal(r.json.status, 'approved');
  r = await ctx.call('POST', '/rule-sets/expense/import', {
    excelBase64: xlsxBuffer(guideRows).toString('base64'),
    proposalIds: [proposal.id], actor: 'test',
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(r.json.appliedProposalIds, [proposal.id]);
  r = await ctx.call('GET', `/proposals/${proposal.id}`);
  assert.equal(r.json.status, 'applied');
  assert.ok(r.json.appliedVersion);
});

test('提案の取り込み: 根拠なしは受け付けない', async () => {
  const r = await ctx.call('POST', '/proposals', {
    ruleSet: 'expense', title: '根拠なし提案', change: { type: 'x' },
    evidenceDecisionIds: [], source: 'ai', createdBy: 'some-ai',
  });
  assert.equal(r.status, 400);
});

test('AI提案頻度の設定と棚卸し予定', async () => {
  let r = await ctx.call('GET', '/rule-sets/expense/settings');
  assert.equal(r.json.settings.proposalFrequency, 'monthly'); // 既定
  r = await ctx.call('PUT', '/rule-sets/expense/settings',
    { proposalFrequency: 'weekly', actor: 'test' });
  assert.equal(r.status, 200);
  assert.equal(r.json.settings.proposalFrequency, 'weekly');
  r = await ctx.call('PUT', '/rule-sets/expense/settings',
    { proposalFrequency: 'daily', actor: 'test' });
  assert.equal(r.status, 400);
  r = await ctx.call('GET', '/rule-sets/expense/proposals/schedule');
  assert.equal(r.json.schedule.frequency, 'weekly');
  assert.ok(r.json.schedule.nextDueAt);
  assert.ok(Array.isArray(r.json.priorityGroups));
});

test('通知出口: RSSとメッセージ形式（実送信なし）', async () => {
  let r = await ctx.call('GET', '/notifications/feed.xml?ruleSet=expense');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /rss\+xml/);
  assert.match(r.text, /<rss version="2.0">/);
  assert.match(r.text, /未判定|承認待ち|ルール版/);
  r = await ctx.call('GET', '/notifications/messages?ruleSet=expense');
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.json.messages));
  assert.ok(r.json.messages.length >= 1);
  assert.ok(r.json.messages[0].text.includes('\n'));
});

test('監査ログに出来事が残る', async () => {
  const r = await ctx.call('GET', '/audit?ruleSet=expense');
  const events = r.json.audit.map((a) => a.event);
  for (const e of ['rule-set-imported', 'group-human-decision', 'proposals-generated',
    'proposal-approved', 'settings-updated']) {
    assert.ok(events.includes(e), `missing ${e}: ${events.join(',')}`);
  }
});

test('入力検証: ルールセット名・不正JSON相当・未登録', async () => {
  let r = await ctx.call('POST', '/rule-sets/..%2Fevil/import',
    { excelBase64: xlsxBuffer(v1Rows).toString('base64') });
  assert.equal(r.status, 400);
  r = await ctx.call('POST', '/decisions',
    { ruleSet: 'no-such', input: { amount: 1, category: 'x' } });
  assert.equal(r.status, 400);
  r = await ctx.call('GET', '/undecided');
  assert.equal(r.status, 400);
});

test('認証トークン設定時はBearer必須', async () => {
  const secured = await startTestServer({ apiToken: 'test-token' });
  try {
    let r = await secured.call('GET', '/stats?ruleSet=expense');
    assert.equal(r.status, 401);
    r = await secured.call('GET', '/stats?ruleSet=expense', null,
      { Authorization: 'Bearer test-token' });
    assert.equal(r.status, 200);
    r = await secured.call('GET', '/health');
    assert.equal(r.status, 200); // health は認証なし（死活確認用）
  } finally {
    await secured.close();
  }
});
