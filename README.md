# discord-twitch-live-screenshot

A Discord bot that captures a **source-quality, uncompressed (PNG) screenshot** of a
live Twitch stream from a channel URL — without depending on `yt-dlp` or `streamlink`.
It re-implements Twitch's anonymous GraphQL access-token negotiation directly.

## Features

- **`/twitch_screenshot channel_url:<string> [spoiler:<bool>]`** — slash command
  that captures the best-quality frame for a channel and replies with the PNG.
  The reply is deferred because resolution + ffmpeg can take a few seconds. The
  headline shows the channel (as a link) and current stream title, with the
  category and viewer count on a second line. The optional `spoiler` flag
  (default false) posts the screenshot spoilered.
- **Auto-embed** — when a message contains one or more Twitch **channel** URLs (VODs
  and clips are ignored), the bot replies (with mentions suppressed) with a
  screenshot per distinct live channel. The headline shows the channel and
  current title (category/viewers below). Duplicate links to the same channel are
  captured once. Offline channels are silently ignored; a live channel whose
  retrieval fails gets a generic error reply (with full detail logged). If the
  message contains the standalone word `spoiler` (case-insensitive, anywhere in
  the text), all resulting screenshots are posted spoilered.
- **Stream metadata** — title, category, and viewer count are fetched alongside
  the source URL via a second inline GQL query (no `sha256Hash` to maintain),
  concurrently so it adds ~no latency. Metadata is best-effort: if the fetch
  fails the screenshot still posts, just without the title/details.
- **Ad handling** — the access token uses `playerType: "embed"`, which yields an
  ad-free playlist for anonymous clients (the `"site"`/`"web"` player gets an
  unskippable stitched preroll). If a (rare) mid-roll is nonetheless detected in
  the playlist, the bot reports **"Commercial ad break in progress"** once
  instead of capturing the ad creative — it does not wait or retry.
