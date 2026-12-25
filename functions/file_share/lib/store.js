'use strict';
// The only file that talks to Catalyst.
const { zcAuth } = require('@zcatalyst/auth');
const { Datastore } = require('@zcatalyst/datastore');
const { Stratus } = require('@zcatalyst/stratus');

const TABLE = 'Shares';
const TRIES = 'PasswordTries';

// Admin scope: people who open a link have no Catalyst account, and signed URLs
// can only be made with admin scope. The upload key, the link token and the
// password checks in this function are what protects the files.
async function connect(req, config) {
  const app = await zcAuth.init(req, { scope: 'admin' });
  // Always pass the app to the service class, so calls run with the scope you chose.
  const datastore = new Datastore(app);
  const bucket = new Stratus(app).bucket(config.bucket);
  const query = async (zcql, table = TABLE) => (await datastore.executeZCQLQuery(zcql)).map((row) => row[table]);
  const findOne = async (where) => {
    const [row] = await query(`SELECT * FROM ${TABLE} WHERE ${where} LIMIT 1`);
    return row && toShare(row);
  };

  return {
    findById: (id) => findOne(`share_id = ${text(id)}`),
    findByLink: (hash) => findOne(`link_hash = ${text(hash)}`),

    async insert(s) {
      try {
        await datastore.table(TABLE).insertRow({
          share_id: s.id,
          link_hash: s.linkHash,
          share_state: 'pending',
          file_name: s.name,
          file_size: s.size,
          upload_key: s.uploadKey,
          object_key: 'none',
          password_hash: s.passwordHash || 'none',
          max_downloads: s.maxDownloads,
          downloads_used: 0,
          withdrawn_at: 0,
          expires_at: s.expiresAt,
          upload_expires_at: s.uploadExpiresAt,
          purge_after: s.purgeAfter,
        });
      } catch (err) {
        // The SDK repeats an insert after a network error, so the duplicate can be
        // our own row. The ID is random: if a row has it, that row is ours.
        if (!err || err.code !== 'DUPLICATE_VALUE' || !(await this.findById(s.id))) throw err;
      }
    },

    // A conditional UPDATE is not a lock. Here two winners would do no harm: every file
    // that reaches markReady has passed the check, and complete() reads the row afterwards.
    markReady: (id, { key, size, purgeAfter }) => query(
      `UPDATE ${TABLE} SET share_state = 'ready', object_key = ${text(key)}, file_size = ${int(size)}, purge_after = ${int(purgeAfter)}`
      + ` WHERE share_id = ${text(id)} AND share_state = 'pending'`),

    markRejected: (id, purgeAfter) => query(
      `UPDATE ${TABLE} SET share_state = 'rejected', purge_after = ${int(purgeAfter)}`
      + ` WHERE share_id = ${text(id)} AND share_state = 'pending'`),

    // Has its own column, which nothing else ever writes. So a confirm that overlaps
    // with a withdrawal cannot bring the link back.
    withdraw: (id, now, purgeAfter) => query(
      `UPDATE ${TABLE} SET withdrawn_at = ${int(now)}, purge_after = ${int(purgeAfter)} WHERE share_id = ${text(id)}`),

    // Adds one and returns the new count, or 0 if the link does not work any more.
    // The caller compares the count with the limit. Do not move the limit into the WHERE:
    // a conditional UPDATE is not a lock. Keep a unique column in this table: the counter
    // depends on it.
    async claimDownload(id, now) {
      const [row] = await query(
        `UPDATE ${TABLE} SET downloads_used = downloads_used + 1`
        + ` WHERE share_id = ${text(id)} AND share_state = 'ready' AND withdrawn_at = 0 AND expires_at > ${int(now)}`);
      return row ? Number(row.downloads_used) : 0;
    },

    // Adds one password try and returns the count. There is one row per share and time
    // window. The unique column makes sure of that, also when guesses arrive together.
    async countPasswordTry(id, window, endsAt) {
      const key = `${id}-${int(window)}`;
      const add = async () => {
        const [row] = await query(`UPDATE ${TRIES} SET tries = tries + 1 WHERE try_key = ${text(key)}`, TRIES);
        return row ? Number(row.tries) : 0;
      };
      const count = await add();
      if (count) return count;
      try {
        await datastore.table(TRIES).insertRow({ try_key: key, tries: 1, window_ends: endsAt });
        return 1;
      } catch (err) {
        if (!err || err.code !== 'DUPLICATE_VALUE') throw err;
        return add();
      }
    },

    returnPasswordTry: (id, window) => query(
      `UPDATE ${TRIES} SET tries = tries - 1 WHERE try_key = ${text(`${id}-${int(window)}`)}`, TRIES),

    async deleteOldTries(now, limit) {
      const rows = await query(`SELECT ROWID FROM ${TRIES} WHERE window_ends < ${int(now)} LIMIT ${int(limit)}`, TRIES);
      if (rows.length) await datastore.table(TRIES).deleteRows(rows.map((r) => String(r.ROWID)));
      return rows.length;
    },

    async findDue(now, limit) {
      const rows = await query(
        `SELECT ROWID, share_id FROM ${TABLE} WHERE purge_after < ${int(now)} ORDER BY purge_after ASC LIMIT ${int(limit)}`);
      return rows.map((r) => ({ rowId: String(r.ROWID), id: r.share_id }));
    },
    deleteRow: (rowId) => datastore.table(TABLE).deleteRow(rowId),

    // The SDK wants the expiry as text.
    signUpload: async (key, seconds) => (await bucket.generatePreSignedUrl(key, 'PUT', { expiryIn: String(seconds) })).signature,
    signDownload: async (key, seconds) => (await bucket.generatePreSignedUrl(key, 'GET', { expiryIn: String(seconds) })).signature,
    move: (from, to) => bucket.renameObject(from, to),
    // From the listing, because getDetails() can give the size after compression.
    async details(key) {
      const page = await notFoundAs({ contents: [] }, bucket.listPagedObjects({ prefix: key, maxKeys: '10' }));
      return page.contents.map((object) => object.toJSON()).find((object) => object.key === key);
    },
    remove: (key) => bucket.deleteObject(key),
    // Stratus only schedules this, so cleanup looks again later.
    removeFolder: (path) => notFoundAs(undefined, bucket.deletePath(path)),
    async folderIsEmpty(path) {
      const page = await notFoundAs({ contents: [] }, bucket.listPagedObjects({ prefix: path, maxKeys: '1' }));
      return page.contents.length === 0;
    },
  };
}

// Failed calls reject with a plain object { statusCode, code, message }.
async function notFoundAs(value, promise) {
  try {
    return await promise;
  } catch (err) {
    if (err && err.statusCode === 404) return value;
    throw err;
  }
}

// ZCQL has no bind parameters. Only IDs, hashes and object keys made by this app go
// into a query, so refuse anything else instead of trying to escape it.
function text(value) {
  if (!/^[A-Za-z0-9_./-]{1,255}$/.test(value)) throw new Error('Unsafe text for a ZCQL query');
  return `'${value}'`;
}
function int(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Unsafe number for a ZCQL query');
  return String(value);
}

// Data Store returns numbers as text, so convert them here.
function toShare(r) {
  return {
    id: r.share_id,
    state: Number(r.withdrawn_at) > 0 ? 'revoked' : r.share_state,
    name: r.file_name,
    size: Number(r.file_size),
    uploadKey: r.upload_key,
    objectKey: r.object_key,
    passwordHash: r.password_hash === 'none' ? '' : r.password_hash,
    maxDownloads: Number(r.max_downloads),
    downloadsUsed: Number(r.downloads_used),
    expiresAt: Number(r.expires_at),
    uploadExpiresAt: Number(r.upload_expires_at),
  };
}

module.exports = { connect };
