// Quintari API（本体）
// Quintariは業務の外に置く成長型ルールエンジン（決定 2026-12-22）。
// 画面は業務側が作る。ここは判定・未判定キュー・提案・通知フィードの入口だけを持つ。
//
// 判定:
//   POST /decisions                          判定（decided / undecided / error の3値）
//   POST /decisions/{id}/human-decision      人間の判断を記録（理由は種類で必須度が変わる）
//   POST /decisions/{id}/replay              過去の判定を当時のルール版で再現
//   GET  /decisions/{id}                     記録の読み戻し
// 未判定キュー（似た未判定をまとめて見せる。決定 2026-12-17/21）:
//   GET  /undecided?ruleSet=..               グループ一覧（件数の多い順）
//   GET  /undecided/groups/{groupId}?ruleSet=..   グループを開く（個別案件）
//   POST /undecided/groups/{groupId}/human-decision  まとめて判断（excludeDecisionIdsで個別に外せる）
// ルールセット:
//   GET  /rule-sets/{name}                   現在の版・版一覧・分析結果・設定
//   POST /rule-sets/{name}/import            Excel取り込み（重なりは既定で止める。穴は警告）
//   GET|PUT /rule-sets/{name}/settings       AI提案の棚卸し頻度など
// 提案（AI/人間どちらも proposed から。人間承認なしに反映されない）:
//   POST /proposals                          提案の取り込み（根拠の判定ID必須）
//   GET  /proposals?ruleSet=.. / GET /proposals/{id}
//   POST /proposals/{id}/approve|reject      人間による承認・却下
//   POST /rule-sets/{name}/proposals/generate  提案Pluginで下書きを生成（自動反映なし）
//   GET  /rule-sets/{name}/proposals/schedule  次回棚卸しの目安と優先候補
// 通知出口（実送信はしない。決定 2026-12-22）:
//   GET  /notifications/feed.xml?ruleSet=..  RSSフィード
//   GET  /notifications/messages?ruleSet=..  メッセージ形式の一覧
// その他:
//   GET  /stats?ruleSet=..&ruleVersion=..    未判定率
//   GET  /audit?ruleSet=..                   監査の履歴
//   GET  /health
//
// Pluginの差し替えは createServer({ plugins }) で行う（docs/plugins.md）。
// 認証: 環境変数 QUINTARI_API_TOKEN を設定すると Bearer トークンが必須になる。
// 既定は 127.0.0.1 待ち受け。外に出す場合はトークンとTLS終端を業務側で用意すること。
const http = require('http');
const crypto = require('crypto');
const { Store } = require('../core/store');
const { analyzeRules } = require('../core/analysis');
const { groupDecisions, keyFromGroupId, agingSummary } = require('../core/undecided');
const { REASON_CODES, DEFAULT_REASON_POLICY, validateHumanDecision } = require('../core/reason-policy');
const { DEFAULT_SETTINGS, normalizeSettings, proposalSchedule } = require('../core/settings');
const { createGorulesEngine } = require('../plugins/engine-gorules');
const excelImporter = require('../plugins/excel-importer').plugin;
const { createHeuristicProposer } = require('../plugins/proposer-heuristic');
const { createRssNotifier, createMessageNotifier } = require('../plugins/notifiers');

const MAX_BODY_BYTES = 8 * 1024 * 1024; // Excel base64 を含むため大きめ。ただし無制限にはしない
const RULE_SET_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function defaultPlugins() {
  return {
    engine: createGorulesEngine(),
    importer: excelImporter,
    proposer: createHeuristicProposer(),
    notifiers: { rss: createRssNotifier(), message: createMessageNotifier() },
  };
}

// 入力検証: 欠損（missing）と型不正（invalid）を分ける
// 欠損 → undecided/missing-input（記録する）、型不正 → error（記録しない）
function validateInput(ruleSet, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { invalid: 'input はオブジェクトで渡してください' };
  }
  const missing = [];
  for (const [field, type] of Object.entries(ruleSet.inputSchema)) {
    const v = input[field];
    if (v === undefined || v === null || v === '') { missing.push(field); continue; }
    if (type === 'number' && (typeof v !== 'number' || !Number.isFinite(v))) {
      return { invalid: `input.${field} は数値で渡してください（受け取った値: ${JSON.stringify(v)}）` };
    }
    if (type === 'string' && typeof v !== 'string') {
      return { invalid: `input.${field} は文字列で渡してください（受け取った値: ${JSON.stringify(v)}）` };
    }
  }
  return missing.length > 0 ? { missing } : {};
}

