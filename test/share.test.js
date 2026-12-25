'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { start, KEY } = require('./helpers');

const isUpdate = (call, column) => call.path === '/query' && call.body.query.startsWith('UPDATE') && call.body.query.includes(column);
const isClaim = (call) => isUpdate(call, 'downloads_used');
// Changes the outcome of the first matching call only.
const once = (matches, verdict) => {
  let done = false;
  return (call) => (!done && matches(call) ? ((done = true), verdict) : undefined);
};

test('upload, share, download', async (t) => {
  const app = await start(t);
  const share = await app.share({ name: '../My plan 👍.pdf' }, 'content');
  const info = await app.post('/api/info', { token: share.token }, {});
  assert.deepEqual([info.body.name, info.body.size, info.body.needsPassword], ['My plan 👍.pdf', 7, false]);
  const got = await app.download(share.token);
  assert.equal(got.status, 200);
  assert.match(new URL(got.body.url).pathname, /\/My_plan_\.pdf$/);
  assert.equal(await (await fetch(got.body.url)).text(), 'content');
  assert.equal(app.row().downloads_used, '1');
});

test('the table does not hold the link or the password', async (t) => {
  const app = await start(t);
  const share = await app.share({ password: 'open sesame' });
  const saved = JSON.stringify(app.row());
  assert.ok(!saved.includes(share.token) && !saved.includes('open sesame'));
});

test('owner routes need the upload key', async (t) => {
  const app = await start(t);
  const share = await app.share();
  for (const headers of [{}, { 'x-upload-key': '' }, { 'x-upload-key': `${KEY}x` }]) {
    for (const path of ['/api/shares', `/api/shares/${share.id}/complete`, `/api/shares/${share.id}/revoke`, '/api/cleanup']) {
      assert.equal((await app.post(path, { name: 'a.pdf', size: 1 }, headers)).status, 401, path);
    }
  }
  assert.equal(app.fake.rows.Shares.length, 1);
  assert.equal((await app.download(share.token)).status, 200);
});

test('without settings the function refuses to work', async (t) => {
  const app = await start(t, { UPLOAD_KEY: '' });
  assert.equal((await app.post('/api/shares', { name: 'a.pdf', size: 1 }, { 'x-upload-key': '' })).status, 500);
  assert.match(app.logs[0], /UPLOAD_KEY/);
});

