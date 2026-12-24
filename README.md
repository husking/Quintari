# Quintari

判断のライフサイクルを管理するガバナンス層。
ルールで決められることはルールで決め、決められないもの（未判定）は
人間が理由を記録して判断し、その履歴からルール改善の提案が生まれ、
人間が承認して初めてルールに反映される。その一周を回すための仕組みです。

ルールエンジンとAIは交換可能な部品（Plugin）で、本体が持つのは
判断の記録・理由・承認・監査・ルールの版管理・未判定キューです。
業務システムの代わりにはならず、業務の外に置いて使います。
画面は業務側が作り、QuintariはAPIとRSS/メッセージ形式の通知入口だけを用意します。

## 5分で一周する

必要なもの: Node.js 22.5 以上（標準の `node:sqlite` を使うため）

```bash
npm install
npm start            # http://127.0.0.1:3939 で待ち受け
```

別のターミナルで、経費承認の例を一周させます。

```bash
node examples/expense-approval/demo.js
```

判定（decided / undecided）→ 未判定キュー → 理由付きの人間判断 →
提案の下書き生成 → RSSフィード → ルール改定と旧版での再現、まで通ります。

### 自分のExcelで試す

ルール表はExcelで書けます。1行目に列定義、2行目以降がルールです。

| in:amount | in:category | out:approver | out:reason |
|---|---|---|---|
| （指定なし） | 接待交際費 | 部長承認 | 接待交際費は金額によらず部長承認 |
| 1万円未満 | 交通費、消耗品費、会議費 | 上長承認で可 | 1万円未満のため上長承認 |
| 1万円以上5万円未満 | 交通費、消耗品費、会議費 | 課長承認 | 1万円以上5万円未満のため課長承認 |
| 5万円以上 | 交通費、消耗品費、会議費 | 部長承認 | 5万円以上のため部長承認 |

- `in:` が条件列、`out:` が結果列。条件は日本語の金額表記
  （`1万円未満`、`1万円以上5万円未満`、`10,000円以下` など）、
  文字列、区切りリスト（`交通費、消耗品費`）が使えます
- 解釈できない表記（`だいたい1万円くらい` など）は黙って誤変換せず、
  セル位置付きの警告で取り込み全体を止めます（前の版が使われ続けます）
- 条件の重なり（同じ入力に当たり結果が食い違う行）も既定で取り込みを止めます。
  意図的な例外行は理由と許可者を明示すれば通せます
- 穴（どの行にも当たらない範囲）は警告だけ出して取り込みを通します。
  当たらない入力は未判定キューに入り、実際の未判定から
  「ルールを足すか」を人間が判断します。穴は塞ぎ切るものではありません

取り込みと判定はAPIから行います（Excelはbase64で渡します）。

```bash
# 取り込み（新しい版が作られる。版は上書きされない）
curl -X POST localhost:3939/rule-sets/expense-approval/import \
  -H 'Content-Type: application/json' \
  -d "{\"excelBase64\":\"$(base64 -w0 my-rules.xlsx)\",\"actor\":\"your-name\"}"

# 判定
curl -X POST localhost:3939/decisions \
  -H 'Content-Type: application/json' \
  -d '{"ruleSet":"expense-approval","input":{"amount":30000,"category":"書籍費"}}'
# → {"status":"undecided","statusDetail":"no-match", ...}  未判定キューに入る

# 未判定キュー（完全一致の入力ごとにまとまる）
curl 'localhost:3939/undecided?ruleSet=expense-approval'
```

詳しいAPIは [docs/api.md](docs/api.md)、設計と決定の経緯は
[docs/design.md](docs/design.md) と [docs/decisions.md](docs/decisions.md) を見てください。

## 守っている約束

- **未判定はごまかさない**: ルールで決められない入力は undecided として記録され、
  人間が理由コード＋補足を付けて判断します。理由なし・空白のみの理由は拒否されます
- **記録は不変**: 判断記録は書き換えられません。訂正は新規記録として積まれ、履歴が残ります
- **AIは提案まで**: AI（提案Plugin）は根拠付きの提案下書きを作るだけで、
  承認・反映はできません。承認には根拠（判断件数・replay差分）の確認が必須で、
  提案者と承認者は分けられます
- **Fail Closed**: エンジン障害・タイムアウト時は勝手に判定せず error として記録します
- **再現できる**: 過去の判定は当時のルール版で再現（Historical replay）できます。
  現行版での再評価（Current replay）とは分けて明示します
- **監査の履歴**: 取り込み・承認・判断などの出来事は追記専用＋ハッシュ連鎖で残ります
  （保証範囲は [docs/security.md](docs/security.md)）

## 構成

```
src/
  core/      本体（交換しない）: 記録・版管理・未判定キュー・理由ポリシー・重なり/穴分析・設定
  plugins/   交換できる部品: 判定エンジン / Excel取り込み / AI提案 / 通知出口（RSS・メッセージ）
  api/       HTTP API
examples/expense-approval/   経費承認の例（架空データ）
test/        node:test によるテスト（npm test）
docs/        設計・決定記録・Plugin契約・API・セキュリティ
```

Pluginの差し替え方は [docs/plugins.md](docs/plugins.md) を見てください。
Pluginは本体のDBに直接触れず、提案や判定結果を返すだけです。

## テスト

```bash
npm test
```

日本語表記の取り込み、ガバナンス（理由の種類分け・再現・未判定率）、
未判定キュー・重なり検出・提案承認・通知、Fail Closed・承認迂回不能・
二重処理防止などを確認します。

## 状態と残課題

- v0.1。エンジンは GoRules Zen Engine 1本（交換可能な契約は定義済み）
- 類似グルーピング（金額が近い未判定をまとめる等）は誤承認リスクのため
  v0.1では完全一致までに留め、v0.2以降の検討としています
- 認証は `QUINTARI_API_TOKEN` 設定時のBearerトークンのみ。
  外に出す場合はTLS終端と合わせて運用側で用意してください
- 入力スナップショットの保持・マスキング方針は [docs/security.md](docs/security.md)

## ライセンス

Apache License 2.0 です。商用利用・改変・再配布ができます。詳細は [LICENSE](LICENSE) を見てください。
Quintari の名前とロゴはライセンスの対象外です。公式の利用者一覧・事例ページとプラグインの公式レジストリは今後用意し、広まりはそちらで追える形にします。

依存ライブラリ: `@gorules/zen-engine`（MIT）、`xlsx`（Apache-2.0）。
`xlsx` 0.18.5 には既知の脆弱性報告があり、npm上の修正版がありません。
取り込みサイズ・行数・列数の上限と、信頼できる相手からのみExcelを受け付ける運用で
緩和しています（[docs/security.md](docs/security.md)）。
