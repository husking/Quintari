// 取り込みPlugin: Excel（業務担当者が書くルール表）→ 判定エンジン用JDM 変換器
// Plugin境界（docs/plugins.md）: 入口Pluginは「読んで変換する」だけ。
// 版を作るか・重なりで止めるかは本体（core/analysis + api）が決める。
// 画面や表の約束事が変わったら、まずこのファイルの約束事コメントと
// classifyCondition / excelToJdm を見ること。
//
// Excelの約束事（PoC版）:
// - 1行目は列定義: "in:<フィールド名>"（条件列）/ "out:<フィールド名>"（結果列）
//   任意で先頭に "id" 列（ルールID。無ければ Excelの行番号から row<N> を振る）
// - 条件セル: 空欄 または「（指定なし）」= 条件なし（ワイルドカード）
//   変換できる書き方:
//     日本語の金額表記（業務担当者の自然な書き方。2026-12-12 対応）:
//       "1万円未満" "1万円以上5万円未満" "5万円以上" "10,000円以下" "1万円超"
//       "5000円"（完全一致）"5千円未満" "1万5千円以上" "1.5万円未満" "一万円未満"
//     数値表記（従来どおり）:
//       "< 10000" ">= 10000 and < 50000"  … Zen式そのまま（">= 1万円" の単位付きも可）
//       "10000..50000"                    … 範囲（両端含む）→ [10000..50000]
//       数値セル 5000                      … 等しい
//     文字列:
//       "接待交際費"                        … 素の文字列
//       "交通費、消耗品費" / "travel, meal" … 区切りリスト（、と , の両方）
//   変換できない・解釈が曖昧な表記（"だいたい1万円くらい" "1万円まで" "約1万円" 等）は
//   黙って誤変換せず、セル位置（Excel行番号・列）付きのエラーとして集め、
//   取り込み全体を止める。行だけ落とすと例外行が消えて誤判定になるため。
//   取り込みを止めれば前の版がそのまま使われ続ける。
// - 結果セル: true/false は真偽値、数値は数値、それ以外は文字列として扱う
const XLSX = require('xlsx');

// 全角→半角（数字・記号）。空白は表記ゆれとして取り除いた形でも判定する
function normalize(s) {
  return s
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/，/g, ',').replace(/．/g, '.')
    .replace(/＜/g, '<').replace(/＞/g, '>').replace(/＝/g, '=')
    .replace(/〜/g, '~').replace(/～/g, '~');
}
function compact(s) {
  return normalize(s).replace(/[\s　]/g, '');
}

const KANJI_DIGIT = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
// 漢数字（十・百・千の位取りまで）を数値化する。読めなければ null
function parseKanjiNumber(s) {
  if (!/^[一二三四五六七八九十百千]+$/.test(s)) return null;
  let total = 0;
  let digit = null;
  for (const ch of s) {
    if (KANJI_DIGIT[ch]) { digit = KANJI_DIGIT[ch]; continue; }
    const unit = { 十: 10, 百: 100, 千: 1000 }[ch];
    total += (digit === null ? 1 : digit) * unit;
    digit = null;
  }
  if (digit !== null) total += digit;
  return total;
}

