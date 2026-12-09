# Capture Quest runtimes

The Node server and Cloudflare Worker share Fetch API routes, WebSocket messages,
resume tokens, round state, and job contracts. Node runs one process with native
HTTP and WebSockets. Workers use the existing Durable Object classes for rooms,
traffic limits and job leases. The public production deployment uses Workers.

| Capability | Standalone Node | Cloudflare |
| --- | --- | --- |
| Room state and job leases | SQLite files and native timers | SQLite Durable Objects and alarms |
| Text and photo judgment | OpenRouter, GPT-6.1 Terra | OpenRouter, GPT-6.1 Terra |
| Photo decoding | Sharp | Cloudflare Images binding |
| Completed games and scores | Local SQLite or configured PostgreSQL | D1 |
| Pronunciation | Local file cache or configured S3-compatible bucket | R2 via the Worker |

Both runtimes execute the durable queue in-process. Task retries preserve the
game epoch and the stable result ID. Provider errors do not become negative
photo matches. Photos are sized, decoded and stripped before inference, remain
short-lived, and are not included in result archives. Audio cache failure can
fall back to the device voice.

## Node configuration

Build assets with `npm run build`, then run `npm start`. Use Node.js 22.13 or later.
Set `CAPTURE_QUEST_DATA_DIRECTORY` to a persistent private directory (default
`~/.local/state/capture-quest/node`). Run one Node process per state directory.
The default listener is loopback on port 3000. Override it with
`CAPTURE_QUEST_HOST` and `CAPTURE_QUEST_PORT`. For HTTPS reverse proxy deployments,
set `CAPTURE_QUEST_PUBLIC_URL` to the public origin. Turn on
`CAPTURE_QUEST_TRUST_PROXY=1` only when the proxy is the sole route to the
listener and replaces forwarded client address headers.

Provide the API key through `OPENROUTER_API_KEY` or the ignored `config.js`.
Set `CAPTURE_QUEST_MODE=production` for live Node service. This requires the key
and disables mock photo responses. `OPENROUTER_MODEL` and
`OPENROUTER_VISION_MODEL` override text and photo defaults separately. Speech
settings use the `OPENROUTER_TTS_*` variables in `config.sample.js`.

For PostgreSQL, configure the `POSTGRES_*` variables and initialize its schema
with the separately authorized run of `npm run db:migrate`. For S3-compatible
audio, set `S3_ENABLED=1` and the existing `S3_*` or `AWS_*` configuration.
The app uses local storage for features whose external store is unconfigured.

## Cloudflare configuration

`cloudflare/wrangler.jsonc` selects the Worker runtime. Bind D1 as `ARCHIVE`,
R2 as `AUDIO`, and Cloudflare Images as `IMAGES`. Supply `OPENROUTER_API_KEY` as
a Worker secret. `/api/health` checks the in-cloud processor configuration
and the D1 archive schema. End-to-end validation still requires a real game.

Keep the Durable Object bindings and migration tags when updating production.
The old private polling entry point remains available to the test harness and
existing hybrid deployments. The direct Worker and Node runtimes reject that
endpoint.