test('bad requests get a clear answer', async (t) => {
  const app = await start(t);
  assert.equal((await app.post('/api/shares', '{')).status, 400);
  assert.equal((await app.post('/api/shares', '[]')).status, 400);
  assert.equal((await app.post('/api/shares', 'x'.repeat(9000))).status, 413);
  assert.equal((await app.post('/api/shares', '{}', { 'x-upload-key': KEY, 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await app.post('/api/nothing')).status, 404);
  assert.equal((await app.post("/api/shares/x'%20OR%201=1/complete")).status, 404);
  assert.equal((await app.post('/api/info', { token: { a: 1 } }, {})).status, 404);
  assert.equal(app.fake.rows.Shares.length, 0);
});

test('a link works only after the upload was checked', async (t) => {
  const app = await start(t);
  const { body } = await app.post('/api/shares', { name: 'a.pdf', size: 5 });
  const token = body.link.slice(2);
  assert.equal((await app.post(`/api/shares/${body.id}/complete`)).body.error, 'not_uploaded');
  await app.put(body.uploadUrl, 'hello');
  assert.equal((await app.download(token)).status, 404);
  assert.equal((await app.post(`/api/shares/${body.id}/complete`)).status, 200);
  assert.equal((await app.download(token)).status, 200);
});

test('a file larger than the limit is refused although the declared size was small', async (t) => {
  const app = await start(t);
  const { body } = await app.post('/api/shares', { name: 'a.pdf', size: 5 });
  await app.put(body.uploadUrl, 'x'.repeat(5000));
  const answer = await app.post(`/api/shares/${body.id}/complete`);
  assert.deepEqual([answer.status, answer.body.error], [422, 'rejected']);
  assert.equal(app.fake.objects.size, 0);
  assert.equal((await app.download(body.link.slice(2))).status, 404);
});

test('an upload stored as HTML is refused', async (t) => {
  const app = await start(t);
  const { body } = await app.post('/api/shares', { name: 'a.pdf', size: 5 });
  await app.put(body.uploadUrl, '<script>', { 'Content-Type': 'text/html' });
  assert.equal((await app.post(`/api/shares/${body.id}/complete`)).status, 422);
});

test('the upload URL cannot replace the file after the check', async (t) => {
  const app = await start(t);
  const share = await app.share({}, 'good');
  await app.put(share.uploadUrl, 'evil', { overwrite: 'true' });
  await app.post(`/api/shares/${share.id}/complete`);
  const got = await app.download(share.token);
  assert.equal(await (await fetch(got.body.url)).text(), 'good');
});

test('confirming twice at once gives one working file', async (t) => {
  const app = await start(t);
  const { body } = await app.post('/api/shares', { name: 'a.pdf', size: 5 });
  await app.put(body.uploadUrl, 'hello');
  const answers = await Promise.all(Array.from({ length: 5 }, () => app.post(`/api/shares/${body.id}/complete`)));
  assert.ok(answers.some((a) => a.status === 200));
  assert.ok(answers.every((a) => a.status === 200 || a.body.error === 'not_uploaded'));
  assert.equal((await app.post(`/api/shares/${body.id}/complete`)).status, 200);
  assert.equal(app.fake.objects.size, 1);
  assert.ok(app.fake.objects.has(app.row().object_key));
});

test('the download limit holds when many requests arrive together', async (t) => {
  const app = await start(t);
  const share = await app.share({ maxDownloads: 3 });
  // Hold every claim until all 25 requests have read the row.
  let waiting = 0;
  let release;
  const all = new Promise((resolve) => { release = resolve; });
  app.fake.intercept = async (call) => {
    if (!isClaim(call)) return;
    if (++waiting === 25) release();
    await all;
  };
  const answers = await Promise.all(Array.from({ length: 25 }, () => app.download(share.token)));
  assert.equal(answers.filter((a) => a.status === 200).length, 3);
  assert.equal(answers.filter((a) => a.body.error === 'used_up').length, 22);
  assert.equal(app.row().downloads_used, '25', 'refused requests are counted too');
  assert.equal((await app.post(`/api/shares/${share.id}/complete`)).body.downloadsUsed, 3, 'but not shown');
});

test('a claim whose answer was lost counts twice, but never lets more through', async (t) => {
  for (const [maxDownloads, expected] of [[1, 0], [5, 4]]) {
    await t.test(`limit ${maxDownloads}`, async (t2) => {
      const app = await start(t2);
      const share = await app.share({ maxDownloads });
      app.fake.intercept = once(isClaim, 'drop');
      let allowed = 0;
      for (let i = 0; i < 7; i += 1) if ((await app.download(share.token)).status === 200) allowed += 1;
      assert.equal(allowed, expected);
    });
  }
});

test('a confirm that overlaps with a withdrawal does not bring the link back', async (t) => {
  const app = await start(t);
  const { body } = await app.post('/api/shares', { name: 'a.pdf', size: 5 });
  await app.put(body.uploadUrl, 'hello');
  // Hold the confirm just before it marks the share as ready, until the withdrawal has run.
  let reached;
  let release;
  const atReady = new Promise((resolve) => { reached = resolve; });
  const withdrawn = new Promise((resolve) => { release = resolve; });
  app.fake.intercept = async (call) => {
    if (!isUpdate(call, "'ready', object_key")) return;
    reached();
    await withdrawn;
  };
  const confirm = app.post(`/api/shares/${body.id}/complete`);
  await atReady;
  assert.equal((await app.post(`/api/shares/${body.id}/revoke`)).body.state, 'revoked');
  release();
  assert.equal((await confirm).status, 409);
  assert.equal((await app.download(body.link.slice(2))).status, 404);
  assert.equal(app.fake.objects.size, 0);
});

test('a lost answer to the insert, the move or the final update does not break sharing', async (t) => {
  const steps = {
    insert: (c) => c.path === '/table/Shares/row' && c.method === 'POST',
    move: (c) => c.path === '/bucket/object' && c.method === 'PATCH',
    ready: (c) => isUpdate(c, "'ready', object_key"),
  };
  for (const [name, matches] of Object.entries(steps)) {
    await t.test(name, async (t2) => {
      const app = await start(t2);
      app.fake.intercept = once(matches, 'drop');
      const share = await app.share({}, 'hello');
      assert.ok(app.fake.log.filter(matches).length >= 2, 'the SDK repeated the call');
      assert.equal(app.fake.rows.Shares.length, 1);
      const got = await app.download(share.token);
      assert.equal(await (await fetch(got.body.url)).text(), 'hello');
    });
  }
});

test('a failure while signing does not use up a download', async (t) => {
  const app = await start(t);
  const share = await app.share({ maxDownloads: 1 });
  app.fake.intercept = once((c) => c.path.endsWith('/signed-url'), { status: 500, code: 'INTERNAL' });
  assert.equal((await app.download(share.token)).status, 500);
  assert.equal((await app.download(share.token)).status, 200);
});

test('passwords: hidden name, wrong and right password', async (t) => {
  const app = await start(t);
  const share = await app.share({ password: 'open sesame', maxDownloads: 1 });
  const info = await app.post('/api/info', { token: share.token }, {});
  assert.equal(info.body.needsPassword, true);
  assert.equal(info.body.name, undefined);
  for (const wrong of [undefined, '', 'open sesam', { $ne: 1 }]) assert.equal((await app.download(share.token, wrong)).status, 403);
  assert.equal(app.row().downloads_used, '0');
  assert.equal((await app.download(share.token, 'open sesame')).status, 200);
});

test('parallel password guesses are limited, and a new window opens later', async (t) => {
  const app = await start(t);
  // Start just after a window begins, so the test cannot cross into the next one.
  const windowMs = 15 * 60 * 1000;
  app.clock.offset = windowMs - (Date.now() % windowMs) + 1000;
  const share = await app.share({ password: 'open sesame' });
  const answers = await Promise.all(Array.from({ length: 40 }, () => app.download(share.token, 'wrong guess')));
  assert.equal(answers.filter((a) => a.status === 403).length, 20);
  assert.equal(answers.filter((a) => a.status === 429).length, 20);
  assert.equal((await app.download(share.token, 'open sesame')).status, 429);
  app.clock.offset += windowMs;
  assert.equal((await app.download(share.token, 'open sesame')).status, 200);
});

test('a link or ID in the wrong case does not work', async (t) => {
  const app = await start(t);
  const share = await app.share();
  // A token of 32 random bytes always has letters, in practice.
  assert.equal((await app.download(share.token.toUpperCase())).status, 404);
  assert.equal((await app.post(`/api/shares/${share.id.toUpperCase()}/revoke`)).status, 404);
  assert.equal((await app.download(share.token)).status, 200);
});

test('expired links stop working', async (t) => {
  const app = await start(t);
  const share = await app.share({ expiresInHours: 1 });
  app.clock.offset = 3600 * 1000 + 1000;
  assert.equal((await app.download(share.token)).body.error, 'expired');
  assert.equal((await app.post('/api/info', { token: share.token }, {})).status, 410);
});

test('a withdrawn link stops working and its file is removed', async (t) => {
  const app = await start(t);
  const share = await app.share();
  const { body } = await app.download(share.token);
  assert.equal((await app.post(`/api/shares/${share.id}/revoke`)).body.state, 'revoked');
  assert.equal((await app.download(share.token)).status, 404);
  assert.equal((await fetch(body.url)).status, 404, 'a signed URL handed out earlier finds no file');
  assert.equal((await app.post(`/api/shares/${share.id}/complete`)).status, 409);
});

test('withdrawing works even if removing the file fails, and cleanup finishes the job', async (t) => {
  const app = await start(t);
  const share = await app.share();
  app.fake.intercept = once((c) => c.path.endsWith('/prefix'), { status: 500, code: 'INTERNAL' });
  assert.equal((await app.post(`/api/shares/${share.id}/revoke`)).status, 200);
  assert.equal(app.fake.objects.size, 1);
  assert.equal((await app.download(share.token)).status, 404);
  app.clock.offset = 2 * 3600 * 1000;
  await app.post('/api/cleanup');
  assert.equal(app.fake.objects.size, 0);
});

test('cleanup leaves live shares, and removes a row only after its files are gone', async (t) => {
  const app = await start(t);
  await app.share({ expiresInHours: 1 });
  const live = await app.share({ expiresInHours: 48 });
  assert.deepEqual((await app.post('/api/cleanup')).body, { filesRemoved: 0, rowsRemoved: 0, failed: 0, more: false });

  app.clock.offset = 3 * 3600 * 1000;
  app.fake.intercept = once((c) => c.path.endsWith('/prefix'), { status: 500, code: 'INTERNAL' });
  assert.equal((await app.post('/api/cleanup')).body.failed, 1);
  assert.equal(app.fake.rows.Shares.length, 2, 'the row stays while its file is there');
  assert.equal((await app.post('/api/cleanup')).body.filesRemoved, 1);
  assert.equal((await app.post('/api/cleanup')).body.rowsRemoved, 1);
  assert.equal(app.fake.rows.Shares.length, 1);
  assert.equal((await app.download(live.token)).status, 200);
});

test('cleanup removes uploads that were never confirmed', async (t) => {
  const app = await start(t);
  const { body } = await app.post('/api/shares', { name: 'a.pdf', size: 5 });
  await app.put(body.uploadUrl, 'hello');
  app.clock.offset = 30 * 60 * 1000;
  assert.equal((await app.post(`/api/shares/${body.id}/complete`)).status, 410);
  app.clock.offset = 2 * 3600 * 1000;
  await app.post('/api/cleanup');
  await app.post('/api/cleanup');
  assert.equal(app.fake.objects.size + app.fake.rows.Shares.length, 0);
});

test('cleanup removes the counters of password tries only when their window is over', async (t) => {
  const app = await start(t);
  const share = await app.share({ password: 'open sesame' });
  await app.download(share.token, 'wrong guess');
  await app.post('/api/cleanup');
  assert.equal(app.fake.rows.PasswordTries.length, 1);
  app.clock.offset = 16 * 60 * 1000;
  await app.post('/api/cleanup');
  assert.equal(app.fake.rows.PasswordTries.length, 0);
});

test('pages are served with a policy that matches their script', async (t) => {
  const app = await start(t);
  for (const path of ['/', '/d']) {
    const res = await fetch(app.url + path);
    const html = await res.text();
    const script = /<script>([\s\S]*?)<\/script>/.exec(html)[1];
    const hash = require('node:crypto').createHash('sha256').update(script).digest('base64');
    assert.ok(res.headers.get('content-security-policy').includes(`script-src 'sha256-${hash}'`));
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  }
});

test('errors from Catalyst are logged but not shown', async (t) => {
  const app = await start(t);
  app.fake.intercept = () => ({ status: 500, code: 'SECRET_DETAIL' });
  const answer = await app.post('/api/info', { token: 'x' }, {});
  assert.equal(answer.status, 500);
  assert.ok(!JSON.stringify(answer.body).includes('SECRET_DETAIL'));
  assert.match(app.logs[0], /SECRET_DETAIL/);
});
