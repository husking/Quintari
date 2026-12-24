# Plugin契約

Pluginは交換できる部品です。ただし権限は構造で絞ります。

- Pluginへは読み取り専用の写しだけを渡します。本体DBへの参照は渡しません
- Pluginは提案・判定結果・通知文を「返す」だけで、記録・承認・反映はできません
- 書き込みは必ず本体APIを通り、人間の承認を経ます
- Pluginが例外を投げたり契約違反の形を返したりしたら、本体は採用しません
  （判定は Fail Closed で error 記録、通知は生成失敗として返すだけ）

差し替えは `createServer({ plugins: { engine, importer, proposer, notifiers } })` で行います。
同梱Pluginは `src/plugins/` にあります。

## 判定エンジン（kind: 'engine'）

```js
{
  kind: 'engine', name: '...', version: '...',
  validate(ruleSetDraft),          // 取り込み前に読める形か検証。駄目なら例外
  async evaluate(ruleSet, input),  // 下記の形を返す。障害時は例外（Fail Closed）
}
```

`evaluate` の戻り値:

```js
{ status: 'decided', statusDetail: null,
  result: {...}, matchedRule: { ruleId, excelRow }, alsoMatched: [...] | null }
{ status: 'undecided', statusDetail: 'no-match' }
{ status: 'undecided', statusDetail: 'conflict', candidates: [...], matchedRules: [...] }
```

約束:

- `decided` の場合は `matchedRule.ruleId`（当たったルール行の特定）が必須。
  無ければ本体が契約違反として採用しません
- 結果が食い違う複数行ヒットを黙って1つに決めないこと（conflict として返す）
- 結果の一致判定では `reason`（説明文）を除くこと
- ルールの正本は本体の版管理が持ちます。エンジンへは版管理済みの
  ルールセット（コンパイル済み成果物を含む写し）が渡されます
- タイムアウトは本体側で掛けます（既定5秒、`engineTimeoutMs` で変更可）

## 取り込み入口（kind: 'importer'）

```js
{
  kind: 'importer', name: '...', version: '...',
  import(buffer),  // 下記の形を返す。読めないセルは位置付きで例外
}
```

戻り値: `{ jdm, inputSchema, ruleMeta, rules }`

- `rules` は本体の中間表現です。各行は
  `{ ruleId, excelRow, conditions: { field: 条件 }, outputs: {...} }` で、
  条件は `{type:'any'}` / `{type:'interval', min, minInclusive, max, maxInclusive}` /
  `{type:'set', values}` / `{type:'unknown', expr}` のいずれか
- 重なり・穴の分析は本体が中間表現に対して行います。
  分析できない条件は `unknown` として返してください（警告になります）
- 解釈が曖昧な入力は黙って変換せず、位置付きのエラーで止めてください

## AI提案（kind: 'proposer'）

```js
{
  kind: 'proposer', name: '...', version: '...',
  propose(context),  // 提案の下書き配列を返す
}
```

`context` は凍結された読み取り専用の写しです:
`{ ruleSet, baseVersion, groups, decisions }`

下書きの形: `[{ title, change, rationale, evidenceDecisionIds }]`

- 根拠の判定IDが空の下書きは本体が記録しません（根拠のない提案を作らない）
- `change` は本体の中間表現で書いてください
  （グループキー・推奨結果など。具体的なルール文は人間が決めます）
- 提案は `proposed` 状態で記録されるだけです。承認・反映は人間が行います

同梱の `heuristic-proposer` は外部AIを呼ばない決定的な集計です。
本物のAIに差し替える場合も、返す形は同じです。

## 通知出口（kind: 'notifier'）

```js
{
  kind: 'notifier', name: 'rss' | 'message', version: '...',
  contentType: '...',
  format(events, options),  // フィード文字列 or メッセージ一覧を返す
}
```

`events` は本体が整えた出来事の一覧です:
`[{ id, title, summary, at, link? }]`

実送信・宛先管理はPluginの仕事ではありません（業務側が取得して使います）。
生成に失敗しても判断処理は巻き戻りません。
