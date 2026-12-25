'use strict';
const http = require('node:http');
const { createFakeCatalyst, catalystHeaders } = require('../dev/fake-catalyst');
const { connect } = require('../functions/file_share/lib/store');
const { createHandler } = require('../functions/file_share/lib/app');
const { readConfig } = require('../functions/file_share/lib/rules');

const KEY = 'test-upload-key-0123456789';

// The real function and the real SDK packages, against the fake.
async function start(t, env = {}) {
  const clock = { offset: 0 };
  const now = () => Date.now() + clock.offset;
  const fake = createFakeCatalyst({ tables: require('../dev/schema'), buckets: ['files'], now });
  await fake.start();
  const logs = [];
  const config = readConfig({ UPLOAD_KEY: KEY, BUCKET: 'files', MAX_UPLOAD_MB: '0.001', ...env });
  const handler = createHandler({ connect, config, now, log: { error: (line) => logs.push(line) } });
  const server = http.createServer((req, res) => {
    Object.assign(req.headers, catalystHeaders);
    handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await fake.stop();
  });
  const url = `http://127.0.0.1:${server.address().port}`;

  const app = {
    fake, clock, logs, url,
    row: () => fake.rows.Shares[0],
    async post(path, body, headers = { 'x-upload-key': KEY }) {
      const res = await fetch(url + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: typeof body === 'string' ? body : JSON.stringify(body || {}),
      });
      return { status: res.status, body: await res.json() };
    },
    put: (uploadUrl, content, headers = {}) => fetch(uploadUrl, {
      method: 'PUT', headers: { 'Content-Type': 'application/octet-stream', ...headers }, body: content,
    }),
    // Goes all the way to a working link.
    async share(options = {}, content = 'hello') {
      const created = await app.post('/api/shares', { name: 'report.pdf', size: content.length, ...options });
      if (created.status !== 201) throw new Error(JSON.stringify(created.body));
      await app.put(created.body.uploadUrl, content);
      const completed = await app.post(`/api/shares/${created.body.id}/complete`);
      if (completed.status !== 200) throw new Error(JSON.stringify(completed.body));
      return { ...created.body, token: created.body.link.slice(2) };
    },
    download: (token, password) => app.post('/api/download', { token, password }, {}),
  };
  return app;
}

module.exports = { start, KEY };