// 金額トークンを数値化する。例: "1万円"→10000 "1万5千円"→15000 "10,000円"→10000
// "1.5万円"→15000 "5千円"→5000 "5000"→5000 "一万円"→10000。読めなければ null
const AMOUNT_RE = /^(?:\d[\d,]*(?:\.\d+)?|[一二三四五六七八九十百千]+)(?:億|万|千)?(?:\d[\d,]*(?:\.\d+)?(?:千|百)?)?円?$/;
function parseAmount(token) {
  if (!AMOUNT_RE.test(token)) return null;
  let s = token.replace(/円$/, '');
  let total = 0;
  let rest = s;
  const units = [['億', 1e8], ['万', 1e4], ['千', 1e3]];
  for (const [unit, mult] of units) {
    const idx = rest.indexOf(unit);
    if (idx === -1) continue;
    const head = rest.slice(0, idx);
    const headVal = parsePlainNumber(head);
    if (headVal === null) return null;
    total += headVal * mult;
    rest = rest.slice(idx + 1);
    if (rest === '') return total;
  }
  if (rest !== '') {
    // 残りは素の数値か「5百」のような百の位まで
    const m = rest.match(/^(.+?)百$/);
    const tailVal = parsePlainNumber(m ? m[1] : rest);
    if (tailVal === null) return null;
    total += tailVal * (m ? 100 : 1);
  }
  return total;
}
function parsePlainNumber(s) {
  if (/^\d[\d,]*(?:\.\d+)?$/.test(s)) return Number(s.replace(/,/g, ''));
  return parseKanjiNumber(s);
}

// 金額トークンの文字列パターン（正規表現に埋め込む用）
const AMT = String.raw`(?:\d[\d,]*(?:\.\d+)?|[一二三四五六七八九十百千]+)(?:億|万|千)?(?:\d[\d,]*(?:\.\d+)?(?:千|百)?)?円?`;
const SUFFIX_OP = { '以上': '>=', '以下': '<=', '未満': '<', '超': '>' };

// 日本語の金額条件を Zen式に変換する。該当しなければ null
function convertJapaneseAmount(s) {
  // 範囲: A以上B未満 / A超B以下 / AからB未満 など
  let m = s.match(new RegExp(`^(${AMT})(以上|超|から)(${AMT})(未満|以下)$`));
  if (m) {
    const lo = parseAmount(m[1]);
    const hi = parseAmount(m[3]);
    if (lo === null || hi === null) return null;
    const loOp = m[2] === '超' ? '>' : '>=';
    return `${loOp} ${lo} and ${SUFFIX_OP[m[4]]} ${hi}`;
  }
  // 単独: A以上 / A以下 / A未満 / A超 / Aより大きい / Aより小さい / Aを超える
  m = s.match(new RegExp(`^(${AMT})(以上|以下|未満|超|より大きい|より小さい|を超える|に満たない)$`));
  if (m) {
    const v = parseAmount(m[1]);
    if (v === null) return null;
    const op = SUFFIX_OP[m[2]] || { 'より大きい': '>', 'より小さい': '<', 'を超える': '>', 'に満たない': '<' }[m[2]];
    return `${op} ${v}`;
  }
  // 範囲: A..B（単位付きも可）
  m = s.match(new RegExp(`^(${AMT})\\.\\.(${AMT})$`));
  if (m) {
    const lo = parseAmount(m[1]);
    const hi = parseAmount(m[2]);
    if (lo === null || hi === null) return null;
    return `[${lo}..${hi}]`;
  }
  // 完全一致: 金額そのもの（円・単位・カンマのいずれかを含むもの。素の数字は列の型で判断）
  if (new RegExp(`^${AMT}$`).test(s) && /(円|億|万|千|,)/.test(s)) {
    const v = parseAmount(s);
    if (v !== null) return `== ${v}`;
  }
  return null;
}

// 「金額条件を書こうとしたが解釈できない」表記かどうかと、その理由
function amountLikeProblem(s) {
  if (!/(円|万円|千円|以上|未満|以下|超|くらい|ぐらい|約|前後|程度|まで|~)/.test(s)) return null;
  if (!/[\d一二三四五六七八九十百千万億]/.test(s)) return null;
  if (/(くらい|ぐらい|約|前後|程度|だいたい|およそ)/.test(s)) {
    return '「くらい」「約」のような曖昧な表記は判定に使えません。境界を「以上／未満」などで決めてください（例: 1万円未満）';
  }
  if (/まで/.test(s)) {
    return '「まで」は境界の金額を含むかどうかが曖昧です。「以下」か「未満」で書いてください（例: 1万円以下 / 1万円未満）';
  }
  if (/~/.test(s)) {
    return '「〜」の範囲は境界を含むかどうかが曖昧です。「1万円以上5万円未満」のように書いてください';
  }
  return '金額の条件として解釈できません。使える表記は「1万円未満」「1万円以上5万円未満」「5万円以上」「10,000円以下」「5000円」などです';
}

