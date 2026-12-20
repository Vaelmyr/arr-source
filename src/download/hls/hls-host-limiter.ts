import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

/**
 * Statuses with which a host says it is receiving too many requests.
 */
const THROTTLED_STATUSES = new Set([429, 503]);

/**
 * A request slot on a host, to release once the response has been read.
 */
export interface HlsHostSlot {
    /**
     * @param status The response status, `undefined` if no response arrived.
     * @param retryAfter The `Retry-After` header of the response.
     */
    release(status?: number, retryAfter?: string | null): void;
}

interface HostState {
    /** Current maximum number of concurrent requests. */
    limit: number;
    active: number;
    waiting: Array<{ grant: (decreases: number) => void }>;
    /** No request starts before this time. */
    pausedUntil: number;
    pauseTimer?: NodeJS.Timeout;
    /** Last time the limit changed, or the end of the pause after a decrease. */
    lastChangeAt: number;
    /** Times the limit has been lowered, to know under which limit a request started. */
    decreases: number;
}

/**
 * Limits the concurrent HLS requests (playlists, keys, segments) to each
 * host, shared by all the downloads, adapting the limit to the host:
 * - at most `DOWNLOAD_HOST_MAX_CONCURRENCY` requests at a time;
 * - on a 429/503 the limit is halved (down to 1) and the host is paused for
 *   `DOWNLOAD_HOST_THROTTLE_PAUSE_SECONDS` (or its `Retry-After`);
 * - every `DOWNLOAD_HOST_RECOVERY_SECONDS` without 429/503 the limit grows
 *   by one, back to the maximum.
 */
@Injectable()
export class HlsHostLimiter {
    private readonly logger = new Logger(HlsHostLimiter.name);

    private readonly maxConcurrency: number;
    private readonly pauseMs: number;
    private readonly recoveryMs: number;

    private readonly hosts = new Map<string, HostState>();

    constructor(config: ConfigService) {
        this.maxConcurrency = config.getOrThrow<number>(
            'DOWNLOAD_HOST_MAX_CONCURRENCY',
        );
        this.pauseMs =
            config.getOrThrow<number>('DOWNLOAD_HOST_THROTTLE_PAUSE_SECONDS') *
            1000;
        this.recoveryMs =
            config.getOrThrow<number>('DOWNLOAD_HOST_RECOVERY_SECONDS') * 1000;
    }

    /**
     * Wait for a free request slot on the host of `url`.
     */
    public async acquire(
        url: string,
        signal: AbortSignal,
    ): Promise<HlsHostSlot> {
        signal.throwIfAborted();

        const host = new URL(url).host;
        const state = this.getState(host);

        let decreases: number;

        if (!this.canStart(state) || state.waiting.length > 0) {
            decreases = await new Promise<number>((resolve, reject) => {
                const waiter = {
                    grant: (current: number) => {
                        signal.removeEventListener('abort', onAbort);
                        resolve(current);
                    },
                };

                const onAbort = () => {
                    const index = state.waiting.indexOf(waiter);
                    if (index !== -1) {
                        state.waiting.splice(index, 1);
                    }
                    reject(signal.reason);
                };

                signal.addEventListener('abort', onAbort, { once: true });
                state.waiting.push(waiter);
                this.pump(host, state);
            });
        } else {
            state.active++;
            decreases = state.decreases;
        }

        let released = false;

        return {
            release: (status, retryAfter) => {
                if (released) {
                    return;
                }

                released = true;
                state.active--;
                this.onResult(host, state, decreases, status, retryAfter);
                this.pump(host, state);
            },
        };
    }

    private onResult(
        host: string,
        state: HostState,
        decreases: number,
        status: number | undefined,
        retryAfter: string | null | undefined,
    ): void {
        const now = Date.now();

        if (status !== undefined && THROTTLED_STATUSES.has(status)) {
            // Requests started before the last decrease were sent with the
            // old limit: they don't say anything about the current one.
            if (decreases !== state.decreases) {
                return;
            }

            state.limit = Math.max(1, Math.floor(state.limit / 2));
            state.decreases++;

            const pauseMs = Math.max(
                this.pauseMs,
                this.parseRetryAfter(retryAfter) ?? 0,
            );
            state.pausedUntil = Math.max(state.pausedUntil, now + pauseMs);
            state.lastChangeAt = state.pausedUntil;

            this.logger.warn(
                `${host} answered ${status}: at most ${state.limit} concurrent request(s), pausing for ${Math.round(pauseMs / 1000)}s`,
            );
            return;
        }

        if (
            status !== undefined &&
            status < 400 &&
            state.limit < this.maxConcurrency &&
            now - state.lastChangeAt >= this.recoveryMs
        ) {
            state.limit++;
            state.lastChangeAt = now;

            this.logger.log(
                `${host}: at most ${state.limit}/${this.maxConcurrency} concurrent request(s)`,
            );
        }
    }

    /**
     * Start the waiting requests that fit in the limit, in order.
     */
    private pump(host: string, state: HostState): void {
        const now = Date.now();

        if (state.pausedUntil > now) {
            state.pauseTimer ??= setTimeout(() => {
                state.pauseTimer = undefined;
                this.pump(host, state);
            }, state.pausedUntil - now);
            return;
        }

        while (state.waiting.length > 0 && state.active < state.limit) {
            state.active++;
            state.waiting.shift()!.grant(state.decreases);
        }
    }

    private canStart(state: HostState): boolean {
        return state.active < state.limit && state.pausedUntil <= Date.now();
    }

    /** `Retry-After` in seconds or as an HTTP date, in milliseconds from now. */
    private parseRetryAfter(
        value: string | null | undefined,
    ): number | undefined {
        if (!value || value.trim() === '') {
            return undefined;
        }

        const seconds = Number(value);

        if (Number.isFinite(seconds)) {
            return seconds * 1000;
        }

        const date = Date.parse(value);
        return Number.isNaN(date) ? undefined : date - Date.now();
    }

    private getState(host: string): HostState {
        let state = this.hosts.get(host);

        if (!state) {
            state = {
                limit: this.maxConcurrency,
                active: 0,
                waiting: [],
                pausedUntil: 0,
                lastChangeAt: 0,
                decreases: 0,
            };
            this.hosts.set(host, state);
        }

        return state;
    }
}
