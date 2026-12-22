import {
	AuthFailureError,
	ChannelOfflineError,
	RetrievalError,
} from "../../domain/errors";
import {
	hasAdBreak,
	parseMasterPlaylist,
	selectSourceVariant,
} from "../../domain/playlist";
import type {
	AccessFallback,
	Logger,
	ResolvedStream,
	StreamMetadata,
	StreamResolver,
} from "../../domain/ports";
import type { TwitchChannel } from "../../domain/twitch-channel";

/**
 * Twitch's public, anonymous web Client-ID. Shared by the website's logged-out
 * player; streamlink and yt-dlp use the same value. No secret/rotation.
 */
const CLIENT_ID = "kimne78kx3ncx6brgo4mv6wki5h1ko";

const GQL_ENDPOINT = "https://gql.twitch.tv/gql";
const USHER_BASE = "https://usher.ttvnw.net/api/channel/hls";

/**
 * Codecs announced to usher; all are decodable by the bundled ffmpeg. Twitch
 * silently withholds variants in codecs not listed here. Many 1440p sources are
 * H.265 with H.264 only from 1080p down, so "h264" alone would cap quality.
 */
const SUPPORTED_CODECS = "av1,h265,h264";

/**
 * A desktop browser UA. Twitch began requiring a non-default UA on the access
 * token request (streamlink#6574); we mirror that here.
 */
const USER_AGENT =
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

/**
 * Inline GraphQL query for the stream playback access token.
 *
 * IMPORTANT: this deliberately sends the query *string* rather than a persisted
 * query (`sha256Hash`). yt-dlp does the same. This is what makes the flow robust
 * — there is no rotating hash to keep in sync. If Twitch ever retires inline
 * queries or this Client-ID, cross-check the current approach against:
 *   - external_projects/yt-dlp/yt_dlp/extractor/twitch.py (_download_access_token)
 *   - external_projects/streamlink/src/streamlink/plugins/twitch.py (TwitchAPI.access_token)
 */
const ACCESS_TOKEN_QUERY = `query PlaybackAccessToken_Template($login: String!, $isLive: Boolean!, $vodID: ID!, $isVod: Boolean!, $playerType: String!) {  streamPlaybackAccessToken(channelName: $login, params: {platform: "web", playerBackend: "mediaplayer", playerType: $playerType}) @include(if: $isLive) {    value    signature    __typename  }  videoPlaybackAccessToken(id: $vodID, params: {platform: "web", playerBackend: "mediaplayer", playerType: $playerType}) @include(if: $isVod) {    value    signature    __typename  }}`;

/**
 * Inline GraphQL query for decorative stream metadata (title/game/viewers).
 *
 * Like {@link ACCESS_TOKEN_QUERY}, this sends the query *string* rather than a
 * persisted query, so there is no `sha256Hash` to keep in sync. Field names were
 * verified against the live endpoint (`user.stream.viewersCount`, `game.displayName`,
 * `lastBroadcast.title`). A null `stream` means offline.
 */
const STREAM_METADATA_QUERY = `query($login: String!) {  user(login: $login) {    lastBroadcast {      title    }    stream {      id      viewersCount      game {        displayName      }    }  }}`;

interface PlaybackAccessToken {
	value: string;
	signature: string;
}

interface GqlResponse {
	data?: {
		streamPlaybackAccessToken?: PlaybackAccessToken | null;
	};
	errors?: Array<{ message: string }>;
}

interface MetadataResponse {
	data?: {
		user?: {
			lastBroadcast?: { title?: string | null } | null;
			stream?: {
				viewersCount?: number | null;
				game?: { displayName?: string | null } | null;
			} | null;
		} | null;
	};
}

/**
 * Timeout for the privileged token request, so a hung proxy degrades to the
 * anonymous fallback instead of stalling the capture.
 */
const PRIVILEGED_TIMEOUT_MS = 8_000;

