// Quintari 起動口: node src/index.js（PORT / QUINTARI_DB / QUINTARI_API_TOKEN は環境変数）
// 既定は 127.0.0.1 待ち受け。業務の外に置く前提でも、公開範囲は運用側が決めること。
// 外に出す場合は QUINTARI_API_TOKEN を設定し、TLS終端を用意すること（docs/security.md）
const { createServer } = require('./api/server');

const port = Number(process.env.PORT || 3939);
const host = process.env.HOST || '127.0.0.1';
const server = createServer({
  dbPath: process.env.QUINTARI_DB || __dirname + '/../data/quintari.db',
});
server.listen(port, host, () => {
  console.log(`Quintari listening on http://${host}:${port}`);
});
