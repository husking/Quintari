// 通知出口Plugin: RSS / メッセージ形式の生成（実送信はしない）
// 決定（2026-12-22）: Quintariは業務の外に置き、外へはRSSやメッセージで
// 「いまこんなのあるよ」と知らせる入口だけ用意する。
// 画面の見せ方・誰にどう知らせるかは業務側が考える。
// したがってここは「フィード/メッセージの形に整える」までで、
// 送信先・送信タイミング・宛先管理は持たない。
// イベントの形（本体が渡す）: { id, title, summary, at, link? }

function escapeXml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function createRssNotifier() {
  return {
    kind: 'notifier',
    name: 'rss',
    version: '0.1.0',
    contentType: 'application/rss+xml; charset=utf-8',
    // RSS 2.0 フィードを生成する。業務側はこれを定期取得して自前の画面に出す想定
    format(events, { title = 'Quintari', description = 'Quintari からのお知らせ' } = {}) {
      const items = events.map((e) => [
        '    <item>',
        `      <title>${escapeXml(e.title)}</title>`,
        `      <description>${escapeXml(e.summary)}</description>`,
        `      <guid isPermaLink="false">${escapeXml(e.id)}</guid>`,
        `      <pubDate>${new Date(e.at).toUTCString()}</pubDate>`,
        ...(e.link ? [`      <link>${escapeXml(e.link)}</link>`] : []),
        '    </item>',
      ].join('\n')).join('\n');
      return [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<rss version="2.0">',
        '  <channel>',
        `    <title>${escapeXml(title)}</title>`,
        `    <description>${escapeXml(description)}</description>`,
        items,
        '  </channel>',
        '</rss>',
        '',
      ].join('\n');
    },
  };
}

function createMessageNotifier() {
  return {
    kind: 'notifier',
    name: 'message',
    version: '0.1.0',
    contentType: 'application/json; charset=utf-8',
    // チャット等へ流すための素のメッセージ一覧。送信そのものは業務側の仕事
    format(events) {
      return {
        messages: events.map((e) => ({
          id: e.id,
          text: `${e.title}\n${e.summary}`,
          at: e.at,
          ...(e.link ? { link: e.link } : {}),
        })),
      };
    },
  };
}

module.exports = { createRssNotifier, createMessageNotifier, escapeXml };