/**
 * Optional credentials that lift Twitch's quality cap on the access token.
 *
 * Twitch decides the maximum resolution when it signs the token: 1440p and up
 * require a logged-in account AND a client IP in an eligible region. Later
 * requests (usher, media playlist, segments) honor the signed token wherever
 * they come from, so only the token request uses these.
 */
interface TokenRequestAccess {
	/** Twitch `auth-token` cookie value. Grants full account access: never log. */
	authToken?: string;
	/** HTTP(S) proxy URL, possibly containing credentials: never log. */
	proxyUrl?: string;
}

/** Substrings in a usher error body that mean "channel is simply not live". */
const OFFLINE_MARKERS = [
	"transcode does not exist",
	"can not find channel",
	"this channel is offline",
];

/**
 * {@link StreamResolver} implementation using Twitch's anonymous GQL +
 * usher.ttvnw.net negotiation. Pure `fetch`; no third-party SDK.
 *
 * When {@link TokenRequestAccess} is supplied, the access token is requested
 * with it first to unlock higher source qualities, falling back to the plain
 * anonymous request if that fails.
 */
export class TwitchGqlResolver implements StreamResolver {
	constructor(
		private readonly logger: Logger,
		private readonly fetchImpl: typeof fetch = fetch,
		private readonly tokenAccess: TokenRequestAccess = {},
	) {}

	async resolve(channel: TwitchChannel): Promise<ResolvedStream> {
		// Fetch the signed token and the decorative metadata concurrently; both are
		// independent POSTs to the same GQL endpoint, so the metadata costs ~0 added
		// latency. Metadata is best-effort and never blocks the source resolution.
		const [{ token, accessFallback }, metadata] = await Promise.all([
			this.fetchAccessToken(channel),
			this.fetchStreamMetadata(channel),
		]);
		const playlist = await this.fetchPlaylist(channel, token);
		const variant = selectSourceVariant(parseMasterPlaylist(playlist));
		this.logger.debug(
			{
				channel: channel.login,
				variant: variant.name,
				resolution: variant.resolution,
			},
			"Selected source variant",
		);
		return { sourceUrl: variant.url, metadata, accessFallback };
	}

	async checkAdBreak(sourceUrl: string): Promise<boolean> {
		try {
			// Cache-bust so we observe the live edge, not a stale window: a media
			// playlist URL is otherwise served from cache for its target duration.
			const url = new URL(sourceUrl);
			url.searchParams.set("_", String(Date.now()));
			// Deliberately no browser User-Agent: this is the session's first media
			// playlist request, and for logged-in tokens a browser UA here makes
			// Twitch stitch a 30s preroll into the session. Verified live.
			const res = await this.fetchImpl(url.toString());
			if (!res.ok) return false;
			return hasAdBreak(await res.text());
		} catch (err) {
			// Best-effort: any failure must not block the screenshot pipeline.
			this.logger.debug(
				{ err },
				"Ad-break check failed (non-fatal); assuming no ad",
			);
			return false;
		}
	}

	/**
	 * Best-effort fetch of decorative broadcast metadata. Never throws: any
	 * failure (network, schema drift, missing fields) resolves to `undefined` so
	 * the screenshot pipeline is unaffected.
	 */
	private async fetchStreamMetadata(
		channel: TwitchChannel,
	): Promise<StreamMetadata | undefined> {
		try {
			const res = await this.fetchImpl(GQL_ENDPOINT, {
				method: "POST",
				headers: {
					"Client-ID": CLIENT_ID,
					"Content-Type": "text/plain;charset=UTF-8",
					"User-Agent": USER_AGENT,
				},
				body: JSON.stringify({
					query: STREAM_METADATA_QUERY,
					variables: { login: channel.login },
				}),
			});
			if (!res.ok) return undefined;

			const json = (await res.json()) as MetadataResponse;
			const user = json.data?.user;
			if (!user) return undefined;

			const title = user.lastBroadcast?.title ?? undefined;
			const game = user.stream?.game?.displayName ?? undefined;
			const viewersCount = user.stream?.viewersCount ?? undefined;
			// Omit the object entirely if nothing useful came back.
			if (
				title === undefined &&
				game === undefined &&
				viewersCount === undefined
			)
				return undefined;
			return { title, game, viewersCount };
		} catch (err) {
			this.logger.debug(
				{ channel: channel.login, err },
				"Stream metadata fetch failed (non-fatal)",
			);
			return undefined;
		}
	}

