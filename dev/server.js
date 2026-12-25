'use strict';
// Runs the real function on this machine with a fake Catalyst. Data is in memory.
const http = require('node:http');
const { createFakeCatalyst, catalystHeaders } = require('./fake-catalyst');

const port = Number(process.env.PORT || 3000);
const prefix = '/server/file_share';
process.env.UPLOAD_KEY ||= 'local-upload-key-not-for-real-use';
process.env.BUCKET = 'local-bucket';

async function main() {
  const fake = createFakeCatalyst({ tables: require('./schema'), buckets: ['local-bucket'] });
  await fake.start();
  fake.publicUrl = `http://127.0.0.1:${port}`;
  const handler = require('../functions/file_share');
  http.createServer((req, res) => {
    if (req.url.startsWith('/_signed/')) return fake.handle(req, res);
    if (!req.url.startsWith(prefix)) {
      res.writeHead(302, { Location: `${prefix}/` });
      return res.end();
    }
    req.url = req.url.slice(prefix.length) || '/';
    Object.assign(req.headers, catalystHeaders);
    return handler(req, res);
  }).listen(port, '127.0.0.1', () => {
    console.log(`http://127.0.0.1:${port}${prefix}/`);
    console.log(`Upload key: ${process.env.UPLOAD_KEY}`);
  });
}
main();
