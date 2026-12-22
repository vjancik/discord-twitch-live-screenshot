import { AuthFailureError, ChannelOfflineError } from "../domain/errors";
import type {
	AccessFallback,
	AuditLogger,
	FrameGrabber,
	Logger,
	StreamMetadata,
	StreamResolver,
} from "../domain/ports";
import type { TwitchChannel } from "../domain/twitch-channel";

/** Narrow capture surface consumed by delivery adapters (e.g. the Discord bot). */
export interface ScreenshotCapturer {
	capture(channel: TwitchChannel): Promise<CaptureResult>;
}

/** Outcome of a screenshot capture attempt. */
export type CaptureResult =
	| {
			status: "ok";
			image: Buffer;
			channel: string;
			/** Best-effort broadcast metadata (title/game/viewers); may be undefined. */
			metadata?: StreamMetadata;
	  }
	| {
			/** A commercial break is in progress; no screenshot was grabbed. */
			status: "ad";
			channel: string;
			metadata?: StreamMetadata;
	  }
	| { status: "offline"; channel: string }
	| { status: "auth_failure"; channel: string }
	| { status: "error"; channel: string };

/**
 * Orchestrates the capture pipeline: resolve a live channel to its source HLS
 * variant, then grab a single frame.
 *
 * Auth-contract health is tracked in-memory across calls. Because the resolver
 * uses Twitch's anonymous inline-GQL flow (no rotating secret), failures are
 * rare and indicate Twitch changed the contract rather than a transient hiccup;
 * when one occurs it is audited, and the first success afterwards is audited as
 * a recovery. There is intentionally no periodic probe — see README.
 *
 * The optional login/proxy that unlocks 1440p+ is tracked the same way, but
 * separately: its failure only degrades quality, not the capture itself.
 */
export class ScreenshotService implements ScreenshotCapturer {
	private authHealthy = true;
	/** Culprit of the last reported login/proxy degradation; undefined if healthy. */
	private degradedBy?: AccessFallback["culprit"];

	constructor(
		private readonly resolver: StreamResolver,
		private readonly grabber: FrameGrabber,
		private readonly audit: AuditLogger,
		private readonly logger: Logger,
	) {}

	/**
	 * Capture a source-quality frame for the given channel.
	 *
	 * If a commercial break is in progress (a mid-roll — prerolls are avoided via
	 * `playerType: "embed"`), returns `{ status: "ad" }` instead of grabbing a
	 * frame, since the frame would be the ad creative. We report it once and do
	 * not wait or retry.
	 *
	 * Never throws: every failure mode is mapped to a {@link CaptureResult} so
	 * callers (slash command, auto-embed) can decide presentation. Detailed
	 * diagnostics are logged; auth failures are additionally audited.
	 */
	async capture(channel: TwitchChannel): Promise<CaptureResult> {
		const log = this.logger.child({ channel: channel.login });
		try {
			const { sourceUrl, metadata, accessFallback } =
				await this.resolver.resolve(channel);
			await this.trackAccess(channel, accessFallback);

			if (await this.resolver.checkAdBreak(sourceUrl)) {
				log.info("Commercial break in progress; reporting without a frame");
				// Resolving the stream proves the auth contract works.
				await this.markHealthy(channel);
				return { status: "ad", channel: channel.login, metadata };
			}

			const image = await this.grabber.grabFrame(sourceUrl);
			log.info({ bytes: image.byteLength }, "Captured screenshot");
			await this.markHealthy(channel);
			return { status: "ok", image, channel: channel.login, metadata };
		} catch (err) {
			return await this.handleFailure(channel, log, err);
		}
	}

	/** Map a thrown error to a result, logging and auditing as appropriate. */
	private async handleFailure(
		channel: TwitchChannel,
		log: Logger,
		err: unknown,
	): Promise<CaptureResult> {
		if (err instanceof ChannelOfflineError) {
			log.debug("Channel offline");
			// A successful offline determination still proves the auth contract works.
			await this.markHealthy(channel);
			return { status: "offline", channel: channel.login };
		}

		if (err instanceof AuthFailureError) {
			log.error({ err, detail: err.detail }, "Twitch auth contract failure");
			this.authHealthy = false;
			await this.audit.reportAuthFailure({
				channel: channel.login,
				message: err.message,
				stage: err.detail.stage,
				status: err.detail.status,
				body: err.detail.body,
			});
			return { status: "auth_failure", channel: channel.login };
		}

		log.error({ err }, "Screenshot retrieval failed");
		return { status: "error", channel: channel.login };
	}

	/**
	 * Audit login/proxy health on transitions only (broken, different culprit,
	 * restored), so a lasting outage posts once instead of on every capture.
	 */
	private async trackAccess(
		channel: TwitchChannel,
		fallback: AccessFallback | undefined,
	): Promise<void> {
		if (fallback?.culprit === this.degradedBy) return;
		// Update before awaiting so concurrent captures don't report twice.
		this.degradedBy = fallback?.culprit;
		if (fallback === undefined) {
			await this.audit.reportAccessRestored({ channel: channel.login });
		} else {
			await this.audit.reportAccessDegraded({
				channel: channel.login,
				...fallback,
			});
		}
	}

	/** Record a healthy contract, emitting a one-shot recovery audit on transition. */
	private async markHealthy(channel: TwitchChannel): Promise<void> {
		if (!this.authHealthy) {
			this.authHealthy = true;
			this.logger.info(
				{ channel: channel.login },
				"Twitch auth contract recovered",
			);
			await this.audit.reportRecovery({ channel: channel.login });
		}
	}
}
