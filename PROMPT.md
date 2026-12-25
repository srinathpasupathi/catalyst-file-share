# Prompt

Paste this into your coding agent, in an empty folder.

```text
Set up this file sharing app in my Catalyst by Zoho project:
https://github.com/srinathpasupathi/catalyst-file-share

1. Clone the repo. Read AGENTS.md and README.md before you change anything.
2. Check that Node is version 22 or later, then run "npm run setup" and "npm test". Stop if a test fails.
3. Check that the Catalyst CLI is installed and that I am logged in. If not, tell me what to run. Do not ask me for passwords.
4. Show me my Catalyst projects and ask which one to use. Do not pick one yourself.
5. Walk me through README steps 1 and 2 in the console: a Stratus bucket with the Authenticated template and Versioning off, and the tables Shares and PasswordTries with every column, Is Unique on share_id, link_hash and try_key, and no permissions for App User. Create these for me only if you have a tool for it, and show me the list first.
6. In functions/file_share, copy catalyst-config.example.json to catalyst-config.json. Put a new random value in UPLOAD_KEY and my bucket name in BUCKET. Do not print the key and do not commit the file.
7. Run "catalyst init" for the project I chose. Keep the catalyst.json from the repo.
8. Show me what you are about to deploy and wait for my yes. Then run "catalyst deploy --only functions:file_share".
9. Tell me which address to add to the bucket's CORS settings, with the method PUT.
10. Go through README step 5 with me, then help me schedule the cleanup from step 6.

Keep the counting before the comparison, the unique columns, the move before the check, and the pinned @zcatalyst versions as they are.

Changes I want: (none)
```
