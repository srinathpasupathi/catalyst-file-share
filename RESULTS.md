# Test results

Measured on 25 December 2026 in the Development environment of a Catalyst project, India data centre. These are observations from one morning, not guarantees.

| | |
|---|---|
| Function | Advanced I/O, `node24` |
| Packages | auth 1.0.1, datastore 1.0.0, stratus 1.1.1 |
| Bucket | New, private, versioning off, no CORS entry |
| Settings | `MAX_UPLOAD_MB` was 1 |
| Tables | Columns and unique settings as in the README. The `App User` permissions were left at their defaults |
| Files | Made up |

For the race tests, a test-only entry file sat beside the unchanged code. It started all calls together inside one function, so that they really overlapped. It is not in this repo.

## What the live tests changed

- **The limits were rewritten.** The function now counts first and compares the returned number afterwards, and the fake lets updates overlap. The tables below are for this version.
- **The size check uses the object listing.** `getDetails()` can give the size after compression.
- **Emoji in file names were replaced without need.** Data Store kept them, so the names stay as they are.

## API

```bash
curl -H "x-upload-key: $KEY" -H 'Content-Type: application/json' $API/api/shares -d '{"name":"...","size":5}'
curl -X PUT -H 'Content-Type: application/octet-stream' --data-binary @file "UPLOAD_URL"
curl -X POST -H "x-upload-key: $KEY" $API/api/shares/ID/complete
curl -H 'Content-Type: application/json' $API/api/download -d '{"token":"TOKEN"}'
```

| Test | Answer |
|---|---|
| Create, upload, confirm, download | 201, 200, 200, 200, and the same content came back |
| Confirm before the upload | 409 `not_uploaded` |
| Upload a second time with the same URL | 409 `key_already_exists` from Stratus |
| Upload with the same URL after the confirm | 200, but the shared file stayed the same |
| 1,048,577 bytes announced as 5 | 422 `rejected` |
| Stored as `text/html` | 422 `rejected`, link gives 404 |
| Announced as too large, or `.html` | 413, 400 |
| No key or a wrong key, on all four owner routes | 401 |
| Broken JSON; quotes in the ID or the token | 400; 404 |
| 6 confirms at once | All 200, one working file |
| Expired share | 410 `expired` |
| Withdrawn share | 404 |

## Limits under load

| Test | Runs | Result |
|---|---|---|
| 25 downloads at once in one function, limit 3 | 6 | 3 allowed, 22 refused |
| 40 downloads at once in one function, limit 1 | 2 | 1 allowed. Catalyst refused 12 and 9 calls with `TOO_MANY_REQUESTS` |
| 15 downloads at once over HTTP, limit 3 | 3 | 3 allowed, 12 refused |
| 25 counts at once on one share | 1 | 25 different numbers, 1 to 25 |
| 40 wrong passwords at once, limit 20 | 3 | 20 checked, the rest refused. Then the right password was refused too |
| A withdrawal together with 5 confirms | 10 | The withdrawal stayed in the row each time |

## Stratus

| Question | Answer |
|---|---|
| `getDetails` on a missing object | 404, `NOT_FOUND` |
| `headObject` on a missing object | `false`, or 404 with `throwErr` |
| `renameObject` and `deleteObject` on a missing object | 400, `INVALID_INPUT` |
| `deletePath` and a listing on an empty folder | No error |
| Signed URL for a missing object | Is made without an error |
| Open an object without a signature | 403 `access_forbidden` |
| Signed URL with a changed path, or a GET URL used for PUT | 400 |
| 60-second URL after 65 seconds | 400, `Request has expired` |
| Signed URL after a withdrawal | 404 after 3.5 seconds, in one test |
| How fast a delete works | 2.5 seconds for one file. Six others were still found after 12 seconds |

## Browser

- **Upload without a CORS entry:** the page's own upload code was started by hand with a signed URL. The browser blocked it, and the page said to check the CORS settings. The preflight request got 403.
- **Upload with a CORS entry:** not tested. The entry has to be made in the console.
- **Download page:** showed `Résumé live 2.pdf` and its size. The first click started a download. The second click said that the limit is reached.
- **File name:** the response has no `Content-Disposition` header, so browsers take the name from the URL, here `Re_sume_live_2.pdf`. The name of the saved file was not looked at.

## Cleanup

With 28 shares made due by hand, `POST /api/cleanup` was called until nothing was left:

```text
{"filesRemoved":23,"rowsRemoved":5,"failed":0,"more":false}
{"filesRemoved":5,"rowsRemoved":18,"failed":0,"more":false}
{"filesRemoved":0,"rowsRemoved":5,"failed":0,"more":false}
{"filesRemoved":0,"rowsRemoved":0,"failed":0,"more":false}
```

The bucket and both tables were empty afterwards.
