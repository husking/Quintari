// ルールセット設定とAI提案の棚卸し頻度（決定 2026-12-18）
// - 棚卸し・提案の頻度は初期設定で選べる（週1 / 月1 / 3か月に1回 / 手動）
// - 緊急性のあるものは頻度設定と別に、その場で人間が判断できる
//   （未判定への人間判断はいつでも可能。頻度が縛るのは「提案の棚卸し」だけ）
// - 同じ未判定の蓄積が多いものは、棚卸しで優先候補として上に置く
//   （core/undecided.js のグループ並び順が件数順なのはこのため）
//
// 既定を monthly にした理由: 決定は「業務に合わせて選べる」ことが核で、
// 既定値そのものは未決定。週1は通知が多く、3か月は溜まりすぎるため中間を置いた。
// 変える場合はここだけ見る。

const PROPOSAL_FREQUENCIES = {
  weekly: { days: 7, label: '週1回' },
  monthly: { days: 30, label: '月1回' },
  quarterly: { days: 90, label: '3か月に1回' },
  manual: { days: null, label: '手動（棚卸しは人間が起こす）' },
};

const DEFAULT_SETTINGS = { proposalFrequency: 'monthly' };

function normalizeSettings(input) {
  const settings = { ...DEFAULT_SETTINGS, ...(input || {}) };
  if (!PROPOSAL_FREQUENCIES[settings.proposalFrequency]) {
    return {
      error: `proposalFrequency は ${Object.keys(PROPOSAL_FREQUENCIES).join(' / ')} のいずれかです`,
    };
  }
  return { settings: { proposalFrequency: settings.proposalFrequency } };
}

// 次回棚卸しの目安。前回棚卸し（最後の提案作成、無ければ設定更新）から数える。
// manual の場合は due を出さず、人間が起こす形であることを返す
function proposalSchedule(settings, lastProposalAt, now = new Date()) {
  const freq = PROPOSAL_FREQUENCIES[settings.proposalFrequency];
  if (freq.days === null) {
    return { frequency: settings.proposalFrequency, label: freq.label, nextDueAt: null, due: false, manual: true };
  }
  const base = lastProposalAt ? new Date(lastProposalAt) : now;
  const nextDue = new Date(base.getTime() + freq.days * 24 * 60 * 60 * 1000);
  return {
    frequency: settings.proposalFrequency, label: freq.label,
    lastProposalAt: lastProposalAt || null,
    nextDueAt: nextDue.toISOString(),
    due: now >= nextDue,
    manual: false,
  };
}

module.exports = { PROPOSAL_FREQUENCIES, DEFAULT_SETTINGS, normalizeSettings, proposalSchedule };
