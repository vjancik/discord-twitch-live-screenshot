import { describe, expect, test } from "bun:test";
import {
	AuthFailureError,
	ChannelOfflineError,
	RetrievalError,
} from "../../domain/errors";
import type { Logger } from "../../domain/ports";
import { TwitchChannel } from "../../domain/twitch-channel";
import { TwitchGqlResolver } from "./gql-resolver";

const noopLogger: Logger = {
	debug() {},
	info() {},
	warn() {},
	error() {},
	child() {
		return noopLogger;
	},
};

const channel = TwitchChannel.parse("somechannel");

function jsonResponse(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}
function textResponse(status: number, body: string): Response {
	return new Response(body, { status });
}

const VALID_TOKEN = {
	data: { streamPlaybackAccessToken: { value: "v", signature: "s" } },
};
const METADATA = {
	data: {
		user: {
			lastBroadcast: { title: "playing games" },
			stream: { id: "1", viewersCount: 1234, game: { displayName: "Chess" } },
		},
	},
};
const MASTER_PLAYLIST = `#EXTM3U
#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="chunked",NAME="1080p60 (source)"
#EXT-X-STREAM-INF:BANDWIDTH=8579821,RESOLUTION=1920x1080,VIDEO="chunked"
https://example.ttvnw.net/source.m3u8`;

/** True if a GQL request body carries the access-token query. */
function isTokenRequest(init?: RequestInit): boolean {
	const body = typeof init?.body === "string" ? init.body : "";
	return body.includes("PlaybackAccessToken_Template");
}

/**
 * Build a fetch stub that routes by URL/body: the access-token GQL POST, the
 * metadata GQL POST (same endpoint, different query), and the usher GET. The
 * token and metadata calls race (Promise.all), so order is not guaranteed.
 */
function stubFetch(
	gql: Response,
	usher?: Response,
	metadata: Response = jsonResponse(200, METADATA),
): typeof fetch {
	return (async (url: string, init?: RequestInit) => {
		if (url.includes("gql.twitch.tv")) {
			// `gql` is intended as the token response; route metadata separately, but
			// re-clone so a test that asserts on the token error isn't masked.
			return isTokenRequest(init) ? gql.clone() : metadata.clone();
		}
		if (usher === undefined) throw new Error("unexpected usher fetch");
		return usher;
	}) as unknown as typeof fetch;
}

