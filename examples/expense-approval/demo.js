// 実走確認: サーバーを起動した状態で実行する
//   node src/index.js            （別ターミナル）
//   node examples/expense-approval/demo.js
// 経費承認の例で、判定3値・未判定キュー・人間判断・提案・通知フィードを通す
const { v1Rows, v2Rows, xlsxBuffer } = require('./rules');
const BASE = process.env.BASE || 'http://127.0.0.1:3939';

async function call(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = text; }
  console.log(`\n=== ${method} ${path} -> ${res.status}`);
  if (body && !body.excelBase64) console.log('request:', JSON.stringify(body));
  console.log(typeof json === 'string' ? json : JSON.stringify(json, null, 1));
  return json;
}

(async () => {
  // 1. Excel取り込み（初版）。穴（equipment等）は警告として返り、取り込みは通る
  await call('POST', '/rule-sets/expense-approval/import',
    { excelBase64: xlsxBuffer(v1Rows).toString('base64'), actor: 'demo' });
  await call('GET', '/rule-sets/expense-approval');

  // 2. 当たる入力 → decided
  const d1 = await call('POST', '/decisions',
    { ruleSet: 'expense-approval', input: { amount: 12000, category: 'travel' } });
  await call('POST', '/decisions',
    { ruleSet: 'expense-approval', input: { amount: 3000, category: 'meal' } });

  // 3. 当たらない入力 → undecided（1万〜5万の equipment はルールに無い＝穴）
  const d3 = await call('POST', '/decisions',
    { ruleSet: 'expense-approval', input: { amount: 30000, category: 'equipment' } });
  await call('POST', '/decisions',
    { ruleSet: 'expense-approval', input: { amount: 30000, category: 'equipment' } });

  // 4. 未判定キュー: 似た未判定がグループで見える
  const queue = await call('GET', '/undecided?ruleSet=expense-approval');
  const group = queue.groups && queue.groups[0];

  // 5. 人間判断: 理由なし → エラー。理由コード＋補足あり → グループまとめて記録
  if (group) {
    await call('POST', `/undecided/groups/${group.groupId}/human-decision`, {
      ruleSet: 'expense-approval',
      result: { approved: true, approver: 'director' }, actor: 'demo',
      decisionIds: group.openDecisionIds,
    });
    await call('POST', `/undecided/groups/${group.groupId}/human-decision`, {
      ruleSet: 'expense-approval',
      result: { approved: true, approver: 'director' },
      reasonCode: 'policy-gap', reasonNote: '機材費の行が表に無いため、部長承認で対応する', actor: 'demo',
      decisionIds: group.openDecisionIds,
    });
  }

  // 6. 型不正 → error（記録されない）。入力欠損 → undecided/missing-input（記録される）
  await call('POST', '/decisions',
    { ruleSet: 'expense-approval', input: { amount: '12000', category: 'travel' } });
  await call('POST', '/decisions',
    { ruleSet: 'expense-approval', input: { category: 'travel' } });

  // 7. 提案の下書き生成（自動反映はされない。人間承認＋取り込み紐づけが要る）
  await call('POST', '/rule-sets/expense-approval/proposals/generate', { actor: 'demo' });
  await call('GET', '/rule-sets/expense-approval/proposals/schedule');

  // 8. 通知出口: RSSフィード（業務側が取得して自前の画面に出す想定）
  await call('GET', '/notifications/feed.xml?ruleSet=expense-approval');

  // 9. Excelを変えて取り込み → 新しい版。古い判定は旧版に紐づいたまま再現できる
  await call('POST', '/rule-sets/expense-approval/import',
    { excelBase64: xlsxBuffer(v2Rows).toString('base64'), actor: 'demo' });
  await call('POST', `/decisions/${d1.decisionId}/replay`);
  await call('GET', '/stats?ruleSet=expense-approval');
  await call('GET', '/audit?ruleSet=expense-approval');
})();
