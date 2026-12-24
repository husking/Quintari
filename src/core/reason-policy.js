// 理由の残し方（決定 2026-12-13 / 2026-12-17）
// 判断の種類で理由の必須度が変わる:
//   exception（未判定への判断・ルール結果の上書き）= 理由コード＋補足が必須
//   workflow（通常の承認フロー）                  = 理由コード必須・補足任意
//   routine（定型操作。理由なしがありうるもの）    = どちらも任意
// 種類は文脈から自動判定し、申告で緩めることはできない。
// 理由コードは後で集計でき、AIがルール候補を作る材料にもなる形で残す。
// コードの初期セットを増やす場合は、既存記録の集計が割れないよう
// 追加だけにすること（改名・削除はしない）。

const REASON_CODES = [
  'urgent', 'business-necessity', 'policy-gap', 'policy-outdated',
  'data-error', 'customer-request', 'cost-saving', 'other',
];

const DEFAULT_REASON_POLICY = {
  exception: { reasonCode: 'required', reasonNote: 'required' },
  workflow: { reasonCode: 'required', reasonNote: 'optional' },
  routine: { reasonCode: 'optional', reasonNote: 'optional' },
};

// 人間判断1件を検証する。通れば { kind, reasonCode, reasonNote }、
// 駄目なら { error, kind } を返す。1件判断・グループ一括判断の両方から使う
// （一括でも必須度は緩めない。まとめて処理できるのは手間だけで、理由は同じく要る）
function validateHumanDecision(decision, body, reasonPolicy) {
  const policy = { ...DEFAULT_REASON_POLICY, ...(reasonPolicy || {}) };
  // 上書き判定: ルール由来の reason を除いた結果と食い違う場合を上書きとみなす
  const { reason: _ruleReason, ...recordedResult } = decision.result || {};
  const isOverride = decision.status === 'decided'
    && JSON.stringify(body.result) !== JSON.stringify(recordedResult);
  let kind = body.kind || 'workflow';
  if (decision.status === 'undecided' || isOverride) kind = 'exception';
  if (!policy[kind]) {
    return { error: `kind "${kind}" は不正です（exception / workflow / routine）`, kind };
  }
  // 空文字・空白のみの理由は「書いた」ことにならない（API直叩きでも拒否する）
  const reasonCode = typeof body.reasonCode === 'string' && body.reasonCode.trim() !== ''
    ? body.reasonCode.trim() : null;
  const rawNote = body.reasonNote || body.reason || null; // 旧形式 reason は補足として受ける
  const reasonNote = typeof rawNote === 'string' && rawNote.trim() !== '' ? rawNote : null;
  if (reasonCode && !REASON_CODES.includes(reasonCode)) {
    return {
      error: `reasonCode "${reasonCode}" は初期セットにありません（${REASON_CODES.join(' / ')}）`,
      kind,
    };
  }
  const req = policy[kind];
  if (req.reasonCode === 'required' && !reasonCode) {
    return { error: `理由コード（reasonCode）は必須です（判断の種類: ${kind}）`, kind };
  }
  if ((req.reasonNote === 'required' || reasonCode === 'other') && !reasonNote) {
    return {
      error: reasonCode === 'other'
        ? '理由コード other の場合は補足（reasonNote）が必須です'
        : `理由の補足（reasonNote）は必須です（判断の種類: ${kind}）`,
      kind,
    };
  }
  return { kind, reasonCode, reasonNote };
}

module.exports = { REASON_CODES, DEFAULT_REASON_POLICY, validateHumanDecision };
