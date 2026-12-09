# Capture Quest

<img width="1389" height="970" alt="Screenshot 2026-08-12 at 10 45 03 PM" src="https://github.com/user-attachments/assets/8b450a77-d6c6-442f-934f-efbc020fbc9a" />

Capture Quest is a realtime camera scavenger hunt PWA for homes, classrooms, parties, and small groups. One player creates a game, shares a QR code or Game ID, and up to 50 players race to photograph safe everyday objects before the clock runs out.

Capture Quest runs as a Cloudflare Worker or a standalone Node.js server. Both runtimes serve the PWA and share the game, WebSocket and background-job logic. Text and photo verification use OpenRouter GPT-6.1 Terra. Pronunciation uses a separate speech model.

## Features

- One-click game creation, plus join by QR code, URL, or Crockford Base32 Game ID.
- Avatar-based lobby with random funny animal names, local name persistence, shake-to-randomize, and tap-to-ready controls.
- Owner lobby controls for challenge language, optional object or AI guide, and team-up mode before start.
- Phone/tablet camera gameplay with client-side image downscaling before upload, flashlight support where browsers allow it, and secure-context HTTPS tunnel support for mobile testing.
- Owner controls for start, pause, end, and restart with the same group.
- Players auto-ready when joining; owner start is gated until every player is ready.
- Reconnect support, local player UUIDs, and one online session per player.
- AI-generated object rounds with optional owner-provided word list or prompt guide that AI refines for safety and camera recognition.
- Language-aware challenges, language tags, and optional pronunciation audio buttons.
- Image verification accepts recognizable real objects, photos, drawings, stickers, or icons of the target.
- Sequential verification queues per game so only one photo is verified at a time in each game.
- Miss penalties only for active, unsolved challenges; stale or already-solved submissions are ignored.
- Skip voting for hard-to-find objects with strict majority thresholds; team mode requires full-team skip votes from a majority of teams.
- Optional team-up mode with red/blue team balancing, team scoreboards, and final contributor breakdowns.
- Lobby, in-game, and countdown music with per-user BGM mute stored in local storage.

Game IDs use Crockford Base32. Player-entered codes accept lowercase letters, hyphens or spaces, `O` as `0`, and `I`/`L` as `1`.

## Run on Node.js

Node.js 22.13 or later runs the full app in a single process. Room state and results
use SQLite by default, and generated pronunciation audio is cached on disk.
Configured PostgreSQL and S3-compatible storage can replace those defaults.

```sh
npm ci
npm run build
npm start
```

The server defaults to `http://127.0.0.1:3000`. For a deployed Node server, set
`CAPTURE_QUEST_MODE=production`, provide `OPENROUTER_API_KEY` through the
environment or private `config.js`, and put it behind an HTTPS reverse proxy
for browser camera access. See [runtime configuration](docs/HYBRID_ARCHITECTURE.md).

## Run on Cloudflare

The Worker serves the same PWA and API. Durable Objects preserve rooms and job
leases, Cloudflare Images prepares submitted photos, D1 stores completed results,
and R2 stores pronunciation audio. The production Worker executes jobs itself.

Use the project's pinned Wrangler. See [deployment and historical migration](docs/PUBLISHING.md)
before changing a live service.

## Checks

Run `npm run ci` for both runtimes, or `npm run test:hybrid` for the existing
isolated 50-player transport gate. Neither check connects to production.
See [test scope](docs/TESTING.md).

## Music Credits

Bundled BGM files are converted to MP3 for browser compatibility. Source tracks:

- Lobby: [Flowerbed Fields [Loop]](https://opengameart.org/content/flowerbed-fields-loop) by Zane Little Music, CC0.
- In-game: [BooxBep Chiptune](https://opengameart.org/content/booxbep-chiptune) by Fupi, CC0.
- Last 10 seconds: [Fast fight / battle music (looped)](https://opengameart.org/content/fast-fight-battle-music-looped) by XCVG, based on work by Ville Nousiainen, CC0.

## Icon Credits

- Flashlight icon: [Phosphor Icons](https://phosphoricons.com/), MIT License.

## License

This project is licensed under the MIT License. See [LICENSE](LICENSE).
