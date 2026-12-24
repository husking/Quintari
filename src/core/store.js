// 本体（交換しない部分）: 記録の保存。SQLite（Node標準の node:sqlite、追加依存なし）
// 本体が持つもの（決定 2026-12-21）: 判断のライフサイクル / ルールの版管理 /
// 未判定キュー / 人間の判断と理由の記録 / 承認 / 監査の履歴。
// PluginはこのStoreを直接触らない。読み取り用の材料はapiが渡し、
// 書き込み（承認・反映）は必ず本体のAPIを通る。
// 理由: 版管理と判定履歴は「後から引ける」ことが本質なので、
//       JSONファイルの全書き換えより単一ファイルDBの方が素直。配布もファイル1つ。
//
// 判断記録スキーマ（2026-12-13 固定。設計メモ design-governance-2026-12-13.md 第3節）:
//   decisionId / ruleSet / ruleVersion / engine{name,version} / input（スナップショット）
//   status（decided|undecided）/ statusDetail（undecidedの内訳）/ result / matchedRule
//   alsoMatched / reason / humanDecision{kind,result,reasonCode,reasonNote,actor,at}
//   confidence（予約）/ proposalId（予約）/ createdAt
// error（判定以前の問題）は記録しない。
const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

class Store {
  constructor(dbPath) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS rule_versions (
        rule_set TEXT NOT NULL,
        version TEXT NOT NULL,
        jdm TEXT NOT NULL,
        input_schema TEXT NOT NULL,
        rule_meta TEXT NOT NULL,
        imported_at TEXT NOT NULL,
        PRIMARY KEY (rule_set, version)
      );
      CREATE TABLE IF NOT EXISTS decisions (
        id TEXT PRIMARY KEY,
        rule_set TEXT NOT NULL,
        rule_version TEXT NOT NULL,
        input TEXT NOT NULL,
        status TEXT NOT NULL,
        result TEXT,
        reason TEXT,
        matched_rule TEXT,
        human_decision TEXT,
        created_at TEXT NOT NULL
      );
      -- ルール改善提案レコード（2026-12-13 閉ループ証明で追加）
      -- 状態遷移: proposed -> approved -> applied / proposed -> rejected
      -- 承認（approved）を経ていない提案は Excel 取り込みに紐づけられない
      CREATE TABLE IF NOT EXISTS proposals (
        id TEXT PRIMARY KEY,
        rule_set TEXT NOT NULL,
        base_version TEXT,
        title TEXT NOT NULL,
        change_json TEXT NOT NULL,
        rationale TEXT,
        evidence_decision_ids TEXT NOT NULL,
        status TEXT NOT NULL,
        created_by TEXT,
        created_at TEXT NOT NULL,
        reviewed_by TEXT,
        reviewed_at TEXT,
        review_note TEXT,
        applied_version TEXT
      );
      -- ルールセットごとの設定（AI提案の棚卸し頻度など。決定 2026-12-18）
      CREATE TABLE IF NOT EXISTS rule_set_settings (
        rule_set TEXT PRIMARY KEY,
        settings_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      -- 監査の履歴: 誰が・いつ・何をしたかを追記専用で残す（決定 2026-12-21）
      -- 判定記録そのものとは別に、取り込み・承認・設定変更などの出来事を残す
      -- 人間判断の履歴（追記専用。判断記録は不変で、訂正は新規記録として積む）
      CREATE TABLE IF NOT EXISTS human_decisions (
        id TEXT PRIMARY KEY,
        decision_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        result TEXT NOT NULL,
        reason_code TEXT,
        reason_note TEXT,
        actor TEXT,
        supersedes TEXT,
        at TEXT NOT NULL
      );
      -- 再送の二重処理防止: 同じ冪等キーは同じ判定を返す
      CREATE TABLE IF NOT EXISTS idempotency_keys (
        key TEXT PRIMARY KEY,
        decision_id TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        rule_set TEXT,
        event TEXT NOT NULL,
        actor TEXT,
        detail_json TEXT,
        at TEXT NOT NULL
      );
    `);
    // 2026-12-13 スキーマ固定に伴う列追加（既存DBにも後付けできる形）
    this.addColumnIfMissing('rule_versions', 'reason_policy', 'TEXT');
    this.addColumnIfMissing('decisions', 'engine_name', 'TEXT');
    this.addColumnIfMissing('decisions', 'engine_version', 'TEXT');
    this.addColumnIfMissing('decisions', 'status_detail', 'TEXT');
    this.addColumnIfMissing('decisions', 'also_matched', 'TEXT');
    this.addColumnIfMissing('decisions', 'confidence', 'REAL');
    this.addColumnIfMissing('decisions', 'proposal_id', 'TEXT');
    // v0.1 追加列（既存DBにも後付けできる形を維持する）
    this.addColumnIfMissing('rule_versions', 'analysis', 'TEXT'); // 重なり・穴の分析結果
    this.addColumnIfMissing('decisions', 'candidates', 'TEXT'); // conflict時の候補結果
    this.addColumnIfMissing('proposals', 'source', 'TEXT'); // human / ai（提案の出どころ）
    this.addColumnIfMissing('audit_log', 'prev_hash', 'TEXT'); // ハッシュ連鎖（改ざん検出）
    this.addColumnIfMissing('audit_log', 'hash', 'TEXT');
    this.addColumnIfMissing('decisions', 'masked_fields', 'TEXT');
  }

  addColumnIfMissing(table, column, type) {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all();
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
  }

  // 版は上書きしない。取り込むたびに新しい版を作る（日付.連番）
  importRuleSet(name, jdm, inputSchema, ruleMeta, reasonPolicy, analysis) {
    const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });
    const row = this.db.prepare(
      'SELECT COUNT(*) AS n FROM rule_versions WHERE rule_set = ? AND version LIKE ?'
    ).get(name, today + '.%');
    const version = `${today}.${row.n + 1}`;
    const importedAt = new Date().toISOString();
    this.db.prepare(
      `INSERT INTO rule_versions (rule_set, version, jdm, input_schema, rule_meta, imported_at, reason_policy, analysis)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(name, version, JSON.stringify(jdm), JSON.stringify(inputSchema),
          JSON.stringify(ruleMeta), importedAt,
          reasonPolicy ? JSON.stringify(reasonPolicy) : null,
          analysis ? JSON.stringify(analysis) : null);
    return { version, importedAt };
  }

