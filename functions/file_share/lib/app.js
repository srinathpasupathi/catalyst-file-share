'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { AppError, sameSecret } = require('./rules');
const { createShares } = require('./shares');

const MAX_BODY_BYTES = 8 * 1024;
const pages = { '/': loadPage('upload.html'), '/d': loadPage('download.html') };

function createHandler({ connect, config, now, log = console }) {
  return async (req, res) => {
    try {
      const route = new URL(req.url, 'http://local').pathname.replace(/\/+$/, '') || '/';
      if (req.method === 'GET' && Object.hasOwn(pages, route)) return sendPage(res, pages[route]);
      if (req.method !== 'POST') throw new AppError(404, 'not_found', 'No such route');
      // Refuse to run half configured, above all with an empty upload key.
      if (config.problems.length) throw new Error(`Settings: ${config.problems.join('; ')}`);

      const shares = async () => createShares({ store: await connect(req, config), config, now, log });

      // Routes for people who have a link. The token in the body is their key.
      if (route === '/api/info') {
        const { token } = await readJson(req);
        return send(res, 200, await (await shares()).info(token));
      }
      if (route === '/api/download') {
        const { token, password } = await readJson(req);
        return send(res, 200, await (await shares()).download(token, password));
      }

      // Everything below is for the owner.
      if (!sameSecret(req.headers['x-upload-key'], config.uploadKey)) throw new AppError(401, 'wrong_key', 'Wrong upload key');
      if (route === '/api/shares') return send(res, 201, await (await shares()).create(await readJson(req)));
      if (route === '/api/cleanup') return send(res, 200, await (await shares()).cleanup());
      const [, id, action] = /^\/api\/shares\/([^/]+)\/(complete|revoke)$/.exec(route) || [];
      if (action) return send(res, 200, await (await shares())[action](id));
      throw new AppError(404, 'not_found', 'No such route');
    } catch (err) {
      if (err instanceof AppError) return send(res, err.status, { error: err.code, message: err.message });
      // The SDK rejects with plain objects, so there may be no stack. Keep the details in the log.
      log.error(`file_share failed: ${(err && (err.statusCode || '')) || ''} ${(err && err.code) || ''} ${err && err.message}`);
      return send(res, 500, { error: 'server_error', message: 'Something went wrong. Please try again.' });
    }
  };
}

async function readJson(req) {
  if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) {
    throw new AppError(415, 'not_json', 'Send Content-Type: application/json');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= MAX_BODY_BYTES) chunks.push(chunk);
  }
  if (size > MAX_BODY_BYTES) throw new AppError(413, 'body_too_large', 'The request is too large');
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new AppError(400, 'bad_json', 'The body is not valid JSON');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new AppError(400, 'bad_json', 'The body must be a JSON object');
  return body;
}

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(body));
}

// The pages allow only their own inline script and style. The upload goes to the
// Stratus address of your data centre, so connections to https are allowed.
function loadPage(file) {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', file), 'utf8');
  const hash = (tag) => `'sha256-${crypto.createHash('sha256').update(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(html)[1]).digest('base64')}'`;
  return {
    html,
    csp: `default-src 'none'; script-src ${hash('script')}; style-src ${hash('style')}; connect-src 'self' https:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  };
}

function sendPage(res, page) {
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': page.csp,
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-cache',
  });
  res.end(page.html);
}

module.exports = { createHandler };
