// 取り込み時の条件分析: 重なり（overlap）と穴（hole）
// 決定（2026-12-18）: 重なりは「どちらの判断が正しいか説明できなくなる」ため
//   取り込み時に強く知らせ、直すまで先へ進めない寄り。
//   穴は未判定キューが受け皿になるため、知らせるだけ。塞ぎ切るものではない。
//
// ここでいう重なり = 同じ入力に当たる2行があり、結果（reason説明文を除く）が食い違うもの。
// 結果が同じ重なりは判断として一致しているので止めず、情報として返す。
// 意図的な例外行・競合を未判定で受けたい運用のために、取り込み側で
// allowOverlaps + 理由を明示すれば通せる（api/server.js。監査ログに残る）。
// 既定を「止める」にしたのは決定の「直すまで先へ進めない寄り」を守るため。
//
// 分析できない条件式（unknown）は重なりを断定できないので、止めずに警告する。
// 条件の書き方を増やしたら、plugins/excel-importer.js の describeCondition を
// 先に広げること。ここは構造化条件（interval / set / any）だけを見る。

function intervalsOverlap(a, b) {
  // 端が無い側は無限として扱う。境界の含む/含まないまで見る
  const lo = Math.max(a.min === null ? -Infinity : a.min, b.min === null ? -Infinity : b.min);
  const hi = Math.min(a.max === null ? Infinity : a.max, b.max === null ? Infinity : b.max);
  if (lo < hi) return true;
  if (lo > hi) return false;
  // lo === hi の一点だけ重なる可能性がある。両側ともその点を含む場合のみ重なり
  const includes = (iv, v) =>
    (iv.min === null || v > iv.min || (v === iv.min && iv.minInclusive)) &&
    (iv.max === null || v < iv.max || (v === iv.max && iv.maxInclusive));
  return includes(a, lo) && includes(b, lo);
}

function conditionOverlap(a, b) {
  if (a.type === 'any' || b.type === 'any') return 'yes';
  if (a.type === 'unknown' || b.type === 'unknown') return 'unknown';
  if (a.type === 'interval' && b.type === 'interval') {
    return intervalsOverlap(a, b) ? 'yes' : 'no';
  }
  if (a.type === 'set' && b.type === 'set') {
    return a.values.some((v) => b.values.includes(v)) ? 'yes' : 'no';
  }
  return 'unknown';
}

// 結果の一致判定では reason（説明文）を除く。
// 承認者が同じで理由文だけ違う行同士を競合にしない（2026-12-13 閉ループ実走で発見）
function resultKey(outputs) {
  const { reason, ...rest } = outputs || {};
  return JSON.stringify(rest);
}

