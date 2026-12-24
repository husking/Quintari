# 経費承認の例

架空データによる一周の例です。実データは含みません。

```bash
npm start                                        # 別ターミナル
node examples/expense-approval/demo.js           # 一周を実走
node examples/expense-approval/make-sample-excel.js  # サンプルExcelを生成（gitignore対象）
```

- `rules.js` — ルール表の行データ（v1 / v2 / 日本語表記の記入例）。
  Excelバイナリはリポジトリに入れず、ここから生成します
- `demo.js` — 取り込み → 判定 → 未判定キュー → 人間判断 →
  提案生成 → RSS → ルール改定と再現、までを通します
