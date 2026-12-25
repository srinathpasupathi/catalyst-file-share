'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const rules = require('../functions/file_share/lib/rules');

const config = rules.readConfig({ UPLOAD_KEY: 'x'.repeat(24), BUCKET: 'files' });
const code = (expected) => (err) => err.code === expected;

test('path tricks and invisible characters are removed from names', () => {
  const cases = {
    '../../etc/passwd.txt': 'passwd.txt',
    'C:\\Users\\me\\plan.pdf': 'plan.pdf',
    '..\\..\\x.pdf': 'x.pdf',
    '...hidden.pdf': 'hidden.pdf',
    'a\u0000b\r\nc.pdf': 'abc.pdf',
    'invoice\u202Efdp.zip': 'invoicefdp.zip',
    'holiday 😀.png': 'holiday 😀.png',
    'trailing.pdf. . ': 'trailing.pdf',
  };
  for (const [input, expected] of Object.entries(cases)) assert.equal(rules.cleanName(input), expected);
  for (const bad of ['', '..', '///', '\u202E', 'x'.repeat(201), 7, null]) assert.throws(() => rules.cleanName(bad), code('bad_name'));
});

test('object keys hold only safe characters and stay under the 255 limit', () => {
  const id = rules.randomId();
  for (const name of ['Résumé "final" <1>#|.pdf', '日本語.pdf', `${'é'.repeat(190)}.docx`, "a'; DROP.csv", 'a..b/../c.pdf']) {
    const key = rules.newKey(id, name);
    assert.match(key, /^shares\/[0-9a-f]{32}\/[0-9a-f]{32}\/[A-Za-z0-9_-]+\.[a-z]+$/);
    assert.ok(key.length <= 255);
  }
  assert.equal(rules.keyName('Résumé 2.pdf'), 'Re_sume_2.pdf');
});

test('requests outside the limits are refused', () => {
  const ok = { name: 'a.pdf', size: 1 };
  assert.deepEqual(rules.checkRequest(ok, config), { name: 'a.pdf', size: 1, password: '', expiresInHours: 24, maxDownloads: 10 });
  for (const name of ['a.html', 'a.svg', 'a.exe', 'a.pdf.exe', 'pdf', '.pdf', 'a.constructor']) {
    assert.throws(() => rules.checkRequest({ ...ok, name }, config), code('type_not_allowed'), name);
  }
  assert.throws(() => rules.checkRequest({ ...ok, size: 0 }, config), code('empty_file'));
  assert.throws(() => rules.checkRequest({ ...ok, size: config.maxBytes + 1 }, config), code('too_large'));
  for (const maxDownloads of [0, -1, 1.5, '5', 1001, NaN]) {
    assert.throws(() => rules.checkRequest({ ...ok, maxDownloads }, config), code('bad_input'));
  }
  assert.throws(() => rules.checkRequest({ ...ok, expiresInHours: 721 }, config), code('bad_input'));
  assert.throws(() => rules.checkRequest({ ...ok, password: 'short' }, config), code('bad_password'));
});

test('the stored type must fit the extension', () => {
  const problem = (type, name = 'a.pdf') => rules.storedFileProblem({ size: 5, content_type: type }, name, config);
  assert.equal(problem('application/octet-stream'), undefined);
  assert.equal(problem('application/pdf; charset=binary'), undefined);
  assert.match(problem('text/html'), /text\/html/);
  assert.match(problem('image/svg+xml', 'a.png'), /svg/);
  assert.match(problem(undefined), /type/);
});

test('passwords are salted and compared', async () => {
  const one = await rules.hashPassword('correct horse');
  assert.notEqual(one, await rules.hashPassword('correct horse'));
  assert.ok(one.length <= 100);
  assert.equal(await rules.checkPassword('correct horse', one), true);
  for (const wrong of ['correct hors', '', undefined, null, ['correct horse'], 'x'.repeat(201)]) {
    assert.equal(await rules.checkPassword(wrong, one), false);
  }
});

test('missing settings are reported', () => {
  assert.equal(config.problems.length, 0);
  assert.equal(rules.readConfig({}).problems.length, 2);
  assert.equal(rules.readConfig({ UPLOAD_KEY: 'replace-me', BUCKET: 'replace-me' }).problems.length, 2);
  assert.match(rules.readConfig({ UPLOAD_KEY: 'x'.repeat(24), BUCKET: 'b', ALLOWED_EXTENSIONS: 'pdf,html' }).problems[0], /html/);
});
