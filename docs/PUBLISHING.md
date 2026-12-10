# Deployment and historical migration

The production hostname `cq.bubbleh.com` belongs to the `capture-quest` Worker
in the account pinned in `cloudflare/wrangler.jsonc`. The Node entry point is
available for standalone installations. Production uses the Worker only.

## Release gates

Run `npm ci`, `npm run ci`, `npm run test:hybrid`, `npm run build`, and
`npx wrangler deploy --dry-run --config cloudflare/wrangler.jsonc`. Commit and
push reviewed source. Keep keys and runtime state out of Git. The dry run checks
packaging. It does not exercise remote bindings.

Verify the selected account and provision or identify the target
`capture-quest` D1 database and `capture-quest-audio` R2 bucket. Apply
`npx wrangler d1 migrations apply ARCHIVE --remote --config cloudflare/wrangler.jsonc`
to the verified D1 target. Use Wrangler's secret input for the OpenRouter key.
For a candidate upload, `wrangler versions upload --secrets-file` can bind the
key as part of an unpublished version. Keep that file outside Git and remove it
after the upload. The previous task-service token can be retired after acceptance.

Use an access-controlled candidate or isolated test environment. Give it its
own archive, audio and room state so a test game cannot change live data.
Before switching the domain, verify HTTP, phone camera permission and capture,
OpenRouter text and image calls, pronunciation and range playback, WebSocket
recovery, and D1 persistence. Confirm deployment authorization and the live
build revision.

## Preserve historical data

Read the authoritative PostgreSQL `capture_quest` database and any project
copy that might contain distinct historical rows. Pause legacy writes for the
final verification window and drain existing archive work before taking the
final source read. The migration streams bounded row groups directly to D1
without generating a dump:

```sh
node scripts/migrate-archive.mjs --plan
node scripts/migrate-archive.mjs --apply
node scripts/migrate-archive.mjs --verify
```

Set the existing `POSTGRES_*` settings, `CLOUDFLARE_ACCOUNT_ID`,
`CAPTURE_QUEST_D1_DATABASE_ID` and `CLOUDFLARE_API_TOKEN` through the private
environment. The plan reports conflicts before any import. The importer
preserves original IDs, timestamps and scores. Verification fails if a row
is missing or differs. Repeat for any distinct source and reconcile conflicts
before cutover.

Transfer the existing pronunciation objects from their project S3 prefix to
R2 with the same object keys and verify content before retiring the old store.
Imported audio is served through the Worker without publishing the R2 bucket.

## Cut over and retire

Deploy the verified main Worker version with its production bindings and
read back the public hostname and end-to-end result. Preserve the Worker
name, Durable Object namespace bindings and SQLite migration tags.

### GitHub Actions

A push to `main` on `BubbleWong/Capture-Quest` runs the Node 22 and 24 test
matrix and deploys after both jobs succeed. Set the GitHub Actions secret
`CLOUDFLARE_API_TOKEN` to an account-owned API token with the Editor role for
the existing `capture-quest` Worker. The account ID is pinned in the checked-in
Wrangler configuration. Provision `OPENROUTER_API_KEY` once as a Worker
secret in Cloudflare. The deployment checks the uploaded version for that
binding before promoting it.

The job uses `npm run deploy -- --versioned` to upload the tested commit
and promote the reported version ID. It verifies the SHA and D1 health
through `cq.bubbleh.com`. Route changes, D1 migrations, and R2 provisioning are
separate operations. Apply any required schema migrations before merging
a release that uses them. The deploy job uses the GitHub `production`
environment and also accepts the repository Actions secret.

For manual provisioning or changes to a Worker route, `npm run deploy`
builds and publishes a clean committed revision using the checked-in
configuration and the operator's Cloudflare credentials.

Keep the old source data until the final cloud verification succeeds.
Then remove only the audited Capture Quest services, deployment files,
credentials, spool, dedicated ingress or tunnel entries, and retired source
data and dedicated backup artifacts. Revoke the legacy polling credential,
and verify no production job relies on a local worker. Identify project
artifacts inside shared host snapshots separately before removing anything
with unrelated content. Verify cloud function again after the last local
dependency is removed.