	/**
	 * Obtain a playback token, preferring the privileged request when configured.
	 *
	 * An expired login or a broken proxy must only cost quality, not the
	 * screenshot, so any privileged failure is retried anonymously and directly.
	 * The reason is returned so the caller can report the degradation.
	 */
	private async fetchAccessToken(
		channel: TwitchChannel,
	): Promise<{ token: PlaybackAccessToken; accessFallback?: AccessFallback }> {
		const { authToken, proxyUrl } = this.tokenAccess;
		if (authToken === undefined && proxyUrl === undefined) {
			return { token: await this.requestAccessToken(channel) };
		}
		try {
			const token = await this.requestAccessToken(channel, {
				headers: authToken ? { Authorization: `OAuth ${authToken}` } : {},
				proxy: proxyUrl,
				signal: AbortSignal.timeout(PRIVILEGED_TIMEOUT_MS),
			});
			return { token };
		} catch (err) {
			this.logger.warn(
				{ channel: channel.login, err },
				"Privileged Twitch token request failed; falling back to anonymous (quality may be capped). Check TWITCH_AUTH_TOKEN and PROXY_URL",
			);
			return {
				token: await this.requestAccessToken(channel),
				accessFallback: describeFallback(err, this.tokenAccess),
			};
		}
	}

	/** POST the inline GQL query and extract the signed token. */
	private async requestAccessToken(
		channel: TwitchChannel,
		privileged: {
			headers?: Record<string, string>;
			proxy?: string;
			signal?: AbortSignal;
		} = {},
	): Promise<PlaybackAccessToken> {
		const body = {
			operationName: "PlaybackAccessToken_Template",
			query: ACCESS_TOKEN_QUERY,
			variables: {
				isLive: true,
				login: channel.login,
				isVod: false,
				vodID: "",
				// "embed" (streamlink's default) yields an ad-free playlist for
				// anonymous clients, whereas "site" gets a stitched preroll that
				// cannot be waited out — each session re-mints a fresh one. Verified
				// live: "embed" → no twitch-stitched-ad marker, "site" → preroll.
				playerType: "embed",
			},
		};

		let res: Response;
		try {
			res = await this.fetchImpl(GQL_ENDPOINT, {
				...privileged,
				method: "POST",
				headers: {
					"Client-ID": CLIENT_ID,
					"Content-Type": "text/plain;charset=UTF-8",
					"User-Agent": USER_AGENT,
					...privileged.headers,
				},
				body: JSON.stringify(body),
			});
		} catch (cause) {
			throw new RetrievalError("Network error contacting Twitch GQL", {
				cause,
			});
		}

		// 401/403 from GQL itself means the request's contract (or, for a privileged
		// request, its login) was rejected — audit-worthy if it reaches the caller.
		if (res.status === 401 || res.status === 403) {
			throw new AuthFailureError("Twitch GQL rejected the token request", {
				stage: "gql",
				status: res.status,
				body: (await safeText(res)).slice(0, 500),
			});
		}
		if (!res.ok) {
			throw new RetrievalError(`Twitch GQL returned HTTP ${res.status}`);
		}

		let json: GqlResponse;
		try {
			json = (await res.json()) as GqlResponse;
		} catch (cause) {
			throw new RetrievalError("Twitch GQL returned non-JSON response", {
				cause,
			});
		}

		if (json.errors && json.errors.length > 0) {
			// GQL-level errors on a 200 typically mean the query shape is no longer
			// accepted (schema change) — treat as an auth-contract failure.
			throw new AuthFailureError(
				`Twitch GQL error: ${json.errors.map((e) => e.message).join("; ")}`,
				{
					stage: "gql",
					status: res.status,
					body: JSON.stringify(json.errors).slice(0, 500),
				},
			);
		}

		const token = json.data?.streamPlaybackAccessToken;
		if (!token?.value || !token.signature) {
			throw new AuthFailureError(
				"Twitch GQL response missing playback access token",
				{
					stage: "gql",
					status: res.status,
					body: JSON.stringify(json).slice(0, 500),
				},
			);
		}
		return token;
	}

