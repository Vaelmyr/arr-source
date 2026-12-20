import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type {
    AxiosError,
    AxiosInstance,
    AxiosResponse,
    InternalAxiosRequestConfig,
} from 'axios';

/**
 * Responses that mean the site is blocking or rate limiting us
 * (Cloudflare challenges are 403 or 503).
 */
const BLOCKED_STATUSES = new Set([403, 429, 503]);

/**
 * Thrown instead of sending a request to a site that is cooling down
 * after it blocked us.
 */
export class SiteCooldownError extends Error {
    constructor(
        public readonly host: string,
        public readonly until: Date,
    ) {
        super(
            `Not sending requests to ${host} until ${until.toISOString()}: it blocked a previous request`,
        );
        this.name = 'SiteCooldownError';
    }
}

interface SiteState {
    active: number;
    waiting: Array<() => void>;
    /** Time from which the next request may start. */
    nextStartAt: number;
    cooldownUntil: number;
}

type ThrottledRequestConfig = InternalAxiosRequestConfig & {
    releaseThrottle?: () => void;
};

/**
 * Paces the requests to each site (by host), shared by all the searches
 * and downloads, so that they don't come in bursts like a crawler's:
 * - at most `SITE_MAX_CONCURRENT_REQUESTS` requests at a time;
 * - `SITE_REQUEST_INTERVAL_MS` plus a random `SITE_REQUEST_JITTER_MS`
 *   between the start of two requests;
 * - after a 403/429/503 response, no requests to the site for
 *   `SITE_COOLDOWN_SECONDS` (or its `Retry-After`): they fail at once.
 */
@Injectable()
export class SiteThrottleService {
    private readonly logger = new Logger(SiteThrottleService.name);

    private readonly maxConcurrent: number;
    private readonly intervalMs: number;
    private readonly jitterMs: number;
    private readonly cooldownMs: number;

    private readonly sites = new Map<string, SiteState>();

    constructor(config: ConfigService) {
        this.maxConcurrent = config.getOrThrow<number>(
            'SITE_MAX_CONCURRENT_REQUESTS',
        );
        this.intervalMs = config.getOrThrow<number>('SITE_REQUEST_INTERVAL_MS');
        this.jitterMs = config.getOrThrow<number>('SITE_REQUEST_JITTER_MS');
        this.cooldownMs =
            config.getOrThrow<number>('SITE_COOLDOWN_SECONDS') * 1000;
    }

    /**
     * Throttle all the requests sent with the given axios instance.
     */
    public attach(axios: AxiosInstance): void {
        axios.interceptors.request.use(async (config) => {
            const host = this.getHost(config);
            await this.acquire(host, config.signal as AbortSignal | undefined);

            let released = false;
            (config as ThrottledRequestConfig).releaseThrottle = () => {
                if (!released) {
                    released = true;
                    this.release(host);
                }
            };

            return config;
        });

        axios.interceptors.response.use(
            (response: AxiosResponse) => {
                (response.config as ThrottledRequestConfig).releaseThrottle?.();
                return response;
            },
            (error: AxiosError) => {
                const config = error.config as
                    ThrottledRequestConfig | undefined;
                config?.releaseThrottle?.();

                if (config && error.response) {
                    this.checkBlocked(this.getHost(config), error.response);
                }

                return Promise.reject(error);
            },
        );
    }

    private async acquire(host: string, signal?: AbortSignal): Promise<void> {
        const site = this.getSite(host);

        this.assertNotCoolingDown(host, site);

        while (site.active >= this.maxConcurrent) {
            await new Promise<void>((resolve) => site.waiting.push(resolve));
        }

        site.active++;

        try {
            // Reserve the start time, so that concurrent requests are spaced too.
            const now = Date.now();
            const startAt = Math.max(now, site.nextStartAt);
            site.nextStartAt =
                startAt +
                this.intervalMs +
                Math.floor(Math.random() * (this.jitterMs + 1));

            if (startAt > now) {
                await new Promise((resolve) =>
                    setTimeout(resolve, startAt - now),
                );
            }

            signal?.throwIfAborted();
            this.assertNotCoolingDown(host, site);
        } catch (error) {
            this.release(host);
            throw error;
        }
    }

    private release(host: string): void {
        const site = this.getSite(host);

        site.active--;
        site.waiting.shift()?.();
    }

    private checkBlocked(host: string, response: AxiosResponse): void {
        if (!BLOCKED_STATUSES.has(response.status)) {
            return;
        }

        const site = this.getSite(host);
        const retryAfterMs = this.parseRetryAfter(
            response.headers['retry-after'],
        );
        const until = Date.now() + Math.max(this.cooldownMs, retryAfterMs ?? 0);

        if (until > site.cooldownUntil) {
            site.cooldownUntil = until;
            this.logger.warn(
                `${host} answered ${response.status}: pausing its requests until ${new Date(until).toISOString()}`,
            );
        }
    }

    private assertNotCoolingDown(host: string, site: SiteState): void {
        if (site.cooldownUntil > Date.now()) {
            throw new SiteCooldownError(host, new Date(site.cooldownUntil));
        }
    }

    /** `Retry-After` in seconds or as an HTTP date, in milliseconds from now. */
    private parseRetryAfter(value: unknown): number | undefined {
        if (typeof value !== 'string' || value.trim() === '') {
            return undefined;
        }

        const seconds = Number(value);

        if (Number.isFinite(seconds)) {
            return seconds * 1000;
        }

        const date = Date.parse(value);
        return Number.isNaN(date) ? undefined : date - Date.now();
    }

    private getHost(config: InternalAxiosRequestConfig): string {
        return new URL(config.url ?? '', config.baseURL).host;
    }

    private getSite(host: string): SiteState {
        let site = this.sites.get(host);

        if (!site) {
            site = { active: 0, waiting: [], nextStartAt: 0, cooldownUntil: 0 };
            this.sites.set(host, site);
        }

        return site;
    }
}
