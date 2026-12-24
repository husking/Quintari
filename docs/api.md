# API

既定は `http://127.0.0.1:3939`。`QUINTARI_API_TOKEN` を設定すると
`/health` 以外は `Authorization: Bearer <token>` が必須になります。
エラーは `{ status: 'error', error: '...' }` の形で返ります。

## 判定

### POST /decisions

```json
{ "ruleSet": "expense-approval", "input": { "amount": 30000, "category": "書籍費" } }
```

応答は3値のいずれかです。

- decided: `{ decisionId, status:'decided', result, reason, matchedRule, ruleVersion, engine }`
- undecided: `{ decisionId, status:'undecided', statusDetail, ruleVersion, engine }`
  （`missingFields` / `candidates` が付く場合があります）
- error: 型不正は400（記録なし）。エンジン障害は502で error として記録されます

再送の二重処理防止: `Idempotency-Key` ヘッダー（または body の `idempotencyKey`）が
同じリクエストは、前回の判定を `idempotentReplay: true` 付きで返します。
同じキーで違う内容は409です。

### POST /decisions/{id}/human-decision

人間の判断を記録します。`result` と `actor` が必須です。
理由の必須度は判断の種類で変わります（[design.md](design.md)）。
既に判断済みの判定への再判断は409です。

### POST /decisions/{id}/corrections

判断の訂正を新規記録として積みます（元の記録は履歴に残ります）。
例外判断として理由コード＋補足が必須です。

### POST /decisions/{id}/replay

`{ "mode": "historical" }`（既定）で当時の版による再現、
`{ "mode": "current" }` で現行版による再評価。
応答には mode・記録時の版・評価した版・reproduced（historicalのみ）・changed が入ります。

### GET /decisions/{id}

記録の読み戻し。`humanDecision`（最新）と `humanDecisionHistory`（全履歴）を含みます。

## 未判定キュー

### GET /undecided?ruleSet=...

完全一致の入力ごとにまとめたグループ一覧（件数の多い順）と、
滞留サマリ（`aging`: 未処理件数・最古の滞留日数・分布）を返します。

### GET /undecided/groups/{groupId}?ruleSet=...

グループを開いて個別案件を返します。

### POST /undecided/groups/{groupId}/human-decision

対象固定の一括判断。確認済みの `decisionIds` が必須です。

```json
{
  "ruleSet": "expense-approval",
  "decisionIds": ["...", "..."],
  "result": { "approver": "課長承認" },
  "reasonCode": "policy-gap",
  "reasonNote": "書籍費は消耗品費に準じる",
  "perDecisionNotes": { "<decisionId>": "この件は領収書確認済み" },
  "actor": "your-name"
}
```

1件でも判断済み・グループ外なら全体を止めます（部分確定しません）。

## ルールセット

### GET /rule-sets/{name}

現在の版・版一覧・入力スキーマ・重なり/穴の分析結果・理由ポリシー・設定。

### POST /rule-sets/{name}/import

```json
{ "excelBase64": "...", "actor": "your-name",
  "proposalIds": ["..."], "reasonPolicy": { } }
```

- 新しい版が作られます（版は上書きされません）
- 重なりがあると400で止まります。意図的な場合は
  `"allowOverlaps": true, "overlapReason": "...", "actor": "..."` が必須です
- 穴は `warnings` として返り、取り込みは通ります
- `proposalIds` は全て承認済みでないと取り込めません。
  成功すると提案が `applied` になり、反映版が記録されます

### GET / PUT /rule-sets/{name}/settings

AI提案の棚卸し頻度。`proposalFrequency` は
`weekly` / `monthly`（既定）/ `quarterly` / `manual`。

### GET /rule-sets/{name}/proposals/schedule

次回棚卸しの目安と、未判定の多い優先候補グループ。

### POST /rule-sets/{name}/proposals/generate

提案Pluginで下書きを生成し、`proposed` 状態で記録します。自動反映はしません。

## 提案

### POST /proposals

```json
{ "ruleSet": "expense-approval", "title": "...", "change": { },
  "rationale": "...", "evidenceDecisionIds": ["..."],
  "source": "ai", "createdBy": "some-ai", "baseVersion": "2026-12-24.1" }
```

根拠の判定IDが必須です。`baseVersion` 省略時は現在の版になります。

### GET /proposals?ruleSet=... / GET /proposals/{id}

### GET /proposals/{id}/evidence

根拠サマリ: 根拠判断の件数・理由コード内訳・現行版replayとの差分・
対象版と現行版の競合有無・`evidenceDigest`。

### POST /proposals/{id}/approve

`actor` と、evidence で確認した `evidenceDigest` が必須です。
提案者と承認者が同じ場合403、対象版が現行版とずれている場合409です。

### POST /proposals/{id}/reject

`actor` が必須です。承認・却下は `proposed` のときだけできます。

## 通知・統計・監査

- `GET /notifications/feed.xml?ruleSet=...` — RSS 2.0 フィード
- `GET /notifications/messages?ruleSet=...` — メッセージ形式の一覧
- `GET /stats?ruleSet=...&ruleVersion=...` — 未判定率・内訳・error件数・
  理由コード内訳と「その他」比率
- `GET /audit?ruleSet=...` — 監査ログ（新しい順）
- `GET /audit/verify` — ハッシュ連鎖の検証結果
- `GET /health` — 死活確認（認証なし）