- **Rate limiting** — two independent per-invocation throttles guard against
  frame-spamming: one **per user** (across all channels) and one **per
  Twitch-channel × Discord-channel**. Both default to one capture per minute,
  configurable via `RATE_LIMIT_PER_USER` / `RATE_LIMIT_PER_CHANNEL` (seconds).
  Limiting is per-invocation, not per-screenshot — a message linking N channels
  is a single user acquisition but N channel acquisitions, so one tripped
  channel doesn't block the others. A throttled invocation gets a visible reply
  (ephemeral on the slash command, a normal reply on the auto-embed path), never
  a silent drop. See [Rate limiting](#rate-limiting) below.
- **(Un)Spoiler admin command** — a message context menu command (right-click a
  bot post → Apps → **(Un)Spoiler**) that toggles the spoiler state of the
  post's attachments after the fact. Admin-only. One attachment toggles
  immediately; several open a modal asking which (`1,3` or `all`). See
  [(Un)Spoiler](#unspoiler) below.
- **Audit logging** — auth-contract failures are posted to a configured
  `AUDIT_CHANNEL`, as is the first success after a failure (a "recovery").
- **Embed suppression** (optional, off by default) — Discord auto-unfurls a Twitch
  channel link into a near-useless profile embed. When `SUPPRESS_EMBEDS` is enabled,
  the bot hides that native embed on the user's message **after** it has posted a
  screenshot for the message. See [Embed suppression](#embed-suppression) below.

## How it works

The pipeline is: channel → signed HLS access token → usher master playlist → pick
the `chunked` (source) variant → `ffmpeg` grabs one native-resolution frame as PNG.

1. **Access token** — `POST https://gql.twitch.tv/gql` with Twitch's public web
   Client-ID and an **inline GraphQL query** (`PlaybackAccessToken_Template`). In
   parallel, a second inline query fetches the stream title, category, and viewer
   count (`user.stream` / `lastBroadcast`) — best-effort, never blocking capture.
2. **Playlist** — `GET https://usher.ttvnw.net/api/channel/hls/<channel>.m3u8` with
   the signed `token`/`sig`. A `200` returns the master playlist (the channel is
   live); a `404`/`403` with an offline marker means the channel is offline.
3. **Ad check** — the chosen source media playlist is fetched once and scanned for
   a `twitch-stitched-ad` daterange. If present (a mid-roll), the bot reports the
   ad and skips the grab. The `embed` player type keeps this rare.
4. **Frame** — `ffmpeg -i <source-variant> -frames:v 1 -c:v png` → lossless PNG at
   the stream's native resolution.

### Why there is no sha256Hash to maintain

Twitch's persisted GraphQL queries are keyed by a `sha256Hash` that Twitch rotates
periodically — a hand-rolled client that hardcodes the hash breaks until it's
refreshed. **This project sends the inline query string instead of a persisted
query** (the same approach `yt-dlp` uses), so there is no rotating hash to track and
nothing to keep up to date on a schedule.

The remaining, much rarer failure mode is Twitch changing the contract itself
(retiring the anonymous Client-ID, enforcing client-integrity tokens for anonymous
requests, or altering the GraphQL schema). Those are deliberate, infrequent changes —
not something a periodic check would fix — so the bot detects them **just-in-time**:

- The resolver classifies responses into `ChannelOfflineError`, `AuthFailureError`
  (audited), or `RetrievalError`.
- An `AuthFailureError` is posted to `AUDIT_CHANNEL`; the next success posts a
  recovery notice.

If the contract ever breaks, cross-check the current approach against the vendored
references in `external_projects/`:

- `external_projects/yt-dlp/yt_dlp/extractor/twitch.py` (`_download_access_token`)
- `external_projects/streamlink/src/streamlink/plugins/twitch.py` (`TwitchAPI.access_token`)

### 1440p+ sources

Twitch caps the resolution when it signs the access token. Sources above 1080p
are withheld unless the token request comes from a **logged-in account** *and*
from an **eligible region**; otherwise the bot captures the best quality offered
(often a 720p or 1080p transcode). Two optional env vars lift the cap:

- **`TWITCH_AUTH_TOKEN`** — the `auth-token` cookie of a logged-in twitch.tv
  session. It grants **full access to that account**, so use a throwaway one.
- **`PROXY_URL`** — an `http://` or `https://` proxy (credentials allowed) in an
  eligible region. Only needed if the bot's own region is geo-blocked.

The bot also announces H.265 and AV1 support alongside H.264. Many 1440p sources
are H.265 only, and Twitch otherwise silently serves the best H.264 version
(usually 1080p). No configuration is needed for this.

Both env vars apply **only to the access-token request**. The playlist, metadata, and
ffmpeg traffic stays direct, so almost no bandwidth goes through the proxy. (Note
that ffmpeg silently ignores `https://` proxies.)

If that request fails (expired login, proxy down, 8s timeout), the bot logs a
warning and retries anonymously without the proxy, so only quality is lost. The
failure is posted to `AUDIT_CHANNEL` once, naming the login or the proxy, and
again when it recovers. It is detected on the next capture, not by polling.

### Rate limiting

Two independent fixed-window throttles, both enforced **per invocation** before
any capture work runs:

- **`RATE_LIMIT_PER_USER`** (default `60` seconds) — at most one invocation per
  user, counted across every channel they link. Keyed by Discord user id.
- **`RATE_LIMIT_PER_CHANNEL`** (default `60` seconds) — at most one capture per
  **Twitch channel per Discord channel**. Keyed by `twitchLogin:discordChannelId`,
  so the same stream can still be captured concurrently in different rooms.

Both accept a positive integer number of seconds; a non-positive or non-integer
value is rejected at startup. An invocation must pass **both** limiters to
proceed.

Because limiting is per-invocation rather than per-screenshot, a single message
linking several channels consumes **one** user slot but **one channel slot per
linked channel** — so a channel that's currently throttled is skipped while the
rest of the message's channels still capture.

A throttled invocation always gets feedback, never a silent failure:

- **Slash command** — an **ephemeral** reply (only the invoker sees it). The
  limit is checked *before* the reply is deferred, since a deferred reply can't
  later be made ephemeral.
- **Auto-embed** — a normal reply on the user's message. The per-user limit is
  checked once; if it trips, nothing is captured. Otherwise, if one or more
  linked channels trip the per-channel limit, a single notice is posted and the
  un-throttled channels still capture.

The limiter is **in-memory**: windows reset on restart and are not shared across
processes. That's fine for a single-instance bot; running multiple replicas
would need a shared backing store (the `RateLimiter` port makes that a drop-in
adapter swap).

### (Un)Spoiler

Discord has no mutable "spoiler" flag on attachments — spoilering is the
`SPOILER_` filename prefix, fixed at upload time. The **(Un)Spoiler** message
context menu command works around that: the bot edits its own message and
re-uploads the attachments (discord.js re-downloads each attachment URL
itself), flipping the prefix on the selected ones. All attachments are rebuilt
in their original order so the visual grid — and therefore 1-indexed selection —
stays stable across repeated toggles.

Usage (right-click / long-press a **bot** post → Apps → **(Un)Spoiler**):

- **One attachment** — its spoiler state is toggled immediately.
- **Several attachments** — a modal asks which to flip: a 1-indexed,
  comma-separated list (e.g. `1,3`, matching the grid order top-left to
  bottom-right) or `all` (case-insensitive). Each selected attachment is
  *toggled* — spoilered ones become visible and vice versa.

Notes:

- **Admin-only**: registered with Administrator default permissions *and*
  enforced at runtime, so re-exposing it via Integration settings has no effect.
- Guild-only; it only works on the bot's own messages (Discord forbids editing
  anyone else's attachments regardless of permissions).
- Re-uploading assigns new attachment ids/URLs. The old CDN URL keeps working
  until its signature expires (~24h), so this is "spoiler going forward", not
  retroactive scrubbing.
- Feedback is always ephemeral — only the invoking admin sees it.
- Run `bun run deploy-commands` again after updating to register the command.

### Embed suppression

When a user posts a Twitch channel link, Discord auto-unfurls it into a profile
embed that duplicates information and adds little next to the bot's screenshot.
Setting `SUPPRESS_EMBEDS=true` (accepts `true`/`false`/`1`/`0`, case-insensitive;
default `false`) makes the bot hide that native embed.

**What it does:** sets Discord's `SUPPRESS_EMBEDS` flag on the user's message,
which hides Discord's auto-generated link unfurls on it. This is **all-or-nothing
per message** — Discord offers no way to suppress a single embed, so if the
message contains other links, their unfurls are hidden too. Rich embeds a bot
explicitly attaches are unaffected.

**When it triggers:** only after the bot **successfully posts a screenshot** for
at least one channel linked in that message. Messages where no screenshot was
posted (offline-only, or retrieval failed) keep their native embed untouched.

**How it handles timing:** Discord attaches the auto-embed asynchronously, so it
can arrive before or after the bot's reply. The bot suppresses immediately if the
embed already exists when the screenshot is posted, otherwise it waits for the
`messageUpdate` that adds the embed and suppresses then. Per-message tracking is
evicted after 60s.

**Permission:** requires **Manage Messages** in the channel (editing another
user's message). Without it the suppress call fails with `50013` (logged) and the
rest of the bot is unaffected.

## Prerequisites

- [Bun](https://bun.com)
- **ffmpeg** on `PATH` (or set `FFMPEG_PATH`). This is a required system dependency —
  decoding H.264/H.265/AV1 HLS segments to an image is exactly what ffmpeg is for.

## Setup

```bash
bun install
cp .env.example .env   # then fill in the values
```

Required env vars (see `.env.example`): `DISCORD_TOKEN`, `DISCORD_APP_ID`,
`AUDIT_CHANNEL`. Optional: `DEV_GUILD_ID`, `LOG_LEVEL`, `FFMPEG_PATH`,
`TWITCH_AUTH_TOKEN` / `PROXY_URL` (see [1440p+ sources](#1440p-sources)),
`SUPPRESS_EMBEDS` (see [Embed suppression](#embed-suppression)),
`RATE_LIMIT_PER_USER` / `RATE_LIMIT_PER_CHANNEL` (see
[Rate limiting](#rate-limiting)). Bun loads `.env` automatically.

### Discord Developer Portal

In the [Developer Portal](https://discord.com/developers/applications):

- **Privileged intent** — under **Bot → Privileged Gateway Intents**, enable
  **Message Content Intent**. The auto-embed feature reads message text to find
  Twitch URLs and cannot work without it. (Privileged but does not require
  verification until the bot is in 100+ servers.)
- **Bot permissions** — the bot's role needs the following in any channel it
  should operate in (and in `AUDIT_CHANNEL`):
  - **View Channel** — to see the channel and receive its message events
  - **Read Message History** — required by `message.reply()`, which references the
    original message
  - **Send Messages** — to reply
  - **Attach Files** — to upload the screenshot (without this you'll get
    `DiscordAPIError: Missing Permissions`, code `50013`)
  - **Manage Messages** — *optional*, only needed when `SUPPRESS_EMBEDS` is
    enabled. Required to edit another user's message to hide its auto-embed.
    Without it, suppression silently no-ops (logged as code `50013`) and
    everything else still works.

  When generating an invite under **OAuth2 → URL Generator**, select the `bot`
  and `applications.commands` scopes plus the permissions above.

## Running

```bash
bun run deploy-commands   # register the slash command (once, or after changes)
bun run start             # start the bot
bun run dev               # start with --watch
```

## Docker

The image embeds a statically-linked `ffmpeg` release build (from
[ffmpeg.martin-riedl.de](https://ffmpeg.martin-riedl.de)), so the container
needs no system ffmpeg and works out of the box. The version and per-arch build
ids are pinned via `ARG`s in the `Dockerfile`, and the download is verified
against its published sha256. It is downloaded in an isolated
build stage and copied to `/home/bun/.local/bin/ffmpeg`, which is on the
runtime user's `PATH` — so the app's default `ffmpegPath` of `"ffmpeg"` resolves
it with no `FFMPEG_PATH` override. Builds are multi-arch (`amd64` / `arm64`).

```bash
cp .env.example .env      # then fill in the values
bun run local:prod:up     # docker compose up --build -d
bun run local:prod:down   # docker compose down
```

The container runs the bot (`bun run start`). Slash-command registration
(`deploy-commands`) is a one-time host task — run it once against your
application before starting the container.

## Development

```bash
bun run typecheck
bun run codecheck:fix
bun run test
```

## Architecture

Hexagonal / DDD layering (`src/`):

- `domain/` — `TwitchChannel` (URL parsing/validation), HLS playlist parsing,
  error hierarchy, and port interfaces (`StreamResolver`, `FrameGrabber`,
  `AuditLogger`, `Logger`). No outward dependencies.
- `application/` — `ScreenshotService` orchestrates resolve → grab and tracks
  auth-contract health (broken ↔ recovered).
- `infrastructure/` — adapters: `TwitchGqlResolver` (fetch), `FfmpegFrameGrabber`
  (system ffmpeg), `DiscordBot` / `DiscordAuditLogger` (discord.js), pino logger,
  env config.
