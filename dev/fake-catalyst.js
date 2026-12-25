'use strict';
// A small in-memory stand-in for the Catalyst REST calls that lib/store.js makes,
// so the real @zcatalyst packages run in the tests and in `npm run dev`.
// It copies the documented behaviour that the code relies on. It is not proof of
// how the real service behaves.
const http = require('node:http');
const crypto = require('node:crypto');
const zlib = require('node:zlib');

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

function createFakeCatalyst({ tables = {}, buckets = [], now = Date.now }) {
  const fake = {
    rows: Object.fromEntries(Object.keys(tables).map((name) => [name, []])),
    objects: new Map(),
    log: [],
    // Tests set this to break things: 'drop' does the work and loses the answer,
    // { status, code } refuses. May be async.
    intercept: () => undefined,
  };
  let nextId = 1000;

  // ---- Data Store ----
  function check(table, row, self) {
    for (const [column, value] of Object.entries(row)) {
      const spec = tables[table][column];
      if (!spec) throw fail(400, 'INVALID_COLUMN', `No column ${column} in ${table}`);
      if (spec.max && String(value).length > spec.max) throw fail(400, 'INVALID_INPUT', `${column} is too long`);
      if (spec.type === 'bigint' && !/^-?\d+$/.test(String(value))) throw fail(400, 'INVALID_INPUT', `${column} must be a number`);
      if (spec.unique && fake.rows[table].some((r) => r !== self && r[column] === String(value))) {
        throw fail(409, 'DUPLICATE_VALUE', 'The value already exists');
      }
    }
  }

  const OPERATORS = {
    '=': (a, b) => a === b, '!=': (a, b) => a !== b, '<': (a, b) => a < b, '>': (a, b) => a > b, '>=': (a, b) => a >= b,
  };
  function matching(table, where) {
    const parts = where ? where.split(' AND ') : [];
    if (parts.length > 5) throw fail(400, 'ZCQL_ERROR', 'More than five conditions');
    return parts.reduce((rows, part) => {
      const [, column, operator, list, string, number] = /^(\w+) (?:(=|!=|<|>|>=) |IN \((.+)\)$)(?:'([^']*)'|(\d+))?$/.exec(part) || [];
      if (!column || !(column === 'ROWID' || tables[table][column])) throw fail(400, 'ZCQL_ERROR', `The fake cannot run: ${part}`);
      if (list) return rows.filter((r) => list.slice(1, -1).split("','").includes(r[column]));
      return rows.filter((r) => (number === undefined
        // ZCQL ignores upper and lower case here. A unique column does not.
        ? OPERATORS[operator](r[column].toLowerCase(), string.toLowerCase())
        : OPERATORS[operator](BigInt(r[column]), BigInt(number))));
    }, [...fake.rows[table]]);
  }

  // Strict on purpose. An UPDATE picks its rows first and writes a moment later, so the
  // tests fail if somebody uses a conditional UPDATE as a lock, or drops the unique
  // column that a counter depends on.
  async function query(zcql) {
    const update = /^UPDATE (\w+) SET (.+) WHERE (.+)$/.exec(zcql);
    if (update && tables[update[1]]) {
      const [, table, set, where] = update;
      const picked = matching(table, where);
      const hasUnique = Object.values(tables[table]).some((column) => column.unique);
      const before = picked.map((row) => ({ ...row }));
      await new Promise((resolve) => { setTimeout(resolve, 5); });
      return picked.map((row, index) => {
        const base = hasUnique ? row : before[index];
        const changes = Object.fromEntries(set.split(', ').map((part) => {
          const [, column, string, literal, from, sign, by] =
            /^(\w+) = (?:'([^']*)'|(\d+|true|false)|(\w+) ([+-]) (\d+))$/.exec(part) || [];
          if (!column) throw fail(400, 'ZCQL_ERROR', `The fake cannot run: ${part}`);
          return [column, String(string ?? literal ?? (sign === '+' ? Number(base[from]) + Number(by) : Number(base[from]) - Number(by)))];
        }));
        check(table, changes, row);
        return { [table]: { ...Object.assign(row, changes) } };
      });
    }
    const [, columns, table, where, order, limit = '300'] =
      /^SELECT (.+?) FROM (\w+)(?: WHERE (.+?))?(?: ORDER BY (\w+) ASC)?(?: LIMIT (\d+))?$/.exec(zcql) || [];
    if (!tables[table]) throw fail(400, 'ZCQL_ERROR', `The fake cannot run: ${zcql}`);
    if (Number(limit) > 300) throw fail(400, 'ZCQL_ERROR', 'ZCQL CANNOT HAVE MORE THAN 300 ROWS in LIMIT');
    const rows = matching(table, where);
    if (order) rows.sort((a, b) => Number(BigInt(a[order]) - BigInt(b[order])));
    const pick = (row) => (columns === '*' ? { ...row } : Object.fromEntries(columns.split(', ').map((c) => [c, row[c]])));
    return rows.slice(0, Number(limit)).map((row) => ({ [table]: pick(row) }));
  }

  function table(name, ids, method, body) {
    const rows = fake.rows[name];
    if (!rows) throw fail(404, 'INVALID_ID', 'No such table');
    if (method === 'POST') {
      return body.map((row) => {
        check(name, row);
        // Data Store answers with text.
        const asText = Object.entries(row).map(([k, v]) => [k, String(v)]);
        const saved = { ...Object.fromEntries(asText), ROWID: String(nextId++) };
        rows.push(saved);
        return { ...saved };
      });
    }
    if (method === 'DELETE') {
      fake.rows[name] = rows.filter((r) => !ids.includes(r.ROWID));
      return [];
    }
    throw fail(400, 'BAD_REQUEST', `The fake does not know ${method} on a table`);
  }

  // ---- Stratus ----
  const secret = crypto.randomBytes(16);
  const signature = (text) => crypto.createHmac('sha256', secret).update(text).digest('hex');
  function signedUrl(method, key, seconds) {
    if (!(seconds >= 30 && seconds <= 7 * 24 * 3600)) throw fail(400, 'INVALID_INPUT', 'Bad expiry');
    const until = now() + seconds * 1000;
    return `${fake.publicUrl || fake.url}/_signed/${key}?method=${method}&until=${until}&signature=${signature(`${method} ${key} ${until}`)}`;
  }

  function bucket(method, path, qs, body) {
    if (!buckets.includes(qs.get('bucket_name'))) throw fail(404, 'bucket_not_found', 'No such bucket');
    const key = qs.get('object_key');
    const details = (k) => {
      const object = fake.objects.get(k);
      if (!object) throw fail(404, 'key_not_found', 'No such object');
      return { key: k, size: object.body.length, content_type: object.type };
    };
    switch (`${method} ${path}`) {
      case 'PUT /bucket/object/signed-url':
      case 'GET /bucket/object/signed-url':
        return { signature: signedUrl(method, key, Number(qs.get('expiry_in_seconds'))) };
      case 'GET /bucket/object':
        // This call can give the size after compression. The listing gives the real one.
        return { ...details(key), size: zlib.gzipSync(fake.objects.get(key)?.body || '').length };
      case 'PATCH /bucket/object': {
        const from = qs.get('current_key');
        details(from);
        fake.objects.set(qs.get('rename_to'), fake.objects.get(from));
        fake.objects.delete(from);
        return { current_key: from, rename_to: qs.get('rename_to'), message: 'Rename successful' };
      }
      case 'PUT /bucket/object':
        for (const o of body.objects) fake.objects.delete(o.key);
        return { message: 'Object Deletion successful.' };
      case 'DELETE /bucket/object/prefix':
        for (const k of fake.objects.keys()) if (k.startsWith(qs.get('prefix'))) fake.objects.delete(k);
        return { path: qs.get('prefix'), message: 'Path deletion scheduled' };
      case 'GET /bucket/objects': {
        const keys = [...fake.objects.keys()].filter((k) => k.startsWith(qs.get('prefix')));
        return { key_count: keys.length, contents: keys.slice(0, Number(qs.get('max_keys') || 1000)).map(details) };
      }
      default:
        throw fail(400, 'BAD_REQUEST', `The fake does not know ${method} ${path}`);
    }
  }

  // What a browser sees: upload to and download from a signed URL.
  function signed(req, res, url, body) {
    const key = decodeURIComponent(url.pathname.replace('/_signed/', ''));
    const q = url.searchParams;
    const genuine = q.get('signature') === signature(`${q.get('method')} ${key} ${q.get('until')}`);
    const answer = (status, text = '', headers = {}) => { res.writeHead(status, headers); res.end(text); };
    if (!genuine || q.get('method') !== req.method || Number(q.get('until')) < now()) return answer(403, 'Not allowed');
    if (req.method === 'PUT') {
      if (!req.headers['content-type']) return answer(400, 'No content type');
      if (fake.objects.has(key) && req.headers.overwrite !== 'true') return answer(409, 'key_already_exists');
      fake.objects.set(key, { body, type: req.headers['content-type'] });
      return answer(200);
    }
    const object = fake.objects.get(key);
    return object ? answer(200, object.body, { 'Content-Type': object.type }) : answer(404);
  }

  fake.handle = async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const url = new URL(req.url, 'http://local');
    if (url.pathname.startsWith('/_signed/')) return signed(req, res, url, raw);

    const path = url.pathname.replace(/^\/baas\/v1\/project\/\w+/, '');
    const isJson = /json/.test(req.headers['content-type'] || '');
    const call = { method: req.method, path, body: isJson && raw.length ? JSON.parse(raw) : raw.toString(), auth: req.headers.authorization };
    fake.log.push(call);
    const verdict = await fake.intercept(call);
    let status = 200;
    let answer;
    try {
      if (call.auth !== 'Zoho-oauthtoken admin') throw fail(401, 'NO_ACCESS', 'No permission');
      if (verdict && verdict.status) throw fail(verdict.status, verdict.code, 'Injected failure');
      const [, name, id] = /^\/table\/(\w+)\/row(?:\/(\d+))?$/.exec(path) || [];
      let data;
      if (path === '/query') data = await query(call.body.query);
      else if (path === '/email/send') data = { to_email: [] };
      else if (name) data = table(name, id ? [id] : (url.searchParams.get('ids') || '').split(','), req.method, call.body);
      else data = bucket(req.method, path, url.searchParams, call.body);
      answer = { status: 'success', data };
    } catch (err) {
      if (!err.status) throw err;
      status = err.status;
      answer = { status: 'failure', data: { error_code: err.code, message: err.message } };
    }
    if (verdict === 'drop') return req.socket.destroy();
    res.writeHead(status, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(answer));
  };

  fake.start = async () => {
    fake.server = http.createServer(fake.handle);
    await new Promise((resolve) => fake.server.listen(0, '127.0.0.1', resolve));
    fake.url = `http://127.0.0.1:${fake.server.address().port}`;
    // The SDK reads its API address from this variable.
    process.env.X_ZOHO_CATALYST_CONSOLE_URL = fake.url;
  };
  fake.stop = () => new Promise((resolve) => {
    fake.server.closeAllConnections();
    fake.server.close(resolve);
  });
  return fake;
}

// The headers that Catalyst adds to a request before the function sees it.
// The caller is not signed in, as with a public link.
const catalystHeaders = {
  'x-zc-projectid': '1',
  'x-zc-project-key': '1',
  'x-zc-environment': 'Development',
  'x-zc-project-domain': 'example.test',
  'x-zc-user-type': 'admin',
  'x-zc-admin-cred-type': 'token',
  'x-zc-admin-cred-token': 'admin',
};

module.exports = { createFakeCatalyst, catalystHeaders };