  rowToRuleSet(name, row) {
    if (!row) return null;
    return {
      name,
      version: row.version,
      jdm: JSON.parse(row.jdm),
      inputSchema: JSON.parse(row.input_schema),
      ruleMeta: JSON.parse(row.rule_meta),
      importedAt: row.imported_at,
      reasonPolicy: row.reason_policy ? JSON.parse(row.reason_policy) : null,
      analysis: row.analysis ? JSON.parse(row.analysis) : null,
    };
  }

  currentRuleSet(name) {
    const row = this.db.prepare(
      'SELECT * FROM rule_versions WHERE rule_set = ? ORDER BY imported_at DESC, version DESC LIMIT 1'
    ).get(name);
    return this.rowToRuleSet(name, row);
  }

  // 過去の判定を当時の版で再現するための取得
  ruleSetVersion(name, version) {
    const row = this.db.prepare(
      'SELECT * FROM rule_versions WHERE rule_set = ? AND version = ?'
    ).get(name, version);
    return this.rowToRuleSet(name, row);
  }

  listVersions(name) {
    return this.db.prepare(
      'SELECT version, imported_at FROM rule_versions WHERE rule_set = ? ORDER BY imported_at, version'
    ).all(name).map((r) => ({ version: r.version, importedAt: r.imported_at }));
  }