describe("TwitchGqlResolver", () => {
	test("resolves the source variant url and metadata for a live channel", async () => {
		const resolver = new TwitchGqlResolver(
			noopLogger,
			stubFetch(
				jsonResponse(200, VALID_TOKEN),
				textResponse(200, MASTER_PLAYLIST),
			),
		);
		await expect(resolver.resolve(channel)).resolves.toEqual({
			sourceUrl: "https://example.ttvnw.net/source.m3u8",
			metadata: { title: "playing games", game: "Chess", viewersCount: 1234 },
		});
	});

	test("announces every decodable codec so H.265/AV1 sources aren't withheld", async () => {
		let usherUrl = "";
		const base = stubFetch(
			jsonResponse(200, VALID_TOKEN),
			textResponse(200, MASTER_PLAYLIST),
		);
		const resolver = new TwitchGqlResolver(noopLogger, (async (
			url: string,
			init?: RequestInit,
		) => {
			if (url.includes("usher")) usherUrl = url;
			return base(url, init);
		}) as unknown as typeof fetch);
		await resolver.resolve(channel);
		const codecs = new URL(usherUrl).searchParams.get("supported_codecs");
		expect(codecs?.split(",").sort()).toEqual(["av1", "h264", "h265"]);
	});

	test("source resolution succeeds even when metadata fetch fails", async () => {
		const resolver = new TwitchGqlResolver(
			noopLogger,
			stubFetch(
				jsonResponse(200, VALID_TOKEN),
				textResponse(200, MASTER_PLAYLIST),
				textResponse(500, "boom"),
			),
		);
		const result = await resolver.resolve(channel);
		expect(result.sourceUrl).toBe("https://example.ttvnw.net/source.m3u8");
		expect(result.metadata).toBeUndefined();
	});

	test("omits metadata fields that are absent (offline-ish stream)", async () => {
		const resolver = new TwitchGqlResolver(
			noopLogger,
			stubFetch(
				jsonResponse(200, VALID_TOKEN),
				textResponse(200, MASTER_PLAYLIST),
				jsonResponse(200, {
					data: {
						user: { lastBroadcast: { title: "old title" }, stream: null },
					},
				}),
			),
		);
		const result = await resolver.resolve(channel);
		expect(result.metadata).toEqual({
			title: "old title",
			game: undefined,
			viewersCount: undefined,
		});
	});

	test("maps usher 404 'transcode does not exist' to ChannelOfflineError", async () => {
		const usher = textResponse(
			404,
			JSON.stringify([{ error: "transcode does not exist" }]),
		);
		const resolver = new TwitchGqlResolver(
			noopLogger,
			stubFetch(jsonResponse(200, VALID_TOKEN), usher),
		);
		await expect(resolver.resolve(channel)).rejects.toBeInstanceOf(
			ChannelOfflineError,
		);
	});

	test("maps usher 'can not find channel' to ChannelOfflineError", async () => {
		const usher = textResponse(
			404,
			JSON.stringify([{ error: "Can not find channel" }]),
		);
		const resolver = new TwitchGqlResolver(
			noopLogger,
			stubFetch(jsonResponse(200, VALID_TOKEN), usher),
		);
		await expect(resolver.resolve(channel)).rejects.toBeInstanceOf(
			ChannelOfflineError,
		);
	});

	test("maps GQL 403 to AuthFailureError", async () => {
		const resolver = new TwitchGqlResolver(
			noopLogger,
			stubFetch(textResponse(403, "forbidden")),
		);
		await expect(resolver.resolve(channel)).rejects.toBeInstanceOf(
			AuthFailureError,
		);
	});

	test("maps GQL errors[] (schema change) to AuthFailureError", async () => {
		const resolver = new TwitchGqlResolver(
			noopLogger,
			stubFetch(
				jsonResponse(200, { errors: [{ message: "PersistedQueryNotFound" }] }),
			),
		);
		await expect(resolver.resolve(channel)).rejects.toBeInstanceOf(
			AuthFailureError,
		);
	});

	test("maps missing token in a 200 response to AuthFailureError", async () => {
		const resolver = new TwitchGqlResolver(
			noopLogger,
			stubFetch(
				jsonResponse(200, { data: { streamPlaybackAccessToken: null } }),
			),
		);
		await expect(resolver.resolve(channel)).rejects.toBeInstanceOf(
			AuthFailureError,
		);
	});

	test("maps usher 403 WITHOUT offline marker to AuthFailureError", async () => {
		const usher = textResponse(
			403,
			JSON.stringify([{ error: "token invalid" }]),
		);
		const resolver = new TwitchGqlResolver(
			noopLogger,
			stubFetch(jsonResponse(200, VALID_TOKEN), usher),
		);
		await expect(resolver.resolve(channel)).rejects.toBeInstanceOf(
			AuthFailureError,
		);
	});

	test("maps usher 5xx to RetrievalError", async () => {
		const usher = textResponse(503, "service unavailable");
		const resolver = new TwitchGqlResolver(
			noopLogger,
			stubFetch(jsonResponse(200, VALID_TOKEN), usher),
		);
		await expect(resolver.resolve(channel)).rejects.toBeInstanceOf(
			RetrievalError,
		);
	});
});

describe("TwitchGqlResolver.checkAdBreak", () => {
	const AD = `#EXTM3U\n#EXT-X-DATERANGE:ID="a",CLASS="twitch-stitched-ad",START-DATE="2026-06-29T09:00:00.000Z"`;
	const CLEAN = `#EXTM3U\n#EXTINF:2.0,\nhttps://x/seg.ts`;

	test("true when the playlist has a stitched-ad daterange", async () => {
		const resolver = new TwitchGqlResolver(noopLogger, (async () =>
			textResponse(200, AD)) as unknown as typeof fetch);
		expect(await resolver.checkAdBreak("https://x/source.m3u8")).toBe(true);
	});

	test("false for a clean playlist", async () => {
		const resolver = new TwitchGqlResolver(noopLogger, (async () =>
			textResponse(200, CLEAN)) as unknown as typeof fetch);
		expect(await resolver.checkAdBreak("https://x/source.m3u8")).toBe(false);
	});

	test("false (best-effort) on a non-OK playlist fetch", async () => {
		const resolver = new TwitchGqlResolver(noopLogger, (async () =>
			textResponse(500, "boom")) as unknown as typeof fetch);
		expect(await resolver.checkAdBreak("https://x/source.m3u8")).toBe(false);
	});

	test("false (best-effort) on a network error", async () => {
		const resolver = new TwitchGqlResolver(noopLogger, (async () => {
			throw new Error("network down");
		}) as unknown as typeof fetch);
		expect(await resolver.checkAdBreak("https://x/source.m3u8")).toBe(false);
	});

	test("sends no browser User-Agent (it triggers a preroll when logged in)", async () => {
		let headers: Headers | undefined;
		const resolver = new TwitchGqlResolver(noopLogger, (async (
			_url: string,
			init?: RequestInit,
		) => {
			headers = new Headers(init?.headers);
			return textResponse(200, CLEAN);
		}) as unknown as typeof fetch);
		await resolver.checkAdBreak("https://x/source.m3u8");
		expect(headers?.has("User-Agent")).toBe(false);
	});

	test("cache-busts the playlist url with a query param", async () => {
		let seenUrl = "";
		const resolver = new TwitchGqlResolver(noopLogger, (async (u: string) => {
			seenUrl = u;
			return textResponse(200, CLEAN);
		}) as unknown as typeof fetch);
		await resolver.checkAdBreak("https://x/source.m3u8");
		expect(seenUrl).toMatch(/[?&]_=\d+/);
	});
});

