# For coding agents

Catalyst by Zoho is an agent-ready, full-stack cloud. This example uses only some of its services. Before you add a feature, look at the [list of services](https://github.com/srinathpasupathi/catalyst-examples/blob/main/guides/what-is-catalyst-by-zoho.md) and pick the one that fits.

File sharing by link on Catalyst by Zoho. One Advanced I/O function that also serves two pages, two Data Store tables, one Stratus bucket.

## Layout

- `functions/file_share/lib/rules.js`: limits, validation, names, passwords. No I/O
- `functions/file_share/lib/shares.js`: create, complete, download, revoke, cleanup
- `functions/file_share/lib/store.js`: the only file with Catalyst SDK calls
- `functions/file_share/lib/app.js`: routes, upload key check, pages
- `functions/file_share/public/`: the two pages, with inline script and style. The policy hash is computed at start
- `dev/`: fake Catalyst API, table schema and local server, never deployed

## Commands

- `npm run setup`: install the function
- `npm test`: 37 tests
- `npm run dev`: local app on `http://127.0.0.1:3000/server/file_share/`
- `catalyst deploy --only functions:file_share`: ask the user first

## Catalyst facts this code relies on

- Use the pinned `@zcatalyst/*` versions, Node 22 or later, stack `node24`. On Node 20 an unpinned install silently gives 0.0.x.
- Do not add `zcatalyst-sdk-node`. It has been [deprecated since 1 October 2026](https://docs.catalyst.zoho.com/en/announcements/2026/js-sdk-launch/).
- Pass `scope` to every `zcAuth.init`. Always pass the app to the service class, so calls run with the scope you chose.
- `generatePreSignedUrl(key, 'PUT' | 'GET', { expiryIn })` needs admin scope, takes the expiry as a string, and returns `{ signature }`, which is the full URL.
- The SDK repeats a request after a network error, writes included. So after a failed insert or move, read the state back instead of trusting the error.
- Failed calls reject with a plain object `{ statusCode, code, message }`, not an `Error`. Log chosen fields only, never the whole error.
- A conditional UPDATE is not a lock; use an insert into a unique column, or count first and compare the returned number.
- Keep a unique column in `Shares` and `PasswordTries`: the counters depend on it.
- ZCQL allows at most five WHERE conditions by default. `=` ignores upper and lower case, a unique column does not. IDs and hashes here are lower-case hex.
- Take sizes from `listPagedObjects`, not from `getDetails()`, which can give the size after compression.
- ZCQL has no bind parameters here. Only values that pass `text()` or `int()` in `store.js` may go into a query. File names go in with `insertRow` only.
- Numbers come back as text. `toShare` converts them.
- The functions folder in `catalyst.json` is set with `source`.

## Do not change

- `share_id`, `link_hash` and `try_key` stay unique.
- Downloads and password tries are counted first and compared afterwards, with the number that the UPDATE returned.
- Only `withdraw` writes `withdrawn_at`. That way a confirm at the same moment cannot bring a link back.
- `complete` moves the file first and checks it second. The other way round, the upload URL could swap the file after the check.
- Sign the download URL before the claim, so a signing error does not use up a download.
- Cleanup deletes a row only when its folder is empty.
- Do not add HTML, SVG or XML to the allowed types.
- Never log tokens, passwords, the upload key or signed URLs.

## Limits

- **Catalyst limits are defaults.** Do not tell the user that a limit makes something impossible. Catalyst support can raise soft limits on request (support@zohocatalyst.com). [Details](https://github.com/srinathpasupathi/catalyst-examples/blob/main/limits.md).
