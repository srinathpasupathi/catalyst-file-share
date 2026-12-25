'use strict';
const rules = require('./rules');
const { AppError, LIMITS } = rules;

function createShares({ store, config, now = Date.now, log = console }) {
  async function mustFind(id) {
    const share = /^[0-9a-f]{32}$/.test(id) ? await store.findById(id) : undefined;
    if (!share) throw new AppError(404, 'not_found', 'No such share');
    return share;
  }

  async function removeFilesNow(id) {
    try {
      await store.removeFolder(rules.folder(id));
    } catch (err) {
      // The row is still there, so the next cleanup tries again.
      log.error(`could not remove the files of share ${id}: ${err && err.message}`);
    }
  }

  const owner = (share) => ({
    id: share.id,
    state: share.state,
    name: share.name,
    size: share.size,
    expiresAt: share.expiresAt,
    maxDownloads: share.maxDownloads,
    // Refused requests can push the stored count above the limit.
    downloadsUsed: Math.min(share.downloadsUsed, share.maxDownloads),
  });

  return {
    async create(input) {
      const wanted = rules.checkRequest(input, config);
      const id = rules.randomId();
      const token = rules.randomId(32);
      const uploadKey = rules.newKey(id, wanted.name);
      const uploadExpiresAt = now() + LIMITS.uploadUrlSeconds * 1000;
      const uploadUrl = await store.signUpload(uploadKey, LIMITS.uploadUrlSeconds);
      await store.insert({
        id,
        // Only a hash is stored, so reading the table does not give working links.
        linkHash: rules.hashToken(token),
        name: wanted.name,
        size: wanted.size,
        uploadKey,
        passwordHash: wanted.password ? await rules.hashPassword(wanted.password) : '',
        maxDownloads: wanted.maxDownloads,
        expiresAt: now() + wanted.expiresInHours * 3600 * 1000,
        uploadExpiresAt,
        purgeAfter: uploadExpiresAt + LIMITS.purgeMargin,
      });
      return { id, uploadUrl, uploadType: rules.UPLOAD_TYPE, uploadExpiresAt, link: `d#${token}` };
    },

    // Until this has run, the link does not work.
    async complete(id) {
      const share = await mustFind(id);
      if (share.state === 'ready') return owner(share);
      if (share.state !== 'pending') throw new AppError(409, share.state, `This share is ${share.state}`);
      if (now() > share.uploadExpiresAt + LIMITS.completeGrace) throw new AppError(410, 'upload_expired', 'Start again: the upload took too long');

      // The upload URL keeps working until it expires, so its holder could replace
      // the file after the check. Move the file to a key that has no upload URL
      // first, then check it there. Each call uses its own key.
      const key = rules.newKey(id, share.name);
      let moveError;
      try {
        await store.move(share.uploadKey, key);
      } catch (err) {
        moveError = err;
      }
      // After a network error the SDK repeats the move, and the repeat fails
      // although the first one worked. So look for the file, not at the error.
      const details = await store.details(key);
      if (!details) {
        const latest = await mustFind(id);
        if (latest.state === 'ready') return owner(latest);
        if (moveError) log.error(`could not move the upload of share ${id}: ${moveError.statusCode || ''} ${moveError.message}`);
        throw new AppError(409, 'not_uploaded', 'The file has not arrived in storage. Upload it, then try again');
      }

      const problem = rules.storedFileProblem(details, share.name, config);
      if (problem) {
        // Remove only this copy: another call may already have accepted a good one.
        await store.markRejected(id, share.uploadExpiresAt + LIMITS.purgeMargin);
        await store.remove(key).catch((err) => log.error(`could not remove a refused file of share ${id}: ${err && err.message}`));
        throw new AppError(422, 'rejected', problem);
      }

      await store.markReady(id, {
        key,
        size: Number(details.size),
        purgeAfter: Math.max(share.expiresAt, share.uploadExpiresAt) + LIMITS.purgeMargin,
      });
      // Read the row to see whose key won. The answer to the UPDATE is not enough:
      // a repeated UPDATE changes nothing although the first one worked.
      const latest = await mustFind(id);
      if (latest.objectKey !== key || latest.state !== 'ready') await store.remove(key).catch(() => {});
      if (latest.state !== 'ready') throw new AppError(409, latest.state, `This share is ${latest.state}`);
      return owner(latest);
    },

    async info(token) {
      const share = await store.findByLink(rules.hashToken(String(token)));
      const reason = rules.unavailable(share, now());
      if (reason) throw reason;
      // The name can be private too, so it waits for the password.
      if (share.passwordHash) return { needsPassword: true, expiresAt: share.expiresAt };
      return { needsPassword: false, expiresAt: share.expiresAt, name: share.name, size: share.size };
    },

    async download(token, password) {
      const share = await store.findByLink(rules.hashToken(String(token)));
      const reason = rules.unavailable(share, now());
      if (reason) throw reason;

      if (share.passwordHash) {
        // Count the try before checking it, so parallel guesses cannot pass the limit.
        const window = Math.floor(now() / LIMITS.passwordWindow);
        const tries = await store.countPasswordTry(share.id, window, (window + 1) * LIMITS.passwordWindow);
        if (tries < 1 || tries > LIMITS.passwordTries) {
          throw new AppError(429, 'too_many_tries', 'Too many password tries. Try again in 15 minutes');
        }
        if (!(await rules.checkPassword(password, share.passwordHash))) throw new AppError(403, 'wrong_password', 'Wrong password');
        await store.returnPasswordTry(share.id, window);
      }

      // Sign first. If signing fails, no download is used up.
      const url = await store.signDownload(share.objectKey, LIMITS.downloadUrlSeconds);
      // Count first, then decide on the new count. Every request gets its own number,
      // so only as many as the limit allows can get a number within it.
      const count = await store.claimDownload(share.id, now());
      if (count < 1 || count > share.maxDownloads) {
        throw rules.unavailable(await store.findById(share.id), now()) || new AppError(409, 'try_again', 'Please try again');
      }
      return { url, name: share.name, urlExpiresInSeconds: LIMITS.downloadUrlSeconds };
    },

    async revoke(id) {
      const share = await mustFind(id);
      await store.withdraw(id, now(), share.uploadExpiresAt + LIMITS.purgeMargin);
      await removeFilesNow(id);
      return { id, state: (await mustFind(id)).state };
    },

    // Removes files first and rows last. A row goes only when its folder is empty,
    // so a file can never be left behind without a row that points to it.
    async cleanup() {
      const due = await store.findDue(now(), 50);
      const result = { filesRemoved: 0, rowsRemoved: 0, failed: 0, more: due.length === 50 };
      for (const { rowId, id } of due) {
        try {
          if (await store.folderIsEmpty(rules.folder(id))) {
            await store.deleteRow(rowId);
            result.rowsRemoved += 1;
          } else {
            await store.removeFolder(rules.folder(id));
            result.filesRemoved += 1;
          }
        } catch (err) {
          result.failed += 1;
          log.error(`cleanup of share ${id} failed: ${err && err.message}`);
        }
      }
      // Counters of password tries from windows that are over.
      for (let batch = 0; batch < 20; batch += 1) {
        if ((await store.deleteOldTries(now(), 100)) < 100) break;
      }
      return result;
    },
  };
}

module.exports = { createShares };