describe("TwitchGqlResolver privileged token request", () => {
	const ACCESS = {
		authToken: "secret-login",
		proxyUrl: "https://user:pass@proxy.example:8443",
	};

	interface SeenRequest {
		kind: "token" | "metadata" | "usher";
		authorization: string | null;
		proxy: unknown;
	}

	/**
	 * Records the login/proxy used per request. `onPrivileged` answers token
	 * requests that carry a login or proxy; anonymous ones always succeed.
	 */
	function recordingFetch(onPrivileged: () => Response) {
		const seen: SeenRequest[] = [];
		const impl = (async (url: string, init?: BunFetchRequestInit) => {
			const kind = !url.includes("gql.twitch.tv")
				? "usher"
				: isTokenRequest(init)
					? "token"
					: "metadata";
			const authorization = new Headers(init?.headers).get("Authorization");
			seen.push({ kind, authorization, proxy: init?.proxy });
			if (kind === "usher") return textResponse(200, MASTER_PLAYLIST);
			if (kind === "metadata") return jsonResponse(200, METADATA);
			return authorization !== null || init?.proxy !== undefined
				? onPrivileged()
				: jsonResponse(200, VALID_TOKEN);
		}) as unknown as typeof fetch;
		return { impl, seen };
	}

	test("sends login and proxy on the token request only", async () => {
		const { impl, seen } = recordingFetch(() => jsonResponse(200, VALID_TOKEN));
		const result = await new TwitchGqlResolver(
			noopLogger,
			impl,
			ACCESS,
		).resolve(channel);

		expect(result.accessFallback).toBeUndefined();
		expect(seen.filter((r) => r.kind === "token")).toEqual([
			{
				kind: "token",
				authorization: "OAuth secret-login",
				proxy: ACCESS.proxyUrl,
			},
		]);
		const others = seen.filter((r) => r.kind !== "token");
		expect(others).toHaveLength(2);
		for (const r of others) {
			expect(r.authorization).toBeNull();
			expect(r.proxy).toBeUndefined();
		}
	});

	test("stays anonymous and direct when nothing is configured", async () => {
		const { impl, seen } = recordingFetch(() => textResponse(500, "unused"));
		await new TwitchGqlResolver(noopLogger, impl).resolve(channel);
		expect(seen.filter((r) => r.kind === "token")).toEqual([
			{ kind: "token", authorization: null, proxy: undefined },
		]);
	});

	test.each([
		[
			"rejected login",
			() => jsonResponse(401, { error: "Unauthorized" }),
			{ culprit: "login", message: "Twitch rejected the login (HTTP 401)" },
		],
		[
			// The message names the proxy host; only the code may be passed on.
			"unreachable proxy",
			() => {
				throw Object.assign(new Error("ENOTFOUND proxy.example"), {
					code: "ENOTFOUND",
				});
			},
			{
				culprit: "proxy",
				message: "Request through the proxy failed (ENOTFOUND)",
			},
		],
		[
			"unattributable error",
			() => textResponse(500, "boom"),
			{ culprit: "unknown", message: "Twitch GQL returned HTTP 500" },
		],
	] as const)("falls back to anonymous and reports %s", async (_, onPrivileged, accessFallback) => {
		const warnings: string[] = [];
		const logger: Logger = {
			...noopLogger,
			warn(_obj: object | string, msg?: string) {
				warnings.push(msg ?? "");
			},
		};
		const { impl, seen } = recordingFetch(onPrivileged);
		const result = await new TwitchGqlResolver(logger, impl, ACCESS).resolve(
			channel,
		);

		expect(result.sourceUrl).toBe("https://example.ttvnw.net/source.m3u8");
		expect(result.accessFallback).toEqual(accessFallback);
		expect(warnings).toHaveLength(1);
		const tokenRequests = seen.filter((r) => r.kind === "token");
		expect(tokenRequests).toHaveLength(2);
		expect(tokenRequests[1]).toEqual({
			kind: "token",
			authorization: null,
			proxy: undefined,
		});
	});
});