// Zen式らしい表記か（比較演算子・and/or・括弧・引用符）。単位付き金額は数値に置き換える
function convertZenExpression(s) {
  if (!/^(<|>|=|!|\[|\(|")/.test(s) && !/\b(and|or)\b/.test(s)) return null;
  const replaced = s.replace(new RegExp(AMT, 'g'), (token) => {
    if (!/(円|億|万|千)/.test(token)) return token;
    const v = parseAmount(token);
    return v === null ? token : String(v);
  });
  // 置き換え後も日本語が残るものは解釈できない
  if (/[ぁ-んァ-ヶ一-龠]/.test(replaced.replace(/\b(and|or)\b/g, ''))) return null;
  return replaced;
}

const WILDCARD = new Set(['', '（指定なし）', '(指定なし)', '指定なし', '-', '―', '—']);

// 条件セル1つを分類する。戻り値: { kind, expr?, problem? }
// kind: wildcard / number（数値条件）/ string（文字列条件）/ plainNumber（素の数字文字列）/ invalid
function classifyCondition(cell) {
  if (cell === undefined || cell === null || cell === '') return { kind: 'wildcard', expr: '' };
  if (typeof cell === 'number') return { kind: 'number', expr: `== ${cell}` };
  const raw = String(cell).trim();
  const s = compact(raw);
  if (WILDCARD.has(s) || WILDCARD.has(raw)) return { kind: 'wildcard', expr: '' };

  const jp = convertJapaneseAmount(s);
  if (jp !== null) return { kind: 'number', expr: jp };

  const zen = convertZenExpression(normalize(raw));
  if (zen !== null) return { kind: 'number', expr: zen };

  const problem = amountLikeProblem(s);
  if (problem) return { kind: 'invalid', problem };

  // 素の数字（文字列セル）: 数値の列なら等しい条件、文字列の列なら文字列として扱う
  if (/^-?\d+(\.\d+)?$/.test(s)) return { kind: 'plainNumber', expr: null, value: s };

  // 区切りリスト（、と ,）。項目が金額らしく見えるものは誤変換防止のためエラー
  if (/[、,]/.test(raw)) {
    const items = raw.split(/[、,]/).map((x) => x.trim()).filter(Boolean);
    if (items.length >= 2) {
      if (items.some((x) => amountLikeProblem(compact(x)) || convertJapaneseAmount(compact(x)) !== null)) {
        return { kind: 'invalid', problem: '金額の条件を区切りで並べる書き方は解釈できません。範囲は「1万円以上5万円未満」のように書いてください' };
      }
      return { kind: 'string', expr: `in [${items.map((x) => JSON.stringify(x)).join(', ')}]` };
    }
  }
  // 素の文字列
  return { kind: 'string', expr: JSON.stringify(raw) };
}

// 互換用: 単体セル変換（列の型が分からない場合は素の数字を等しい条件として扱う）
function convertCondition(cell) {
  const c = classifyCondition(cell);
  if (c.kind === 'invalid') throw new Error(c.problem);
  if (c.kind === 'plainNumber') return `== ${Number(c.value)}`;
  return c.expr;
}

function convertOutput(cell) {
  if (cell === undefined || cell === null || cell === '') return 'null';
  if (typeof cell === 'boolean') return String(cell);
  if (typeof cell === 'number') return String(cell);
  const s = String(cell).trim();
  if (s === 'true' || s === 'false') return s;
  if (/^-?\d+(\.\d+)?$/.test(s)) return s;
  return JSON.stringify(s);
}

class ImportError extends Error {
  constructor(problems) {
    super(`取り込みできないセルが${problems.length}件あります`);
    this.problems = problems;
  }
}

const MAX_EXCEL_BYTES = 5 * 1024 * 1024; // 取り込み上限（zip爆弾・誤投入対策）
const MAX_ROWS = 10000;
const MAX_COLS = 64;

function excelToJdm(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new Error('Excelデータが空です');
  if (buffer.length > MAX_EXCEL_BYTES) throw new Error(`Excelが大きすぎます（上限 ${MAX_EXCEL_BYTES} バイト）`);
  const wb = XLSX.read(buffer, { type: 'buffer' });
  const sheetName = wb.SheetNames[0];
  const rows = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { header: 1, defval: '' });
  if (rows.length < 2) throw new Error('ルール表にデータ行がありません');
  if (rows.length > MAX_ROWS) throw new Error(`ルール表の行数が多すぎます（上限 ${MAX_ROWS} 行）`);
  if (rows[0].length > MAX_COLS) throw new Error(`ルール表の列数が多すぎます（上限 ${MAX_COLS} 列）`);
  const header = rows[0].map((h) => String(h).trim());
  const inputs = [];
  const outputs = [];
  let idCol = -1;
  header.forEach((h, i) => {
    if (h === 'id') idCol = i;
    else if (h.startsWith('in:')) inputs.push({ col: i, field: h.slice(3) });
    else if (h.startsWith('out:')) outputs.push({ col: i, field: h.slice(4) });
    else if (h !== '') throw new Error(`列定義が不正です: "${h}"（in: か out: で始めてください）`);
  });
  if (inputs.length === 0 || outputs.length === 0) {
    throw new Error('in: 列と out: 列が最低1つずつ必要です');
  }

  const dataRows = [];
  for (let r = 1; r < rows.length; r++) {
    if (rows[r].every((c) => c === '' || c === undefined)) continue;
    dataRows.push({ row: rows[r], excelRow: r + 1 });
  }

  // 列ごとに型を決め、型と合わないセル・解釈できないセルを集める
  const problems = [];
  const classified = new Map(); // `${excelRow}:${col}` -> classify結果
  const inputSchema = {};
  for (const inp of inputs) {
    const cells = dataRows.map(({ row, excelRow }) => {
      const c = classifyCondition(row[inp.col]);
      classified.set(`${excelRow}:${inp.col}`, c);
      return { excelRow, cell: row[inp.col], ...c };
    });
    const hasNumber = cells.some((c) => c.kind === 'number');
    const hasString = cells.some((c) => c.kind === 'string');
    inputSchema[inp.field] = hasNumber || !hasString ? 'number' : 'string';
    for (const c of cells) {
      const where = { excelRow: c.excelRow, column: inp.field, cell: String(c.cell) };
      if (c.kind === 'invalid') {
        problems.push({ ...where, message: c.problem });
      } else if (hasNumber && c.kind === 'string') {
        problems.push({ ...where, message: `この列は金額などの数値の条件の列ですが、「${c.cell}」は文字列としてしか解釈できません。金額の表記（例: 1万円未満）で書くか、条件を付けない場合は「（指定なし）」と書いてください` });
      } else if (!hasNumber && hasString && c.kind === 'number') {
        problems.push({ ...where, message: `この列は文字列の条件の列ですが、「${c.cell}」は数値の条件として解釈されます。列の書き方をそろえてください` });
      }
    }
    // 素の数字文字列は列の型に合わせて確定する
    for (const c of cells) {
      if (c.kind !== 'plainNumber') continue;
      const entry = classified.get(`${c.excelRow}:${inp.col}`);
      entry.expr = inputSchema[inp.field] === 'number'
        ? `== ${Number(c.value)}`
        : JSON.stringify(c.value);
    }
  }
  if (problems.length > 0) throw new ImportError(problems);

  const rules = [];
  const ruleMeta = [];
  for (const { row, excelRow } of dataRows) {
    const ruleId = idCol >= 0 && String(row[idCol]).trim() !== ''
      ? String(row[idCol]).trim()
      : `row${excelRow}`;
    const rule = { _id: ruleId };
    for (const inp of inputs) rule[`in_${inp.field}`] = classified.get(`${excelRow}:${inp.col}`).expr;
    for (const out of outputs) rule[`out_${out.field}`] = convertOutput(row[out.col]);
    rules.push(rule);
    ruleMeta.push({ ruleId, excelRow });
  }

  const jdm = {
    nodes: [
      { id: 'in', type: 'inputNode', name: 'Input', position: { x: 0, y: 0 } },
      {
        id: 'table', type: 'decisionTableNode', name: 'Rules',
        position: { x: 200, y: 0 },
        content: {
          hitPolicy: 'first',
          inputs: inputs.map((i) => ({ id: `in_${i.field}`, name: i.field, field: i.field })),
          outputs: outputs.map((o) => ({ id: `out_${o.field}`, name: o.field, field: o.field })),
          rules,
        },
      },
      { id: 'out', type: 'outputNode', name: 'Output', position: { x: 400, y: 0 } },
    ],
    edges: [
      { id: 'e1', sourceId: 'in', targetId: 'table', type: 'edge' },
      { id: 'e2', sourceId: 'table', targetId: 'out', type: 'edge' },
    ],
  };

  // 本体の重なり・穴分析（core/analysis.js）が使う構造化条件。
  // JDMの式文字列を本体が再解釈しなくて済むよう、ここで区間・集合に落とす。
  const structuredRules = rules.map((rule, i) => {
    const conditions = {};
    for (const inp of inputs) {
      conditions[inp.field] = describeCondition(rule[`in_${inp.field}`], inputSchema[inp.field]);
    }
    const outputsObj = {};
    for (const out of outputs) outputsObj[out.field] = JSON.parse(rule[`out_${out.field}`]);
    return { ruleId: ruleMeta[i].ruleId, excelRow: ruleMeta[i].excelRow, conditions, outputs: outputsObj };
  });

  return { jdm, inputSchema, ruleMeta, sheetName, rules: structuredRules };
}

// 条件式を分析用の形に落とす。読めない式は unknown（分析側は「重なる可能性あり」として警告する）
// 数値: { type:'interval', min, minInclusive, max, maxInclusive }（端が無い側は null）
// 文字列: { type:'set', values:[...] } / 条件なし: { type:'any' }
function describeCondition(expr, fieldType) {
  if (expr === '' || expr === undefined || expr === null) return { type: 'any' };
  if (fieldType === 'string') {
    try {
      if (expr.startsWith('in ')) return { type: 'set', values: JSON.parse(expr.slice(3)) };
      return { type: 'set', values: [JSON.parse(expr)] };
    } catch { return { type: 'unknown', expr }; }
  }
  const interval = { type: 'interval', min: null, minInclusive: true, max: null, maxInclusive: true };
  const range = expr.match(/^\[(-?[\d.]+)\.\.(-?[\d.]+)\]$/);
  if (range) {
    interval.min = Number(range[1]); interval.max = Number(range[2]);
    return interval;
  }
  const parts = expr.split(/\s+and\s+/);
  for (const part of parts) {
    const m = part.trim().match(/^(>=|<=|==|>|<)\s*(-?[\d.]+)$/);
    if (!m) return { type: 'unknown', expr };
    const v = Number(m[2]);
    if (m[1] === '==') { interval.min = v; interval.max = v; }
    else if (m[1] === '>=' || m[1] === '>') { interval.min = v; interval.minInclusive = m[1] === '>='; }
    else { interval.max = v; interval.maxInclusive = m[1] === '<='; }
  }
  return interval;
}

module.exports = {
  excelToJdm, convertCondition, convertOutput, classifyCondition, describeCondition, ImportError,
  // Pluginとしての自己申告。本体はこの形だけを見て差し替える（docs/plugins.md）
  plugin: { kind: 'importer', name: 'excel', version: '0.1.0', import: (buffer) => excelToJdm(buffer) },
};