function createServer(options = {}) {
  const store = options.store || new Store(options.dbPath || process.env.QUINTARI_DB || 'data/quintari.db');
  const plugins = { ...defaultPlugins(), ...(options.plugins || {}) };
  const engineInfo = { name: plugins.engine.name, version: plugins.engine.version };
  const apiToken = options.apiToken !== undefined ? options.apiToken : process.env.QUINTARI_API_TOKEN;
  const engineTimeoutMs = options.engineTimeoutMs || 5000;
  // 入力スナップショットのマスキング対象（カンマ区切り）。判定には元の値を使い、
  // 記録には伏せて残す。条件に使う項目を伏せると replay で再現できなくなるため、
  // 個人情報など条件外の項目を指定すること（docs/security.md）
  const maskFields = options.maskFields
    || (process.env.QUINTARI_MASK_FIELDS ? process.env.QUINTARI_MASK_FIELDS.split(',').map((x) => x.trim()).filter(Boolean) : []);

  function send(res, code, obj) {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj, null, 2));
  }
  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > MAX_BODY_BYTES) { reject(new Error('リクエストが大きすぎます')); req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (!text) return resolve({});
        try { resolve(JSON.parse(text)); } catch { reject(new Error('JSONとして読めません')); }
      });
      req.on('error', reject);
    });
  }

  // 判定Pluginの契約検証＋タイムアウト（Fail Closed）。
  // Pluginが壊れた形を返したら、判定結果として採用せず例外にする。
  // decided なのに当たったルール行が特定できないものも採用しない
  // （なぜその判断になったか説明できないため）
  async function evaluateWithContract(ruleSet, input) {
    const ev = await Promise.race([
      plugins.engine.evaluate(ruleSet, input),
      new Promise((_, reject) => setTimeout(
        () => reject(new Error(`エンジン評価がタイムアウトしました（${engineTimeoutMs}ms）`)), engineTimeoutMs)),
    ]);
    if (!ev || !['decided', 'undecided'].includes(ev.status)) {
      throw new Error('判定Pluginの返り値が契約違反です（status）');
    }
    if (ev.status === 'decided' && (!ev.matchedRule || !ev.matchedRule.ruleId)) {
      throw new Error('判定Pluginの返り値が契約違反です（decided なのに matchedRule.ruleId がありません）');
    }
    if (ev.status === 'undecided' && !ev.statusDetail) {
      throw new Error('判定Pluginの返り値が契約違反です（undecided なのに statusDetail がありません）');
    }
    return ev;
  }

  function maskInput(input) {
    const masked = { ...input };
    const fields = maskFields.filter((f) => f in masked);
    for (const f of fields) masked[f] = '***';
    return { masked, fields };
  }

  // 人間判断を1件記録する（1件判断・一括判断の共通路。必須度はここで守る）
  function applyHumanDecision(decision, body) {
    const ruleSet = store.ruleSetVersion(decision.ruleSet, decision.ruleVersion);
    // 訂正（supersedes 付き）は、元の判定が decided でも例外判断として理由を必須にする
    const effective = body.supersedes ? { ...decision, status: 'undecided' } : decision;
    const v = validateHumanDecision(effective, body, ruleSet && ruleSet.reasonPolicy);
    if (v.error) return v;
    const humanDecision = store.saveHumanDecision(decision.id, {
      kind: v.kind, result: body.result, reasonCode: v.reasonCode, reasonNote: v.reasonNote,
      actor: body.actor || null, at: new Date().toISOString(),
      supersedes: body.supersedes || null,
    });
    store.appendAudit({
      ruleSet: decision.ruleSet, event: 'human-decision', actor: body.actor,
      detail: { decisionId: decision.id, kind: v.kind, reasonCode: v.reasonCode },
    });
    return { humanDecision };
  }

  function undecidedGroups(ruleSetName) {
    const current = store.currentRuleSet(ruleSetName);
    if (!current) return null;
    const decisions = store.listDecisions({ ruleSet: ruleSetName, status: 'undecided' });
    return { current, decisions, groups: groupDecisions(decisions) };
  }

  // 提案の根拠サマリ: 根拠判断の件数・理由コード内訳・replay差分。
  // 承認はこのサマリを見た証跡（evidenceDigest の一致）を必須にする。
  // 差分を見ずに承認できない作りにするための仕掛け（レビュー反映）
  async function proposalEvidence(proposal) {
    const evidence = proposal.evidenceDecisionIds.map((id) => store.getDecision(id)).filter(Boolean);
    const byReasonCode = {};
    let judged = 0;
    const replayDiffs = [];
    const current = store.currentRuleSet(proposal.ruleSet);
    for (const d of evidence) {
      if (d.humanDecision) {
        judged += 1;
        const code = d.humanDecision.reasonCode || '(none)';
        byReasonCode[code] = (byReasonCode[code] || 0) + 1;
      }
      // 現行版で再評価したとき、記録と結果が変わるか（差分）
      if (current) {
        const v = validateInput(current, d.input);
        let replayed = null;
        if (!v.missing && !v.invalid) {
          try {
            const ev = await evaluateWithContract(current, d.input);
            replayed = { status: ev.status, statusDetail: ev.statusDetail || null, result: ev.result || null };
          } catch { replayed = { status: 'error', statusDetail: 'engine-error', result: null }; }
        }
        const changed = replayed !== null && (replayed.status !== d.status
          || JSON.stringify(replayed.result) !== JSON.stringify(d.result || null));
        replayDiffs.push({
          decisionId: d.id,
          recorded: { status: d.status, statusDetail: d.statusDetail, result: d.result },
          currentReplay: replayed, changed,
        });
      }
    }
    const summary = {
      proposalId: proposal.id, ruleSet: proposal.ruleSet,
      baseVersion: proposal.baseVersion,
      currentVersion: current ? current.version : null,
      versionConflict: Boolean(current && proposal.baseVersion && proposal.baseVersion !== current.version),
      evidenceCount: evidence.length, judgedCount: judged, byReasonCode,
      replayDiffCount: replayDiffs.filter((x) => x.changed).length,
      replayDiffs,
    };
    summary.evidenceDigest = crypto.createHash('sha256')
      .update(JSON.stringify({ ...summary, replayDiffs: summary.replayDiffs.map((x) => [x.decisionId, x.changed]) }))
      .digest('hex');
    return summary;
  }

  // 通知イベント: 未判定グループ・承認待ち提案・ルール版の取り込みを
  // 「いまこんなのあるよ」の形に整える（決定 2026-12-22）
  function notificationEvents(ruleSetName) {
    const events = [];
    const names = ruleSetName ? [ruleSetName] : [];
    for (const name of names) {
      const uq = undecidedGroups(name);
      if (uq) {
        for (const g of uq.groups.filter((x) => x.openCount > 0)) {
          events.push({
            id: `undecided:${name}:${g.groupId}`,
            title: `[${name}] 未判定が${g.openCount}件たまっています`,
            summary: `内訳: ${g.key.statusDetail} / ${JSON.stringify(g.key)}`
              + '。ルールを1つ足せばまとめて減らせる可能性があります',
            at: g.newestAt,
          });
        }
      }
      for (const p of store.listProposals(name).filter((x) => x.status === 'proposed')) {
        events.push({
          id: `proposal:${p.id}`,
          title: `[${name}] ルール改善提案の承認待ち: ${p.title}`,
          summary: p.rationale || '根拠の判定を確認して承認・却下してください',
          at: p.createdAt,
        });
      }
      const current = store.currentRuleSet(name);
      if (current) {
        events.push({
          id: `rule-version:${name}:${current.version}`,
          title: `[${name}] 現在のルール版は ${current.version} です`,
          summary: `取り込み日時: ${current.importedAt}`,
          at: current.importedAt,
        });
      }
    }
    return events.sort((a, b) => b.at.localeCompare(a.at));
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);

      if (url.pathname === '/health') return send(res, 200, { status: 'ok', engine: engineInfo });
      if (apiToken && req.headers.authorization !== `Bearer ${apiToken}`) {
        return send(res, 401, { status: 'error', error: '認証が必要です（Bearer トークン）' });
      }

      // ---- 判定 ----
      if (req.method === 'POST' && url.pathname === '/decisions') {
        const body = await readBody(req);
        const ruleSet = body.ruleSet ? store.currentRuleSet(body.ruleSet) : null;
        if (!ruleSet) {
          return send(res, 400, { status: 'error', error: `ルールセット "${body.ruleSet}" が登録されていません` });
        }
        const v = validateInput(ruleSet, body.input);
        if (v.invalid) {
          return send(res, 400, { status: 'error', error: v.invalid, ruleVersion: ruleSet.version });
        }
        // 再送の二重処理防止: Idempotency-Key（ヘッダー or body）が同じなら
        // 前回の判定をそのまま返す。同じキーで違う内容は 409
        const idempotencyKey = req.headers['idempotency-key'] || body.idempotencyKey || null;
        const requestHash = crypto.createHash('sha256')
          .update(JSON.stringify({ ruleSet: body.ruleSet, input: body.input })).digest('hex');
        if (idempotencyKey) {
          const existing = store.getIdempotency(String(idempotencyKey));
          if (existing) {
            if (existing.request_hash !== requestHash) {
              return send(res, 409, { status: 'error', error: '同じ Idempotency-Key で違う内容が送られています' });
            }
            const prev = store.getDecision(existing.decision_id);
            return send(res, 200, {
              decisionId: prev.id, status: prev.status, statusDetail: prev.statusDetail,
              result: prev.result, ruleVersion: prev.ruleVersion, engine: engineInfo,
              idempotentReplay: true,
            });
          }
        }
        let ev;
        try {
          ev = v.missing
            ? { status: 'undecided', statusDetail: 'missing-input', missingFields: v.missing }
            : await evaluateWithContract(ruleSet, body.input);
        } catch (e) {
          // Fail Closed: エンジン障害・契約違反は error として記録し、未判定にもしない
          const decisionId = crypto.randomUUID();
          const { masked, fields } = maskInput(body.input);
          store.saveDecision({
            id: decisionId, ruleSet: ruleSet.name, ruleVersion: ruleSet.version,
            engine: engineInfo, input: masked, maskedFields: fields,
            createdAt: new Date().toISOString(),
            status: 'error', statusDetail: 'engine-error', result: null, reason: e.message,
          });
          store.appendAudit({
            ruleSet: ruleSet.name, event: 'engine-error', actor: null,
            detail: { decisionId, error: e.message },
          });
          return send(res, 502, {
            decisionId, status: 'error', statusDetail: 'engine-error',
            error: e.message, ruleVersion: ruleSet.version, engine: engineInfo,
          });
        }
        const decisionId = crypto.randomUUID();
        const { masked, fields } = maskInput(body.input);
        store.saveDecision({
          id: decisionId, ruleSet: ruleSet.name, ruleVersion: ruleSet.version,
          engine: engineInfo, input: masked, maskedFields: fields,
          createdAt: new Date().toISOString(),
          status: ev.status, statusDetail: ev.statusDetail || null,
          result: ev.status === 'decided' ? ev.result : null,
          reason: ev.status === 'decided' && ev.result ? (ev.result.reason || null) : null,
          matchedRule: ev.matchedRule || null,
          alsoMatched: ev.alsoMatched || null,
          candidates: ev.candidates || null,
        });
        if (idempotencyKey) store.saveIdempotency(String(idempotencyKey), decisionId, requestHash);
        if (ev.status === 'undecided') {
          const out = {
            decisionId, status: 'undecided', statusDetail: ev.statusDetail,
            ruleVersion: ruleSet.version, engine: engineInfo,
          };
          if (ev.missingFields) out.missingFields = ev.missingFields;
          if (ev.candidates) { out.candidates = ev.candidates; out.matchedRules = ev.matchedRules; }
          return send(res, 200, out);
        }
        const { reason, ...result } = ev.result || {};
        return send(res, 200, {
          decisionId, status: 'decided', result,
          ruleVersion: ruleSet.version, engine: engineInfo,
          reason: reason || null, matchedRule: ev.matchedRule,
          ...(ev.alsoMatched ? { alsoMatched: ev.alsoMatched } : {}),
        });
      }

      if (req.method === 'POST' && parts[0] === 'decisions'
          && (parts[2] === 'human-decision' || parts[2] === 'corrections')) {
        const body = await readBody(req);
        const decision = store.getDecision(parts[1]);
        if (!decision) return send(res, 404, { status: 'error', error: 'decisionId が見つかりません' });
        if (!body.result || typeof body.result !== 'object' || Array.isArray(body.result)) {
          return send(res, 400, { status: 'error', error: 'result がありません' });
        }
        if (!body.actor || String(body.actor).trim() === '') {
          return send(res, 400, { status: 'error', error: 'actor（判断した人）が必須です' });
        }
        // 判断記録は不変。二重判断は 409、訂正は /corrections で新規記録として積む
        if (parts[2] === 'human-decision' && decision.humanDecision) {
          return send(res, 409, {
            status: 'error',
            error: 'この判定には既に人間判断が記録されています。訂正は POST /decisions/{id}/corrections で新規記録として行ってください',
          });
        }
        if (parts[2] === 'corrections' && !decision.humanDecision) {
          return send(res, 400, { status: 'error', error: '訂正対象の人間判断がまだありません' });
        }
        const r = applyHumanDecision(decision, {
          ...body,
          // 訂正は例外判断として扱う（理由コード＋補足必須）
          ...(parts[2] === 'corrections'
            ? { kind: 'exception', supersedes: decision.humanDecision.id } : {}),
        });
        if (r.error) return send(res, 400, { status: 'error', kind: r.kind, error: r.error });
        return send(res, 200, { decisionId: decision.id, status: decision.status, humanDecision: r.humanDecision });
      }

      if (req.method === 'POST' && parts[0] === 'decisions' && parts[2] === 'replay') {
        const body = await readBody(req);
        const decision = store.getDecision(parts[1]);
        if (!decision) return send(res, 404, { status: 'error', error: 'decisionId が見つかりません' });
        // Historical（当時の版で再現）と Current（現行版で再評価）を混同しない。
        // 既定は historical。current は「今のルールならどうなるか」の確認用で、
        // 記録の再現ではないことを応答の mode で明示する
        const mode = body.mode || 'historical';
        if (!['historical', 'current'].includes(mode)) {
          return send(res, 400, { status: 'error', error: 'mode は historical / current のいずれかです' });
        }
        const ruleSet = mode === 'historical'
          ? store.ruleSetVersion(decision.ruleSet, decision.ruleVersion)
          : store.currentRuleSet(decision.ruleSet);
        if (!ruleSet) return send(res, 404, { status: 'error', error: '対象のルール版が見つかりません' });
        const v = validateInput(ruleSet, decision.input);
        let ev;
        try {
          ev = v.missing
            ? { status: 'undecided', statusDetail: 'missing-input' }
            : await evaluateWithContract(ruleSet, decision.input);
        } catch (e) {
          return send(res, 502, { status: 'error', statusDetail: 'engine-error', error: e.message, mode });
        }
        const reproduced = mode === 'historical'
          ? ev.status === decision.status
            && (ev.statusDetail || null) === (decision.statusDetail || null)
            && JSON.stringify(ev.result || null) === JSON.stringify(decision.result || null)
          : null; // current は再現判定の対象外
        const changed = ev.status !== decision.status
          || JSON.stringify(ev.result || null) !== JSON.stringify(decision.result || null);
        return send(res, 200, {
          decisionId: decision.id, mode,
          recordedRuleVersion: decision.ruleVersion,
          evaluatedRuleVersion: ruleSet.version,
          recorded: { status: decision.status, statusDetail: decision.statusDetail, result: decision.result },
          replayed: { status: ev.status, statusDetail: ev.statusDetail || null, result: ev.result || null },
          reproduced, changed,
        });
      }

      if (req.method === 'GET' && parts[0] === 'decisions' && parts[1]) {
        const decision = store.getDecision(parts[1]);
        if (!decision) return send(res, 404, { status: 'error', error: 'decisionId が見つかりません' });
        return send(res, 200, decision);
      }

      // ---- 未判定キュー ----
      if (req.method === 'GET' && url.pathname === '/undecided') {
        const ruleSet = url.searchParams.get('ruleSet');
        if (!ruleSet) return send(res, 400, { status: 'error', error: 'ruleSet が必要です' });
        const uq = undecidedGroups(ruleSet);
        if (!uq) return send(res, 404, { status: 'error', error: 'ルールセットが登録されていません' });
        return send(res, 200, { ruleSet, groups: uq.groups, aging: agingSummary(uq.decisions) });
      }

      if (parts[0] === 'undecided' && parts[1] === 'groups' && parts[2]) {
        const groupId = parts[2];
        if (!keyFromGroupId(groupId)) {
          return send(res, 400, { status: 'error', error: 'groupId が不正です' });
        }
        if (req.method === 'GET' && !parts[3]) {
          const ruleSet = url.searchParams.get('ruleSet');
          if (!ruleSet) return send(res, 400, { status: 'error', error: 'ruleSet が必要です' });
          const uq = undecidedGroups(ruleSet);
          if (!uq) return send(res, 404, { status: 'error', error: 'ルールセットが登録されていません' });
          const group = uq.groups.find((g) => g.groupId === groupId);
          if (!group) return send(res, 404, { status: 'error', error: 'グループが見つかりません' });
          const byId = new Map(uq.decisions.map((d) => [d.id, d]));
          return send(res, 200, { ruleSet, group, decisions: group.decisionIds.map((id) => byId.get(id)) });
        }
        if (req.method === 'POST' && parts[3] === 'human-decision') {
          const body = await readBody(req);
          if (!body.ruleSet) return send(res, 400, { status: 'error', error: 'ruleSet が必要です' });
          if (!body.result || typeof body.result !== 'object' || Array.isArray(body.result)) {
            return send(res, 400, { status: 'error', error: 'result がありません' });
          }
          if (!body.actor || String(body.actor).trim() === '') {
            return send(res, 400, { status: 'error', error: 'actor（判断した人）が必須です' });
          }
          // 対象固定: 一括判断は、画面で確認した対象IDを明示させる。
          // 「今ある全件」を暗黙に対象にすると、確認後に増えた案件まで
          // まとめて承認してしまうため（レビュー反映）
          if (!Array.isArray(body.decisionIds) || body.decisionIds.length === 0) {
            return send(res, 400, {
              status: 'error',
              error: 'decisionIds（確認済みの対象ID一覧）が必須です。GET /undecided/groups/{groupId} で対象を確認してから送ってください',
            });
          }
          const uq = undecidedGroups(body.ruleSet);
          if (!uq) return send(res, 404, { status: 'error', error: 'ルールセットが登録されていません' });
          const group = uq.groups.find((g) => g.groupId === groupId);
          if (!group) return send(res, 404, { status: 'error', error: 'グループが見つかりません' });
          const byId = new Map(uq.decisions.map((d) => [d.id, d]));
          const targets = [];
          for (const id of body.decisionIds) {
            const d = byId.get(id);
            if (!d || !group.decisionIds.includes(id)) {
              return send(res, 400, { status: 'error', error: `対象 ${id} はこのグループに含まれていません` });
            }
            if (d.humanDecision) {
              // 二重処理防止: 1件でも判断済みなら全体を止める（部分確定しない）
              return send(res, 409, {
                status: 'error',
                error: `対象 ${id} は既に判断済みです。一括判断は全体を中止しました`,
              });
            }
            targets.push(d);
          }
          // 共通理由（reasonCode / reasonNote）と個別補足（perDecisionNotes）を分ける。
          // 記録は1件ずつ残り、個別補足はその件の補足に追記される
          const perNotes = body.perDecisionNotes || {};
          const bodyFor = (d) => ({
            ...body,
            reasonNote: [body.reasonNote, perNotes[d.id]].filter(Boolean).join(' / ') || undefined,
          });
          for (const d of targets) {
            const ruleSet = store.ruleSetVersion(d.ruleSet, d.ruleVersion);
            const v = validateHumanDecision(d, bodyFor(d), ruleSet && ruleSet.reasonPolicy);
            if (v.error) return send(res, 400, { status: 'error', kind: v.kind, error: v.error });
          }
          // 全件を1トランザクションで記録する（途中失敗で半分だけ付かない）
          const applied = store.transaction(() => targets.map((d) => {
            applyHumanDecision(d, bodyFor(d));
            return d.id;
          }));
          store.appendAudit({
            ruleSet: body.ruleSet, event: 'group-human-decision', actor: body.actor,
            detail: { groupId, appliedCount: applied.length },
          });
          return send(res, 200, { groupId, appliedDecisionIds: applied });
        }
      }

      // ---- 統計・監査 ----
      if (req.method === 'GET' && url.pathname === '/stats') {
        const ruleSet = url.searchParams.get('ruleSet');
        if (!ruleSet) return send(res, 400, { status: 'error', error: 'ruleSet が必要です' });
        return send(res, 200, store.stats(ruleSet, url.searchParams.get('ruleVersion') || null));
      }
      if (req.method === 'GET' && url.pathname === '/audit/verify') {
        return send(res, 200, store.verifyAudit());
      }
      if (req.method === 'GET' && url.pathname === '/audit') {
        return send(res, 200, {
          audit: store.listAudit(url.searchParams.get('ruleSet') || null, url.searchParams.get('limit')),
        });
      }

      // ---- 通知出口（生成まで。実送信はしない） ----
      if (req.method === 'GET' && url.pathname === '/notifications/feed.xml') {
        const ruleSet = url.searchParams.get('ruleSet');
        if (!ruleSet) return send(res, 400, { status: 'error', error: 'ruleSet が必要です' });
        const rss = plugins.notifiers.rss;
        try {
          const body = rss.format(notificationEvents(ruleSet), { title: `Quintari: ${ruleSet}` });
          res.writeHead(200, { 'Content-Type': rss.contentType });
          return res.end(body);
        } catch (e) {
          // 通知の失敗で判断処理を巻き戻さない。ここは生成だけなので 500 を返すに留める
          return send(res, 500, { status: 'error', error: `通知フィード生成に失敗: ${e.message}` });
        }
      }
      if (req.method === 'GET' && url.pathname === '/notifications/messages') {
        const ruleSet = url.searchParams.get('ruleSet');
        if (!ruleSet) return send(res, 400, { status: 'error', error: 'ruleSet が必要です' });
        try {
          return send(res, 200, plugins.notifiers.message.format(notificationEvents(ruleSet)));
        } catch (e) {
          return send(res, 500, { status: 'error', error: `通知メッセージ生成に失敗: ${e.message}` });
        }
      }

      // ---- ルールセット ----
      if (parts[0] === 'rule-sets' && parts[1]) {
        const name = parts[1];
        if (!RULE_SET_NAME_RE.test(name)) {
          return send(res, 400, { status: 'error', error: 'ルールセット名が不正です（英数字と ._- 、64文字まで）' });
        }

        if (req.method === 'GET' && !parts[2]) {
          const current = store.currentRuleSet(name);
          if (!current) return send(res, 404, { status: 'error', error: 'ルールセットが登録されていません' });
          return send(res, 200, {
            name, currentVersion: current.version, importedAt: current.importedAt,
            versions: store.listVersions(name),
            inputSchema: current.inputSchema,
            analysis: current.analysis,
            reasonPolicy: current.reasonPolicy || DEFAULT_REASON_POLICY,
            reasonCodes: REASON_CODES,
            settings: store.getSettings(name) || { ...DEFAULT_SETTINGS },
          });
        }

        if (parts[2] === 'settings' && (req.method === 'GET' || req.method === 'PUT')) {
          if (req.method === 'GET') {
            return send(res, 200, { ruleSet: name, settings: store.getSettings(name) || { ...DEFAULT_SETTINGS } });
          }
          const body = await readBody(req);
          const { settings, error } = normalizeSettings(body);
          if (error) return send(res, 400, { status: 'error', error });
          const saved = store.saveSettings(name, settings);
          store.appendAudit({ ruleSet: name, event: 'settings-updated', actor: body.actor, detail: settings });
          return send(res, 200, { ruleSet: name, settings: saved });
        }

        if (req.method === 'GET' && parts[2] === 'proposals' && parts[3] === 'schedule') {
          const settings = store.getSettings(name) || { ...DEFAULT_SETTINGS };
          const proposals = store.listProposals(name);
          const lastProposalAt = proposals.length ? proposals[proposals.length - 1].createdAt : null;
          const uq = undecidedGroups(name);
          return send(res, 200, {
            ruleSet: name,
            schedule: proposalSchedule(settings, lastProposalAt),
            // 優先候補: 未判定の多いグループから（決定 2026-12-18）
            priorityGroups: uq ? uq.groups.filter((g) => g.openCount > 0).slice(0, 10) : [],
          });
        }

        if (req.method === 'POST' && parts[2] === 'proposals' && parts[3] === 'generate') {
          const body = await readBody(req);
          const uq = undecidedGroups(name);
          if (!uq) return send(res, 404, { status: 'error', error: 'ルールセットが登録されていません' });
          // Pluginは下書きを返すだけ。記録は proposed 状態で、承認・反映は人間がする
          // Pluginへは読み取り専用の写しだけを渡す（Storeへの参照は渡さない）。
          // Pluginは提案の下書きを返すだけで、承認・反映は本体と人間が行う
          const context = Object.freeze({
            ruleSet: name,
            baseVersion: uq.current.version,
            groups: Object.freeze(JSON.parse(JSON.stringify(uq.groups))),
            decisions: Object.freeze(JSON.parse(JSON.stringify(uq.decisions))),
          });
          const drafts = plugins.proposer.propose(context);
          const created = [];
          for (const draft of drafts) {
            if (!Array.isArray(draft.evidenceDecisionIds) || draft.evidenceDecisionIds.length === 0) continue;
            created.push(store.saveProposal({
              id: crypto.randomUUID(), ruleSet: name,
              baseVersion: uq.current.version, title: draft.title,
              change: draft.change, rationale: draft.rationale || null,
              evidenceDecisionIds: draft.evidenceDecisionIds, status: 'proposed',
              createdBy: body.actor || plugins.proposer.name, source: 'ai',
              createdAt: new Date().toISOString(),
            }));
          }
          store.appendAudit({
            ruleSet: name, event: 'proposals-generated', actor: body.actor,
            detail: { proposer: plugins.proposer.name, created: created.length },
          });
          return send(res, 201, { ruleSet: name, proposals: created });
        }

        if (req.method === 'POST' && parts[2] === 'import') {
          const body = await readBody(req);
          if (!body.excelBase64 || typeof body.excelBase64 !== 'string') {
            return send(res, 400, { status: 'error', error: 'excelBase64 がありません' });
          }
          // proposalIds を付けた取り込みは、全提案が承認済みのときだけ通る。
          // 承認なしの提案を混ぜると取り込み全体が止まり、前の版が使われ続ける
          const proposalIds = Array.isArray(body.proposalIds) ? body.proposalIds : [];
          const proposals = [];
          for (const pid of proposalIds) {
            const p = store.getProposal(pid);
            if (!p) return send(res, 400, { status: 'error', error: `提案 ${pid} が見つかりません` });
            if (p.ruleSet !== name) {
              return send(res, 400, {
                status: 'error',
                error: `提案「${p.title}」はルールセット ${p.ruleSet} 向けで、${name} には反映できません`,
              });
            }
            if (p.status !== 'approved') {
              return send(res, 400, {
                status: 'error',
                error: `提案「${p.title}」は ${p.status} のため反映できません（人間承認が必要です）。取り込みは中止され、前の版が使われ続けます`,
                proposalId: pid, proposalStatus: p.status,
              });
            }
            proposals.push(p);
          }
          let converted;
          try {
            converted = plugins.importer.import(Buffer.from(body.excelBase64, 'base64'));
          } catch (e) {
            const body400 = { status: 'error', error: `Excel変換に失敗: ${e.message}` };
            if (e.problems) body400.problems = e.problems;
            return send(res, 400, body400);
          }
          // 重なり・穴の分析（決定 2026-12-18）。重なりは既定で取り込みを止める。
          // 意図的な例外行などを通す場合は allowOverlaps と理由の明示が必要で、監査に残る
          const analysis = analyzeRules(converted.rules || [], converted.inputSchema);
          if (analysis.overlaps.length > 0 && body.allowOverlaps !== true) {
            return send(res, 400, {
              status: 'error',
              error: '条件の重なり（同じ入力に当たり結果が食い違う行）があるため取り込みを止めました。直すか、意図的なら allowOverlaps と overlapReason を付けてください。前の版が使われ続けます',
              overlaps: analysis.overlaps, warnings: analysis.warnings,
            });
          }
          if (analysis.overlaps.length > 0
              && (!body.overlapReason || String(body.overlapReason).trim() === ''
                || !body.actor || String(body.actor).trim() === '')) {
            return send(res, 400, {
              status: 'error',
              error: '重なりを許可する場合は overlapReason（なぜ意図的か）と actor（許可した人）が必須です',
              overlaps: analysis.overlaps,
            });
          }
          try {
            plugins.engine.validate(converted);
          } catch (e) {
            return send(res, 400, { status: 'error', error: `ルールとして不正です: ${e.message}` });
          }
          const { version, importedAt } = store.importRuleSet(
            name, converted.jdm, converted.inputSchema, converted.ruleMeta, body.reasonPolicy, analysis);
          for (const p of proposals) {
            store.transitionProposal(p.id, 'applied', { appliedVersion: version });
          }
          store.appendAudit({
            ruleSet: name, event: 'rule-set-imported', actor: body.actor,
            detail: {
              version, ruleCount: converted.ruleMeta.length,
              overlaps: analysis.overlaps.length,
              ...(analysis.overlaps.length > 0 ? { overlapReason: body.overlapReason } : {}),
              appliedProposalIds: proposals.map((p) => p.id),
            },
          });
          return send(res, 200, {
            name, version, importedAt,
            ruleCount: converted.ruleMeta.length, inputSchema: converted.inputSchema,
            // 穴は警告として返すだけ（未判定キューで受ける）
            warnings: analysis.warnings,
            overlaps: analysis.overlaps,
            sameResultOverlaps: analysis.sameResultOverlaps,
            ...(proposals.length > 0 ? { appliedProposalIds: proposals.map((p) => p.id) } : {}),
          });
        }
      }

      // ---- 提案 ----
      if (req.method === 'POST' && url.pathname === '/proposals') {
        const body = await readBody(req);
        if (!body.ruleSet || !body.title || !body.change || typeof body.change !== 'object') {
          return send(res, 400, { status: 'error', error: 'ruleSet / title / change が必要です' });
        }
        const evidence = body.evidenceDecisionIds;
        if (!Array.isArray(evidence) || evidence.length === 0) {
          return send(res, 400, {
            status: 'error',
            error: 'evidenceDecisionIds（根拠となった判定IDの一覧）が必須です。根拠のない提案は受け付けません',
          });
        }
        const missingEvidence = evidence.filter((id) => !store.getDecision(id));
        if (missingEvidence.length > 0) {
          return send(res, 400, { status: 'error', error: `根拠の判定IDが見つかりません: ${missingEvidence.join(', ')}` });
        }
        // 提案には対象ルール版を持たせる（承認時の競合検証のため）。
        // 省略時は現在の版。存在しない版は受け付けない
        const current = store.currentRuleSet(body.ruleSet);
        if (!current) {
          return send(res, 400, { status: 'error', error: `ルールセット "${body.ruleSet}" が登録されていません` });
        }
        const baseVersion = body.baseVersion || current.version;
        if (!store.ruleSetVersion(body.ruleSet, baseVersion)) {
          return send(res, 400, { status: 'error', error: `対象ルール版 ${baseVersion} が存在しません` });
        }
        const proposal = store.saveProposal({
          id: crypto.randomUUID(), ruleSet: body.ruleSet,
          baseVersion, title: body.title,
          change: body.change, rationale: body.rationale || null,
          evidenceDecisionIds: evidence, status: 'proposed',
          createdBy: body.createdBy || null,
          source: body.source === 'ai' ? 'ai' : 'human',
          createdAt: new Date().toISOString(),
        });
        store.appendAudit({
          ruleSet: body.ruleSet, event: 'proposal-created', actor: body.createdBy,
          detail: { proposalId: proposal.id, source: proposal.source },
        });
        return send(res, 201, proposal);
      }

      if (req.method === 'GET' && url.pathname === '/proposals') {
        return send(res, 200, { proposals: store.listProposals(url.searchParams.get('ruleSet') || null) });
      }
      if (req.method === 'GET' && parts[0] === 'proposals' && parts[1] && !parts[2]) {
        const proposal = store.getProposal(parts[1]);
        if (!proposal) return send(res, 404, { status: 'error', error: 'proposalId が見つかりません' });
        return send(res, 200, proposal);
      }
      if (req.method === 'GET' && parts[0] === 'proposals' && parts[1] && parts[2] === 'evidence') {
        const proposal = store.getProposal(parts[1]);
        if (!proposal) return send(res, 404, { status: 'error', error: 'proposalId が見つかりません' });
        return send(res, 200, await proposalEvidence(proposal));
      }
      if (req.method === 'POST' && parts[0] === 'proposals'
          && (parts[2] === 'approve' || parts[2] === 'reject')) {
        const body = await readBody(req);
        if (!body.actor || String(body.actor).trim() === '') {
          return send(res, 400, { status: 'error', error: 'actor（承認・却下した人）が必須です' });
        }
        if (parts[2] === 'approve') {
          const proposal = store.getProposal(parts[1]);
          if (!proposal) return send(res, 404, { status: 'error', error: 'proposalId が見つかりません' });
          // 提案者と承認者を分ける（AIが自分の提案を承認する形を防ぐ）
          if (proposal.createdBy && proposal.createdBy === body.actor) {
            return send(res, 403, { status: 'error', error: '提案者と承認者は分けてください' });
          }
          // 根拠（件数・replay差分）を見た証跡が必須
          const evidence = await proposalEvidence(proposal);
          if (body.evidenceDigest !== evidence.evidenceDigest) {
            return send(res, 400, {
              status: 'error',
              error: '承認には根拠の確認が必須です。GET /proposals/{id}/evidence で根拠判断の件数とreplay差分を確認し、evidenceDigest を付けて承認してください',
              evidence: {
                evidenceCount: evidence.evidenceCount, judgedCount: evidence.judgedCount,
                byReasonCode: evidence.byReasonCode, replayDiffCount: evidence.replayDiffCount,
                baseVersion: evidence.baseVersion, currentVersion: evidence.currentVersion,
              },
            });
          }
          // 対象版が現行版とずれている提案は承認できない（競合検証）
          if (evidence.versionConflict) {
            return send(res, 409, {
              status: 'error',
              error: `提案の対象版 ${evidence.baseVersion} は現行版 ${evidence.currentVersion} と異なります。現行版を前提に提案し直してください`,
            });
          }
        }
        const to = parts[2] === 'approve' ? 'approved' : 'rejected';
        const r = store.transitionProposal(parts[1], to, {
          reviewedBy: body.actor, reviewedAt: new Date().toISOString(),
          reviewNote: body.note || null,
        });
        if (r.error === 'not-found') return send(res, 404, { status: 'error', error: 'proposalId が見つかりません' });
        if (r.error === 'invalid-transition') {
          return send(res, 409, {
            status: 'error',
            error: `提案は ${r.from} のため ${r.to} へ遷移できません（承認・却下は proposed のときだけ）`,
          });
        }
        store.appendAudit({
          ruleSet: r.proposal.ruleSet, event: `proposal-${to}`, actor: body.actor,
          detail: { proposalId: r.proposal.id },
        });
        return send(res, 200, r.proposal);
      }

      return send(res, 404, { status: 'error', error: 'not found' });
    } catch (e) {
      return send(res, 500, { status: 'error', error: String((e && e.message) || e) });
    }
  });

  server.quintariStore = store;
  server.quintariPlugins = plugins;
  return server;
}

module.exports = { createServer, defaultPlugins, validateInput };