  saveDecision(d) {
    this.db.prepare(
      `INSERT INTO decisions
         (id, rule_set, rule_version, input, status, result, reason, matched_rule,
          human_decision, created_at, engine_name, engine_version, status_detail,
          also_matched, confidence, proposal_id, candidates, masked_fields)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(d.id, d.ruleSet, d.ruleVersion, JSON.stringify(d.input), d.status,
          d.result ? JSON.stringify(d.result) : null, d.reason || null,
          d.matchedRule ? JSON.stringify(d.matchedRule) : null, null, d.createdAt,
          d.engine ? d.engine.name : null, d.engine ? d.engine.version : null,
          d.statusDetail || null,
          d.alsoMatched ? JSON.stringify(d.alsoMatched) : null,
          d.confidence != null ? d.confidence : null,
          d.proposalId || null,
          d.candidates ? JSON.stringify(d.candidates) : null,
          d.maskedFields && d.maskedFields.length ? JSON.stringify(d.maskedFields) : null);
  }

  getDecision(id) {
    const row = this.db.prepare('SELECT * FROM decisions WHERE id = ?').get(id);
    if (!row) return null;
    return {
      id: row.id, ruleSet: row.rule_set, ruleVersion: row.rule_version,
      engine: row.engine_name ? { name: row.engine_name, version: row.engine_version } : null,
      input: JSON.parse(row.input), status: row.status,
      statusDetail: row.status_detail || null,
      result: row.result ? JSON.parse(row.result) : null,
      reason: row.reason,
      matchedRule: row.matched_rule ? JSON.parse(row.matched_rule) : null,
      alsoMatched: row.also_matched ? JSON.parse(row.also_matched) : null,
      humanDecision: row.human_decision ? JSON.parse(row.human_decision) : null,
      confidence: row.confidence != null ? row.confidence : null,
      proposalId: row.proposal_id || null,
      candidates: row.candidates ? JSON.parse(row.candidates) : null,
      maskedFields: row.masked_fields ? JSON.parse(row.masked_fields) : [],
      humanDecisionHistory: this.listHumanDecisions(row.id),
      createdAt: row.created_at,
    };
  }

  // 人間判断は追記専用。decisions.human_decision は「最新」の写しで、
  // 履歴の正本は human_decisions 表。訂正は supersedes 付きの新規記録になる
  saveHumanDecision(id, humanDecision) {
    const record = { id: crypto.randomUUID(), ...humanDecision };
    this.db.prepare(
      `INSERT INTO human_decisions
         (id, decision_id, kind, result, reason_code, reason_note, actor, supersedes, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(record.id, id, record.kind, JSON.stringify(record.result),
          record.reasonCode || null, record.reasonNote || null, record.actor || null,
          record.supersedes || null, record.at);
    this.db.prepare('UPDATE decisions SET human_decision = ? WHERE id = ?')
      .run(JSON.stringify(record), id);
    return record;
  }

  listHumanDecisions(decisionId) {
    return this.db.prepare(
      'SELECT * FROM human_decisions WHERE decision_id = ? ORDER BY at, rowid').all(decisionId)
      .map((r) => ({
        id: r.id, decisionId: r.decision_id, kind: r.kind,
        result: JSON.parse(r.result), reasonCode: r.reason_code,
        reasonNote: r.reason_note, actor: r.actor, supersedes: r.supersedes, at: r.at,
      }));
  }

  // 複数書き込みを原子的に行う（一括判断の途中失敗で部分確定しないため）
  transaction(fn) {
    this.db.exec('BEGIN');
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  // --- 冪等キー（同じ入力の再送で二重に判定・判断しない） ---
  getIdempotency(key) {
    return this.db.prepare('SELECT * FROM idempotency_keys WHERE key = ?').get(key) || null;
  }
  saveIdempotency(key, decisionId, requestHash) {
    this.db.prepare(
      'INSERT INTO idempotency_keys (key, decision_id, request_hash, at) VALUES (?, ?, ?, ?)'
    ).run(key, decisionId, requestHash, new Date().toISOString());
  }

  // --- 提案レコード ---
  saveProposal(p) {
    this.db.prepare(
      `INSERT INTO proposals
         (id, rule_set, base_version, title, change_json, rationale,
          evidence_decision_ids, status, created_by, created_at, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(p.id, p.ruleSet, p.baseVersion || null, p.title,
          JSON.stringify(p.change), p.rationale || null,
          JSON.stringify(p.evidenceDecisionIds || []), p.status,
          p.createdBy || null, p.createdAt, p.source || 'human');
    return this.getProposal(p.id);
  }

  rowToProposal(row) {
    if (!row) return null;
    return {
      id: row.id, ruleSet: row.rule_set, baseVersion: row.base_version,
      title: row.title, change: JSON.parse(row.change_json),
      rationale: row.rationale,
      evidenceDecisionIds: JSON.parse(row.evidence_decision_ids),
      status: row.status, createdBy: row.created_by, createdAt: row.created_at,
      reviewedBy: row.reviewed_by, reviewedAt: row.reviewed_at,
      reviewNote: row.review_note, appliedVersion: row.applied_version,
      source: row.source || 'human',
    };
  }

  getProposal(id) {
    return this.rowToProposal(
      this.db.prepare('SELECT * FROM proposals WHERE id = ?').get(id));
  }

  listProposals(ruleSet) {
    const rows = ruleSet
      ? this.db.prepare('SELECT * FROM proposals WHERE rule_set = ? ORDER BY created_at').all(ruleSet)
      : this.db.prepare('SELECT * FROM proposals ORDER BY created_at').all();
    return rows.map((r) => this.rowToProposal(r));
  }

  // 状態遷移はここで一元管理する。許可されない遷移は null を返す
  transitionProposal(id, to, fields) {
    const allowed = {
      proposed: ['approved', 'rejected'],
      approved: ['applied'],
      rejected: [],
      applied: [],
    };
    const current = this.getProposal(id);
    if (!current) return { error: 'not-found' };
    if (!allowed[current.status].includes(to)) {
      return { error: 'invalid-transition', from: current.status, to };
    }
    const sets = ['status = ?'];
    const args = [to];
    if (fields.reviewedBy !== undefined) { sets.push('reviewed_by = ?'); args.push(fields.reviewedBy); }
    if (fields.reviewedAt !== undefined) { sets.push('reviewed_at = ?'); args.push(fields.reviewedAt); }
    if (fields.reviewNote !== undefined) { sets.push('review_note = ?'); args.push(fields.reviewNote); }
    if (fields.appliedVersion !== undefined) { sets.push('applied_version = ?'); args.push(fields.appliedVersion); }
    args.push(id);
    this.db.prepare(`UPDATE proposals SET ${sets.join(', ')} WHERE id = ?`).run(...args);
    return { proposal: this.getProposal(id) };
  }

  // --- 判定の一覧（未判定キュー用） ---
  listDecisions({ ruleSet, status, openOnly, limit } = {}) {
    const where = [];
    const args = [];
    if (ruleSet) { where.push('rule_set = ?'); args.push(ruleSet); }
    if (status) { where.push('status = ?'); args.push(status); }
    if (openOnly) where.push('human_decision IS NULL');
    const sql = `SELECT id FROM decisions ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
                 ORDER BY created_at LIMIT ?`;
    args.push(Math.min(Number(limit) || 1000, 5000));
    return this.db.prepare(sql).all(...args).map((r) => this.getDecision(r.id));
  }

  // --- ルールセット設定（AI提案頻度など） ---
  getSettings(ruleSet) {
    const row = this.db.prepare(
      'SELECT settings_json, updated_at FROM rule_set_settings WHERE rule_set = ?').get(ruleSet);
    if (!row) return null;
    return { ...JSON.parse(row.settings_json), updatedAt: row.updated_at };
  }

  saveSettings(ruleSet, settings) {
    const updatedAt = new Date().toISOString();
    this.db.prepare(
      `INSERT INTO rule_set_settings (rule_set, settings_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(rule_set) DO UPDATE SET settings_json = excluded.settings_json,
                                           updated_at = excluded.updated_at`
    ).run(ruleSet, JSON.stringify(settings), updatedAt);
    return { ...settings, updatedAt };
  }

  // --- 監査の履歴（追記専用） ---
  // 監査は追記専用＋ハッシュ連鎖。各行のhashは前行のhashを含むため、
  // 途中の行の改変・削除は verifyAudit() で検出できる。
  // 保証範囲: DBファイル自体を丸ごと差し替える改ざんまでは防げない（docs/security.md）
  appendAudit({ ruleSet, event, actor, detail }) {
    const prev = this.db.prepare('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1').get();
    const prevHash = prev && prev.hash ? prev.hash : 'GENESIS';
    const at = new Date().toISOString();
    const canonical = JSON.stringify({ ruleSet: ruleSet || null, event, actor: actor || null, detail: detail || null, at, prevHash });
    const hash = crypto.createHash('sha256').update(canonical).digest('hex');
    this.db.prepare(
      'INSERT INTO audit_log (rule_set, event, actor, detail_json, at, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(ruleSet || null, event, actor || null,
          detail ? JSON.stringify(detail) : null, at, prevHash, hash);
    return hash;
  }

  verifyAudit() {
    const rows = this.db.prepare('SELECT * FROM audit_log ORDER BY id').all();
    let prevHash = 'GENESIS';
    for (const r of rows) {
      if (!r.hash) continue; // ハッシュ連鎖導入前の行は検証対象外として明示する
      const canonical = JSON.stringify({
        ruleSet: r.rule_set, event: r.event, actor: r.actor,
        detail: r.detail_json ? JSON.parse(r.detail_json) : null, at: r.at, prevHash,
      });
      const expected = crypto.createHash('sha256').update(canonical).digest('hex');
      if (r.prev_hash !== prevHash || r.hash !== expected) {
        return { ok: false, brokenAtId: r.id, checked: rows.length };
      }
      prevHash = r.hash;
    }
    return { ok: true, checked: rows.length };
  }

  listAudit(ruleSet, limit) {
    const rows = ruleSet
      ? this.db.prepare('SELECT * FROM audit_log WHERE rule_set = ? ORDER BY id DESC LIMIT ?')
          .all(ruleSet, Math.min(Number(limit) || 100, 1000))
      : this.db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?')
          .all(Math.min(Number(limit) || 100, 1000));
    return rows.map((r) => ({
      id: r.id, ruleSet: r.rule_set, event: r.event, actor: r.actor,
      detail: r.detail_json ? JSON.parse(r.detail_json) : null, at: r.at,
      hash: r.hash || null,
    }));
  }

  // 未判定率の計測（設計メモ第5節）: 分母は error を除く全判定。版で区切れる
  stats(ruleSet, ruleVersion) {
    const where = ruleVersion ? 'rule_set = ? AND rule_version = ?' : 'rule_set = ?';
    const args = ruleVersion ? [ruleSet, ruleVersion] : [ruleSet];
    const rows = this.db.prepare(
      `SELECT status, status_detail, COUNT(*) AS n FROM decisions WHERE ${where}
       GROUP BY status, status_detail`
    ).all(...args);
    let decided = 0;
    let undecided = 0;
    let error = 0;
    const undecidedByDetail = {};
    for (const r of rows) {
      if (r.status === 'decided') decided += r.n;
      else if (r.status === 'error') error += r.n;
      else if (r.status === 'undecided') {
        undecided += r.n;
        undecidedByDetail[r.status_detail || '(none)'] = r.n;
      }
    }
    const total = decided + undecided; // error（判定以前・エンジン障害）は分母に入れない
    // 理由コードの内訳と「その他」比率（高ければコード体系の見直しサイン）
    const reasonRows = this.db.prepare(
      `SELECT hd.reason_code AS code, COUNT(*) AS n FROM human_decisions hd
       JOIN decisions d ON d.id = hd.decision_id
       WHERE d.rule_set = ? ${ruleVersion ? 'AND d.rule_version = ?' : ''}
       GROUP BY hd.reason_code`).all(...args);
    const byReasonCode = {};
    let humanTotal = 0;
    for (const r of reasonRows) { byReasonCode[r.code || '(none)'] = r.n; humanTotal += r.n; }
    return {
      ruleSet, ruleVersion: ruleVersion || null,
      total, decided, undecided, error,
      undecidedRate: total === 0 ? null : undecided / total,
      undecidedByDetail,
      humanDecisions: {
        total: humanTotal, byReasonCode,
        otherRate: humanTotal === 0 ? null : (byReasonCode.other || 0) / humanTotal,
      },
    };
  }
}

module.exports = { Store };
