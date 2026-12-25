# File sharing by link on Catalyst by Zoho

A small file sharing app on Catalyst by Zoho: upload a file straight from the browser to Stratus, then share it by a link with an expiry date, a download limit and an optional password.

I work on Catalyst at Zoho. This is my own example, not an official Zoho product.

**About Catalyst by Zoho:** it is an [agent-ready, full-stack cloud](https://catalyst.zoho.com/). One project brings front-end hosting, functions, app hosting, databases, file storage, sign-in, jobs, events and AI services. Coding agents can work with it through [agent skills](https://catalyst.zoho.com/catalyst-agent-skills.html), an [MCP server](https://docs.catalyst.zoho.com/en/ai-toolkit/catalyst-mcp-server/overview/) and a [CLI mode without prompts](https://docs.catalyst.zoho.com/en/ai-toolkit/ni-cli/motivation/).

**Not tested live: the upload from the browser with the bucket's CORS setting switched on.** That is the first step of this app. Uploading with a signed URL worked from a script, and the page was only run against a local fake. Do the checks in step 5 before you rely on this.

- The file goes from the browser to storage with a signed URL. It does not pass through the function.
- The link works only after the function has checked what was really stored.
- Every download is counted in the database before a link is handed out, so requests that arrive together cannot share the last download.
- Withdrawn, expired and used-up links stop working, and a cleanup removes their files.

```
browser                         Catalyst
  | 1. ask for an upload URL ->  file_share      Advanced I/O function, Node 24
  | 2. PUT the file ---------->  Stratus         object storage, signed URL
  | 3. confirm --------------->  file_share      moves the file, checks size and type
  |
  | open the link, download -->  file_share      checks and counts in Data Store
  | <- short-lived signed URL
  | GET the file ------------->  Stratus
```

## Status

Tested on 25 December 2026. [RESULTS.md](RESULTS.md) has the commands and the answers.

- **Live, in the Development environment (India data centre):** creating, uploading with a signed URL, confirming, downloading, wrong size and type, wrong keys, 25 downloads at once against a limit of 3, 40 password guesses at once, expiry, withdrawal and cleanup. In a browser: the download page, and an upload that was blocked because the bucket had no CORS setting.
- **Only locally:** 37 automated tests with the real `@zcatalyst` packages and a small fake of the Catalyst API (`dev/fake-catalyst.js`), including answers that get lost on the network. The upload page from start to link was only run against the fake.
- **Not tested:** a browser upload to a bucket whose CORS setting allows the page, the scheduled job in step 6 (its address was called by hand), the Production environment and other data centres.

Do the checks in step 5 before you rely on this.

## Quickest way

Give [PROMPT.md](PROMPT.md) to your coding agent.

## Try it without Catalyst

You need Node 22 or later.

```bash
npm run setup
npm test
npm run dev
```

Open the address it prints. Files are kept in memory and are gone when you stop it.

## Set it up yourself

### 1. Bucket

In the Catalyst console, open Stratus and [create a bucket](https://docs.catalyst.zoho.com/en/cloud-scale/help/stratus/buckets/create-bucket/).

- Choose the **Authenticated** [permission template](https://docs.catalyst.zoho.com/en/cloud-scale/help/stratus/stratus-permissions/). With Public, anyone who knows an object's address can read it without your link. If your app has sign-in, also remove the rule that lets signed-in users read objects.
- Leave Versioning off. [Objects in a versioned bucket cannot be renamed](https://docs.catalyst.zoho.com/en/sdk/javascript/v1/cloudscale/stratus/rename-move/), and this app depends on that.

### 2. Tables

In Data Store, create two tables.

`Shares`

| Column | Type | Settings |
|---|---|---|
| `share_id` | VarChar, 32 | **Is Unique**, mandatory |
| `link_hash` | VarChar, 64 | **Is Unique**, mandatory |
| `share_state` | VarChar, 20 | |
| `file_name` | VarChar, 255 | |
| `file_size` | BigInt | bytes |
| `upload_key` | VarChar, 255 | |
| `object_key` | VarChar, 255 | |
| `password_hash` | VarChar, 100 | |
| `max_downloads` | BigInt | |
| `downloads_used` | BigInt | |
| `withdrawn_at` | BigInt | 0, or milliseconds since 1970 |
| `expires_at` | BigInt | milliseconds since 1970 |
| `upload_expires_at` | BigInt | milliseconds since 1970 |
| `purge_after` | BigInt | milliseconds since 1970 |

`PasswordTries`

| Column | Type | Settings |
|---|---|---|
| `try_key` | VarChar, 64 | **Is Unique**, mandatory |
| `tries` | BigInt | |
| `window_ends` | BigInt | milliseconds since 1970 |

Do not leave out **Is Unique**. The counters in both tables depend on it too, see [How the download limit works](#how-the-download-limit-works).

For both, open [Scopes & Permissions](https://docs.catalyst.zoho.com/en/cloud-scale/help/data-store/scopes-and-permissions/) and clear every permission for `App User`. Only the function should read these tables.

### 3. Settings

```bash
cp functions/file_share/catalyst-config.example.json functions/file_share/catalyst-config.json
node -p "crypto.randomBytes(24).toString('hex')"
```

Git ignores the copy, because it holds your key.

| Variable | Meaning |
|---|---|
| `UPLOAD_KEY` | Put the random value here. Whoever has it can upload, withdraw and clean up. At least 24 characters |
| `BUCKET` | Name of your bucket, without the domain |
| `MAX_UPLOAD_MB` | Largest file, 25 by default |
| `ALLOWED_EXTENSIONS` | File types, separated by commas. The function knows the types in `lib/rules.js` |

### 4. Deploy

The project ID is in the [General settings](https://docs.catalyst.zoho.com/en/getting-started/set-up-a-catalyst-project/general-settings/) of your project, and the org ID is part of the [console URL](https://docs.catalyst.zoho.com/en/getting-started/catalyst-organizations/).

```bash
npm install -g zcatalyst-cli
catalyst login
npm run setup
catalyst init --org YOUR_ORG_ID -p YOUR_PROJECT_ID -ni
catalyst deploy --only functions:file_share
```

Check afterwards that the content of `catalyst.json` is unchanged. The deploy prints the address of the function. That is also the address of the upload page.

Now let that page write to the bucket: in the bucket, open Configurations, then [Bucket CORS](https://docs.catalyst.zoho.com/en/cloud-scale/help/stratus/stratus-config/bucket-cors/), and add the address of your function (`https://` and the domain, no path) with the method `PUT`.

### 5. Check it

1. Upload a file with a limit of 1, open the link in a private window, and download it. The second try must be refused.
2. Withdraw a link and open it again. It must be refused.
3. Upload a file over your limit. It must be refused.

### 6. Schedule the cleanup

Expired links stop working by themselves, but their files stay until the cleanup runs. In [Job Scheduling](https://docs.catalyst.zoho.com/en/job-scheduling/help/jobpool/introduction/), create a Webhook job pool and a cron that runs every hour:

- URL: `YOUR_FUNCTION_URL/api/cleanup`, method `POST`
- Header: `x-upload-key` with your upload key

Shares are due one hour after they expire. Each run handles 50. The first run after a share is due removes its files, and a later one removes its row once the folder is empty. It also removes old password counters.

## API

```bash
API=YOUR_FUNCTION_URL       # no slash at the end
KEY=YOUR_UPLOAD_KEY

# 1. Create a share. The answer has id, uploadUrl, uploadType and link.
curl -H "x-upload-key: $KEY" -H 'Content-Type: application/json' $API/api/shares \
  -d '{"name":"notes.txt","size":11,"expiresInHours":24,"maxDownloads":3,"password":"open sesame"}'

# 2. Upload. Always send a Content-Type.
curl -X PUT -H 'Content-Type: application/octet-stream' --data-binary @notes.txt "UPLOAD_URL"

# 3. Confirm. From now on the link works.
curl -X POST -H "x-upload-key: $KEY" $API/api/shares/ID/complete

# What the download page does. The token is the part of the link after #.
curl -H 'Content-Type: application/json' $API/api/info -d '{"token":"TOKEN"}'
curl -H 'Content-Type: application/json' $API/api/download -d '{"token":"TOKEN","password":"open sesame"}'

# Withdraw a link and remove its file.
curl -X POST -H "x-upload-key: $KEY" $API/api/shares/ID/revoke
```

The full link is your function address, a slash, and the `link` value.

| Status | Meaning |
|---|---|
| 400, 413, 415 | Bad name, type, size or option |
| 401 | Wrong upload key |
| 403, 429 | Wrong password, or 20 tries in the current 15-minute window |
| 404, 410 | Unknown or withdrawn link; expired or used-up link |
| 409, 422 | The file has not arrived; the stored file was refused |
| 500 | Something failed. This includes a Catalyst limit on calls at the same time, so try again |

## How the download limit works

"Read the counter, compare, then add one" lets two requests take the last download. A conditional UPDATE is not a lock; use an insert into a unique column, or count first and compare the returned number.

So the function adds one first, and then looks at the number that came back:

```sql
UPDATE Shares SET downloads_used = downloads_used + 1
WHERE share_id = 'ID' AND share_state = 'ready' AND withdrawn_at = 0 AND expires_at > NOW
```

Every request gets its own number. With a limit of 3, only 1, 2 and 3 get a download link. The same idea limits password tries, with one row per share and 15-minute window.

Measured on 25 December 2026 in the Development environment, with the columns from step 2:

| Test | Runs | Result |
|---|---|---|
| 25 downloads at once, limit 3 | 6 | 3 allowed each time |
| 40 downloads at once, limit 1 | 2 | 1 allowed each time |
| 40 wrong passwords at once, limit 20 | 3 | 20 checked each time |

In the tests with 40, Catalyst itself refused 9 to 12 of the calls because too many ran at the same time.

**Keep a unique column in this table: the counter depends on it.** The same goes for `PasswordTries`. The docs do not promise how overlapping updates behave, so measure for yourself before you count anything that costs money.

Refused requests are counted too, so `downloads_used` can be higher than the limit. One more case makes a link run out early: after a network error, the SDK repeats the UPDATE, and one download counts twice. It never goes over the limit.

## Things that can catch you out

- **Old SDK versions on Node 20.** `@zcatalyst/*` 1.x needs Node 22 or later. On Node 20, `npm install @zcatalyst/auth` without a version quietly installs 0.0.4. The versions here are pinned; keep them pinned.
- **A deploy replaces the environment variables.** With `env_variables` in `catalyst-config.json`, variables that you added in the console are gone after a deploy (observed on 25 December 2026 in the Development environment).
- **The limit counts download links handed out, not finished downloads.** A visitor gets a signed URL that works for 60 seconds. Within that time it can be used again or passed on. A cancelled download still counts.
- **A signed URL outlives the share for a moment.** One handed out just before the expiry works for up to 60 seconds more. After a withdrawal, it works until it expires or Stratus has deleted the file, which [Stratus schedules](https://docs.catalyst.zoho.com/en/sdk/javascript/v1/cloudscale/stratus/delete-object/). Measured once: gone after 3.5 seconds. Other deleted files were still there after 12. The [shortest possible lifetime](https://docs.catalyst.zoho.com/en/sdk/javascript/v1/cloudscale/stratus/upload-object/) is 30 seconds.
- **Take file sizes from the object listing.** The size from `getDetails()` can be the size after compression. `store.js` uses the listing for the size check. Keep it that way.
- **An upload URL does not limit the size or type.** Its holder can store something bigger or different from what was announced. The function finds out on confirm and refuses it, but the file uses storage until then. An upload that is never confirmed stays until the cleanup.
- **The upload URL also works after the confirm,** for 15 minutes in total. That is why the file is moved to a new key before it is checked. Do not remove the move.
- **The contents are not checked.** The function looks at the extension, the stored type and the size that Stratus reports. A `.pdf` can still be anything inside.
- **The browser says "The upload failed".** Look at the bucket's CORS setting first. The address must match the page exactly. Without a matching entry, Stratus answers the browser's check with 403.
- **Everyone with the upload key is an owner.** There are no user accounts. If you need to know who uploaded what, add [Catalyst Authentication](https://docs.catalyst.zoho.com/en/cloud-scale/help/authentication/introduction/).
- **Someone with the link can block a password for up to 15 minutes** by using up its 20 tries.
- **A lost link cannot be shown again.** The table has only a hash of it. Withdraw the share by its ID and make a new one.
- **Downloaded names are simplified.** Stratus sends no file name with the download. `Résumé 2.pdf` becomes `Re_sume_2.pdf` in the object key, because [keys allow fewer characters](https://docs.catalyst.zoho.com/en/api/code-reference/cloud-scale/stratus/upload-object/), and browsers take the name from there.

## When not to use this

If you need folders, previews, teams or an access log, use a finished product such as Zoho WorkDrive. If a file must never be downloaded more than the limit says, not even within 60 seconds, a signed URL is the wrong tool: send the file through a function and count there.

## Limits

Limits of Catalyst itself that this repo mentions are defaults or what one test project showed, not fixed ceilings. Catalyst support can raise soft limits on request: write to support@zohocatalyst.com with your project, the limit and the number you need. See [Catalyst limits and how to raise them](https://github.com/srinathpasupathi/catalyst-examples/blob/main/limits.md).

## Related examples

- [catalyst-invoice-pdf-api](https://github.com/srinathpasupathi/catalyst-invoice-pdf-api): turn JSON into a stored PDF with an expiring link
- [catalyst-api-keys](https://github.com/srinathpasupathi/catalyst-api-keys): add API keys and rate limits to an API
- [catalyst-audit-log](https://github.com/srinathpasupathi/catalyst-audit-log): record who did what, and notice later changes
- [catalyst-calendar-feed](https://github.com/srinathpasupathi/catalyst-calendar-feed): publish events that people subscribe to in their calendar

All examples, sorted by what you want to build: [catalyst-examples](https://github.com/srinathpasupathi/catalyst-examples).

## License

MIT