	/** Request the usher master playlist; classify offline vs. auth vs. other. */
	private async fetchPlaylist(
		channel: TwitchChannel,
		token: PlaybackAccessToken,
	): Promise<string> {
		const params = new URLSearchParams({
			allow_source: "true",
			allow_audio_only: "true",
			p: String(Math.floor(Math.random() * 9_999_999)),
			platform: "web",
			player: "twitchweb",
			playlist_include_framerate: "true",
			supported_codecs: SUPPORTED_CODECS,
			sig: token.signature,
			token: token.value,
		});
		const url = `${USHER_BASE}/${channel.login}.m3u8?${params.toString()}`;

		let res: Response;
		try {
			res = await this.fetchImpl(url, {
				headers: { "User-Agent": USER_AGENT },
			});
		} catch (cause) {
			throw new RetrievalError("Network error contacting Twitch usher", {
				cause,
			});
		}

		if (res.ok) {
			return await res.text();
		}

		const text = (await safeText(res)).toLowerCase();

		// Offline / nonexistent channels return 404 (or 403) with a recognizable body.
		if (
			(res.status === 404 || res.status === 403) &&
			OFFLINE_MARKERS.some((m) => text.includes(m))
		) {
			throw new ChannelOfflineError(channel.login);
		}

		// A 403 that is NOT an offline marker suggests the token/contract was
		// rejected — e.g. integrity enforcement. Audit it.
		if (res.status === 401 || res.status === 403) {
			throw new AuthFailureError("Twitch usher rejected the playback token", {
				stage: "usher",
				status: res.status,
				body: text.slice(0, 500),
			});
		}

		// Anything else with an offline marker (defensive) → offline; else error.
		if (OFFLINE_MARKERS.some((m) => text.includes(m))) {
			throw new ChannelOfflineError(channel.login);
		}
		throw new RetrievalError(
			`Twitch usher returned HTTP ${res.status}: ${text.slice(0, 200)}`,
		);
	}
}

/**
 * Attribute a failed privileged token request to the login or the proxy.
 *
 * Only meaningful once the anonymous, direct retry has succeeded: that rules out
 * Twitch itself being down, so a network-level failure points at the proxy.
 */
function describeFallback(
	err: unknown,
	access: TokenRequestAccess,
): AccessFallback {
	if (
		err instanceof AuthFailureError &&
		err.detail.status === 401 &&
		access.authToken !== undefined
	) {
		return {
			culprit: "login",
			message: "Twitch rejected the login (HTTP 401)",
		};
	}
	const cause = err instanceof RetrievalError ? err.cause : undefined;
	if (cause !== undefined && access.proxyUrl !== undefined) {
		return {
			culprit: "proxy",
			message: `Request through the proxy failed (${errorCode(cause)})`,
		};
	}
	return {
		culprit: "unknown",
		message: err instanceof Error ? err.message : "Unknown error",
	};
}

/**
 * Identify an error by code or name only. Network error *messages* can contain
 * the proxy hostname, which must not reach the audit channel.
 */
function errorCode(err: unknown): string {
	if (!(err instanceof Error)) return "unknown error";
	return "code" in err && typeof err.code === "string" ? err.code : err.name;
}

/** Read a response body as text without throwing. */
async function safeText(res: Response): Promise<string> {
	try {
		return await res.text();
	} catch {
		return "";
	}
}