function analyzeRules(rules, inputSchema) {
  const overlaps = [];       // 結果が食い違う重なり（既定では取り込みを止める）
  const sameResultOverlaps = []; // 結果が同じ重なり（情報のみ）
  const warnings = [];       // 穴・分析不能など、知らせるだけのもの

  for (let i = 0; i < rules.length; i++) {
    for (let j = i + 1; j < rules.length; j++) {
      const a = rules[i];
      const b = rules[j];
      let verdict = 'yes';
      const fields = [];
      for (const field of Object.keys(inputSchema)) {
        const v = conditionOverlap(a.conditions[field], b.conditions[field]);
        if (v === 'no') { verdict = 'no'; break; }
        if (v === 'unknown') verdict = 'unknown';
        else fields.push(field);
      }
      if (verdict === 'no') continue;
      const entry = {
        ruleIds: [a.ruleId, b.ruleId],
        excelRows: [a.excelRow, b.excelRow],
        results: [a.outputs, b.outputs],
        // 重なりの分類（レビュー反映）: 完全一致 / 例外行型（片方が他方を包含）/ 一部重複
        classification: classifyOverlap(a, b, inputSchema),
      };
      if (verdict === 'unknown') {
        warnings.push({
          type: 'overlap-unanalyzable', ...entry,
          message: `${a.excelRow}行目と${b.excelRow}行目は条件式を分析できないため、重なっているか確認できません。実行時に競合すれば未判定（conflict）として記録されます`,
        });
      } else if (resultKey(a.outputs) === resultKey(b.outputs)) {
        sameResultOverlaps.push(entry);
      } else {
        overlaps.push({
          ...entry,
          message: `${a.excelRow}行目と${b.excelRow}行目は同じ入力に当たり、結果が食い違います。どちらが正しいか説明できるよう、条件を分けるか結果をそろえてください`,
        });
      }
    }
  }

  // 穴の警告（知らせるだけ。未判定キューで受ける前提）
  for (const [field, type] of Object.entries(inputSchema)) {
    if (type === 'number') {
      const intervals = rules
        .map((r) => r.conditions[field])
        .filter((c) => c.type === 'interval' || c.type === 'any')
        .map((c) => (c.type === 'any'
          ? { min: null, minInclusive: true, max: null, maxInclusive: true } : c));
      if (intervals.length === 0) continue;
      const hasAny = rules.some((r) => r.conditions[field].type === 'any');
      // 他の列の条件次第では実際は穴でない場合もあるため、断定せず警告に留める
      const sorted = [...intervals].sort((x, y) =>
        (x.min === null ? -Infinity : x.min) - (y.min === null ? -Infinity : y.min));
      let coveredTo = null; // { value, inclusive } ここまで覆われている
      for (const iv of sorted) {
        if (coveredTo !== null && iv.min !== null) {
          const gap = coveredTo.value < iv.min
            || (coveredTo.value === iv.min && !coveredTo.inclusive && !iv.minInclusive);
          if (gap) {
            warnings.push({
              type: 'hole', field,
              message: `${field} が ${coveredTo.value} 付近から ${iv.min} 付近の範囲は、どの行にも当たらない可能性があります。当たらない入力は未判定キューに入ります`,
            });
          }
        }
        if (iv.max === null) { coveredTo = { value: Infinity, inclusive: true }; }
        else if (coveredTo === null || iv.max > coveredTo.value) {
          coveredTo = { value: iv.max, inclusive: iv.maxInclusive };
        }
      }
      if (!hasAny) {
        warnings.push({
          type: 'hole', field,
          message: `${field} に条件なし（指定なし）の行がありません。表に書かれた範囲の外の入力は未判定キューに入ります`,
        });
      }
    } else {
      const known = new Set();
      let hasAny = false;
      for (const r of rules) {
        const c = r.conditions[field];
        if (c.type === 'any') hasAny = true;
        if (c.type === 'set') c.values.forEach((v) => known.add(v));
      }
      if (!hasAny && known.size > 0) {
        warnings.push({
          type: 'hole', field, knownValues: [...known],
          message: `${field} が [${[...known].join(', ')}] 以外の入力は、どの行にも当たらず未判定キューに入ります（穴は塞ぎ切らず、実際の未判定からルール追加を判断する想定です）`,
        });
      }
    }
  }

  return { overlaps, sameResultOverlaps, warnings };
}

// 片方の条件が全列で他方に含まれていれば「例外行型」（優先順位で解決しうる重なり）。
// ただし v0.1 では優先順位を自動では決めず、既定では取り込みを止める。
// 通す場合は理由付き許可が要る（api/server.js）。分類は判断材料として返すだけ。
function conditionContains(a, b) {
  // a が b を包含するか（a の方が広い/同じ）
  if (a.type === 'any') return true;
  if (b.type === 'any' || a.type === 'unknown' || b.type === 'unknown') return false;
  if (a.type === 'interval' && b.type === 'interval') {
    const loOk = a.min === null || (b.min !== null && (a.min < b.min || (a.min === b.min && (a.minInclusive || !b.minInclusive))));
    const hiOk = a.max === null || (b.max !== null && (a.max > b.max || (a.max === b.max && (a.maxInclusive || !b.maxInclusive))));
    return loOk && hiOk;
  }
  if (a.type === 'set' && b.type === 'set') return b.values.every((v) => a.values.includes(v));
  return false;
}
function classifyOverlap(a, b, inputSchema) {
  const fields = Object.keys(inputSchema);
  const aContainsB = fields.every((f) => conditionContains(a.conditions[f], b.conditions[f]));
  const bContainsA = fields.every((f) => conditionContains(b.conditions[f], a.conditions[f]));
  if (aContainsB && bContainsA) return 'exact-duplicate';
  if (aContainsB || bContainsA) return 'specific-exception';
  return 'partial-overlap';
}

module.exports = { analyzeRules, intervalsOverlap, conditionOverlap, resultKey, classifyOverlap };
