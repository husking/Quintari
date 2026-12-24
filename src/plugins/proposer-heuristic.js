// AI提案Plugin（同梱の簡易版）: 履歴からルール改善の「提案の下書き」を作る
// Plugin境界（docs/plugins.md）: 提案はできても、承認・反映はできない。
// ここが返すのは下書きだけで、本体が proposed 状態の提案レコードとして記録し、
// 人間が承認し、取り込みに紐づけて初めてルールに反映される。自動反映はしない。
//
// 同梱版は外部AIを呼ばない決定的な集計（未判定グループ＋人間判断の理由コード）。
// 本物のAIに差し替える場合は propose(context) の形を守ること:
//   context: { ruleSet, groups（未判定グループ）, decisions（根拠にできる判定） }
//   戻り値:  [{ title, change, rationale, evidenceDecisionIds }]
// 根拠の判定IDが空の提案は本体が受け付けない（根拠のない提案を作らないため）。

function createHeuristicProposer() {
  return {
    kind: 'proposer',
    name: 'heuristic-proposer',
    version: '0.1.0',

    propose({ ruleSet, groups, decisions }) {
      const byId = new Map(decisions.map((d) => [d.id, d]));
      const drafts = [];
      for (const group of groups) {
        // 人間判断が付いた未判定が根拠になる。判断なしの山だけでは
        // 「どう直すべきか」が分からないため、提案にしない
        const judged = group.decisionIds
          .map((id) => byId.get(id))
          .filter((d) => d && d.humanDecision);
        if (judged.length === 0) continue;
        const reasonCodes = {};
        const results = {};
        for (const d of judged) {
          const code = d.humanDecision.reasonCode || '(none)';
          reasonCodes[code] = (reasonCodes[code] || 0) + 1;
          const key = JSON.stringify(d.humanDecision.result);
          results[key] = (results[key] || 0) + 1;
        }
        const topResult = Object.entries(results).sort((a, b) => b[1] - a[1])[0];
        const keyText = Object.entries(group.key)
          .filter(([k]) => k !== 'statusDetail')
          .map(([k, v]) => `${k}=${Array.isArray(v) ? v.join(',') : v}`)
          .join(' / ') || group.key.statusDetail;
        drafts.push({
          title: `未判定グループ（${keyText}）へのルール追加の検討`,
          change: {
            type: 'add-or-amend-rule',
            groupKey: group.key,
            suggestedResult: JSON.parse(topResult[0]),
            note: '具体的な条件の書き方は人間が決めること。この提案は根拠の提示まで',
          },
          rationale: `同じ形の未判定が${group.count}件（うち人間判断済み${judged.length}件）。`
            + `理由コード内訳: ${JSON.stringify(reasonCodes)}。`
            + `人間判断の結果は ${topResult[0]} が最多（${topResult[1]}件）`,
          evidenceDecisionIds: judged.map((d) => d.id),
        });
      }
      return drafts;
    },
  };
}

module.exports = { createHeuristicProposer };
