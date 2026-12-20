import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { setTimeout as sleep } from 'node:timers/promises';
import type { HlsStreamDto } from '../../extractors/extractors.types.js';
import { HlsHostLimiter } from './hls-host-limiter.js';
import type { HlsResource } from './hls.types.js';

/**
 * Statuses that, on a CDN with signed URLs, usually mean the token has expired.
 */
const EXPIRED_STATUSES = new Set([401, 403, 404, 410]);

export class HlsHttpError extends Error {
    constructor(
        readonly url: string,
        readonly status: number,
    ) {
        super(`HTTP ${status} for ${new URL(url).pathname}`);
        this.name = HlsHttpError.name;
    }

    /**
     * Whether the request failed because the source URL is no longer valid
     * and has to be resolved again, so retrying the same URL is pointless.
     */
    get isExpired(): boolean {
        return EXPIRED_STATUSES.has(this.status);
    }
}

/**
 * HTTP client for HLS playlists, keys and segments, with a timeout
 * on every request and retries with exponential backoff.
 */
@Injectable()
export class HlsHttpClient {
    private readonly logger = new Logger(HlsHttpClient.name);

    private readonly timeoutMs: number;
    private readonly retries: number;

    constructor(
        config: ConfigService,
        private readonly limiter: HlsHostLimiter,
    ) {
        this.timeoutMs =
            config.getOrThrow<number>('DOWNLOAD_SEGMENT_TIMEOUT_SECONDS') *
            1000;

        this.retries = config.getOrThrow<number>('DOWNLOAD_SEGMENT_RETRIES');
    }

    /**
     * Send a single GET request and read its response with `read`, holding
     * a request slot of the host (see `HlsHostLimiter`) until it is done.
     * The timeout also covers reading the body, not waiting for the slot.
     *
     * @throws {HlsHttpError} If the response status is not 2xx.
     */
    public async request<T>(
        resource: HlsResource,
        stream: HlsStreamDto,
        signal: AbortSignal,
        read: (response: Response) => Promise<T>,
    ): Promise<T> {
        const headers: Record<string, string> = {};

        if (stream.userAgent) {
            headers['User-Agent'] = stream.userAgent;
        }

        if (stream.referer) {
            headers.Referer = stream.referer;
        }

        if (resource.byteRange) {
            const { offset, length } = resource.byteRange;
            headers.Range = `bytes=${offset}-${offset + length - 1}`;
        }

        const slot = await this.limiter.acquire(resource.url, signal);
        let response: Response | undefined;

        try {
            const requestSignal = AbortSignal.any([
                signal,
                AbortSignal.timeout(this.timeoutMs),
            ]);

            response = await fetch(resource.url, {
                headers,
                signal: requestSignal,
            });

            if (!response.ok) {
                await response.body?.cancel();
                throw new HlsHttpError(resource.url, response.status);
            }

            return await read(response);
        } finally {
            slot.release(
                response?.status,
                response?.headers.get('retry-after'),
            );
        }
    }

    /**
     * Run `operation`, retrying it on network errors, timeouts and HTTP errors.
     * Aborts and expired URLs (see `HlsHttpError.isExpired`) are not retried.
     */
    public async withRetries<T>(
        operation: () => Promise<T>,
        signal: AbortSignal,
    ): Promise<T> {
        for (let attempt = 0; ; attempt++) {
            try {
                return await operation();
            } catch (error) {
                if (
                    signal.aborted ||
                    attempt >= this.retries ||
                    (error instanceof HlsHttpError && error.isExpired)
                ) {
                    throw error;
                }

                const delayMs = Math.min(1000 * 2 ** attempt, 30_000);

                this.logger.debug(
                    `Request failed (${String(error)}), retrying in ${delayMs}ms (${attempt + 1}/${this.retries})`,
                );

                await sleep(delayMs, undefined, { signal });
            }
        }
    }

    /**
     * Download a text resource (a playlist), with retries.
     */
    public async getText(
        url: string,
        stream: HlsStreamDto,
        signal: AbortSignal,
    ): Promise<string> {
        return this.withRetries(
            () =>
                this.request({ url }, stream, signal, (response) =>
                    response.text(),
                ),
            signal,
        );
    }
}
