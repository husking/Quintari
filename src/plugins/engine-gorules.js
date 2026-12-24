// 判定エンジンPlugin: GoRules Zen Engine
// Plugin境界（docs/plugins.md）: エンジンは「判定を実行する」だけ。
// 記録・承認・版管理は本体が持ち、エンジン固有の形（JDM・トレース）は
// このファイルの中に閉じる。エンジンを差し替える場合は、
// evaluate(ruleSet, input) の戻り値の形を守ること:
//   { status:'decided'|'undecided', statusDetail, result?, matchedRule?,
//     alsoMatched?, candidates?, matchedRules? }
// statusDetail は no-match / conflict（missing-input は本体が付ける）。
// decided の場合は matchedRule.ruleId（当たったルール行の特定）が必須。
// 障害時は例外を投げること（本体が Fail Closed で error 記録する）
const { ZenEngine } = require('@gorules/zen-engine');

function createGorulesEngine() {
  const engine = new ZenEngine();
  const cache = new Map(); // "name@version" -> ZenDecision（collect版）

  function getDecision(ruleSet) {
    const key = `${ruleSet.name}@${ruleSet.version}`;
    if (!cache.has(key)) {
      // 競合を隠さないため、全行評価（collect）で評価する。
      // first-matchにすると、重なった行の食い違いが黙って消えてしまう
      const jdm = JSON.parse(JSON.stringify(ruleSet.jdm));
      for (const node of jdm.nodes) {
        if (node.type === 'decisionTableNode') node.content.hitPolicy = 'collect';
      }
      cache.set(key, engine.createDecision(jdm));
    }
    return cache.get(key);
  }

  return {
    kind: 'engine',
    name: 'gorules-zen-engine',
    version: require('@gorules/zen-engine/package.json').version,

    // 取り込み前に「エンジンで読める形か」を検証する（読めなければ例外）
    validate(ruleSetDraft) {
      engine.createDecision(ruleSetDraft.jdm);
    },

    async evaluate(ruleSet, input) {
      const decision = getDecision(ruleSet);
      let r;
      try {
        r = await decision.evaluate(input, { trace: true });
      } catch (e) {
        // Fail Closed（レビュー反映）: エンジン障害を勝手に decided/undecided にしない。
        // 例外を投げ、本体が error として記録する。未判定キューにも入れない
        // （人間判断でごまかす対象ではなく、障害として扱うため）
        throw new Error(`エンジン評価に失敗: ${String((e && e.message) || e)}`);
      }
      const results = Array.isArray(r.result) ? r.result : (r.result ? [r.result] : []);
      const traceData = (r.trace && r.trace.table && r.trace.table.traceData) || [];
      const matched = traceData.map((t) => {
        const meta = ruleSet.ruleMeta[t.index] || {};
        return { ruleId: (t.rule && t.rule._id) || meta.ruleId, excelRow: meta.excelRow, index: t.index };
      });
      if (results.length === 0) {
        return { status: 'undecided', statusDetail: 'no-match' };
      }
      // 結果が一致する複数行ヒットは競合にしない。食い違う場合のみ conflict。
      // 一致判定では reason（説明文）を除く（core/analysis.js と同じ約束）
      const resultKey = (x) => {
        const { reason, ...rest } = x || {};
        return JSON.stringify(rest);
      };
      const distinct = [...new Map(results.map((x) => [resultKey(x), x])).values()];
      if (distinct.length > 1) {
        return { status: 'undecided', statusDetail: 'conflict', candidates: distinct, matchedRules: matched };
      }
      return {
        status: 'decided', statusDetail: null,
        result: distinct[0],
        matchedRule: matched[0] || null,
        alsoMatched: matched.length > 1 ? matched.slice(1) : null,
      };
    },
  };
}

module.exports = { createGorulesEngine };
