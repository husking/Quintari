// 未判定キューのグループ化（決定 2026-12-17 / 2026-12-21、レビュー反映 2026-12-24）
// - 似た未判定をまとめて見せる。開くと個別案件が出る
// - まとめて判断も、1件ずつ判断もできる（api/server.js）
// - 狙いは「ルールを1つ足せば何件減るか」を見えるようにすること
//
// グルーピングは v0.1 では完全一致までに留める（他のAIレビュー 2026-12-24）:
//   同じルールセット・同じ未判定の内訳（statusDetail）・入力が完全一致するものだけ。
//   「金額が近い」「カテゴリが同じ」といった類似グルーピングは、
//   事情の違う案件をまとめて誤承認するリスクがあるため v0.2 以降の検討とする。
// 画面の見せ方は業務側が考える（決定 2026-12-22）ので、ここはデータだけ返す。

function canonicalInput(input) {
  const sorted = {};
  for (const key of Object.keys(input || {}).sort()) sorted[key] = input[key];
  return sorted;
}

function groupKey(decision) {
  return { statusDetail: decision.statusDetail || null, input: canonicalInput(decision.input) };
}

// groupId はキーから決定的に作る。DBにグループ表を持たないため、
// 判定が増えても同じ入力の未判定は同じIDになる（画面側がURLに持てる）
function groupIdFor(key) {
  return Buffer.from(JSON.stringify(key), 'utf8').toString('base64url');
}
function keyFromGroupId(groupId) {
  try {
    return JSON.parse(Buffer.from(String(groupId), 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

function ageDays(iso, now) {
  return Math.max(0, Math.floor((now - new Date(iso).getTime()) / 86400000));
}

function groupDecisions(decisions, now = new Date()) {
  const groups = new Map();
  for (const d of decisions) {
    const key = groupKey(d);
    const id = groupIdFor(key);
    if (!groups.has(id)) {
      groups.set(id, {
        groupId: id, key, count: 0, openCount: 0,
        decisionIds: [], openDecisionIds: [],
        oldestAt: d.createdAt, newestAt: d.createdAt,
      });
    }
    const g = groups.get(id);
    g.count += 1;
    if (!d.humanDecision) { g.openCount += 1; g.openDecisionIds.push(d.id); }
    g.decisionIds.push(d.id);
    if (d.createdAt < g.oldestAt) g.oldestAt = d.createdAt;
    if (d.createdAt > g.newestAt) g.newestAt = d.createdAt;
  }
  const list = [...groups.values()];
  for (const g of list) {
    // 滞留日数: 最も古い未処理が何日たまっているか（流量制御の最低限）
    g.oldestOpenAgeDays = g.openCount > 0 ? ageDays(g.oldestAt, now) : null;
  }
  // 件数の多い順（ルールを足したときの効き目が大きい順）。同数なら古い順
  return list.sort((a, b) =>
    b.openCount - a.openCount || b.count - a.count || a.oldestAt.localeCompare(b.oldestAt));
}

// キュー全体の滞留サマリ（未処理の件数と滞留日数の分布）
function agingSummary(decisions, now = new Date()) {
  const open = decisions.filter((d) => !d.humanDecision);
  const buckets = { '0d': 0, '1-6d': 0, '7-29d': 0, '30d+': 0 };
  let oldest = null;
  for (const d of open) {
    const days = ageDays(d.createdAt, now);
    if (days === 0) buckets['0d'] += 1;
    else if (days < 7) buckets['1-6d'] += 1;
    else if (days < 30) buckets['7-29d'] += 1;
    else buckets['30d+'] += 1;
    if (oldest === null || d.createdAt < oldest) oldest = d.createdAt;
  }
  return {
    openCount: open.length,
    oldestOpenAt: oldest,
    oldestOpenAgeDays: oldest ? ageDays(oldest, now) : null,
    buckets,
  };
}

module.exports = { groupKey, groupIdFor, keyFromGroupId, groupDecisions, agingSummary, canonicalInput };
