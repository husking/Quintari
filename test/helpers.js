// テスト共通: 一時DBでサーバーを起動し、fetchで叩く
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createServer } = require('../src/api/server');

async function startTestServer(options = {}) {
  const dbPath = path.join(os.tmpdir(), `quintari-test-${process.pid}-${Date.now()}-${Math.random()}.db`);
  const server = createServer({
    dbPath, apiToken: options.apiToken || null, plugins: options.plugins,
    maskFields: options.maskFields, engineTimeoutMs: options.engineTimeoutMs,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  async function call(method, p, body, headers = {}) {
    const res = await fetch(base + p, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, json, text, headers: res.headers };
  }
  async function close() {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dbPath, { force: true });
  }
  return { server, base, call, close };
}

module.exports = { startTestServer };
