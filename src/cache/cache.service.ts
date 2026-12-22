import {
    Injectable,
    Logger,
    OnModuleDestroy,
    OnModuleInit,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';

/**
 * Bump it when the shape of the cached values changes, so that the entries
 * written by an older version are ignored (and pruned when they expire).
 */
const KEY_VERSION = 'v1';

const PRUNE_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Persistent cache of the responses of the requests to external sites,
 * stored in SQLite so that it survives restarts. It reduces the requests
 * to the providers, to look less like a crawler.
 *
 * Concurrent loads of the same key share a single request, and failed loads
 * aren't cached. A database error never fails a request: the value is just
 * loaded from the site.
 */
@Injectable()
export class CacheService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(CacheService.name);

    /** Loads in progress, by key, and whether the value is the cached one. */
    private readonly loading = new Map<
        string,
        Promise<{ value: unknown; cached: boolean }>
    >();

    private pruneTimer?: NodeJS.Timeout;

    constructor(private readonly prisma: PrismaService) {}

    async onModuleInit() {
        await this.prune();

        this.pruneTimer = setInterval(
            () => void this.prune(),
            PRUNE_INTERVAL_MS,
        );
        this.pruneTimer.unref();
    }

    onModuleDestroy() {
        clearInterval(this.pruneTimer);
    }

    /**
     * Get the cached value of the key, or load it and cache it for `ttlSeconds`.
     * With a TTL of 0 the value is always loaded, and not cached.
     *
     * @param key Unique key of the request, e.g. `streaming-community:search:it:breaking bad`.
     * @param load Loads the value from the site. It must be JSON-serializable.
     * @param isCacheable Whether a loaded value is cached, e.g. not an empty
     * response that may be filled soon. A cached value that isn't (e.g.
     * missing what the caller now needs) is loaded again.
     */
    public async get<T>(
        key: string,
        ttlSeconds: number,
        load: () => Promise<T>,
        isCacheable: (value: T) => boolean = () => true,
    ): Promise<T> {
        if (ttlSeconds <= 0) {
            return load();
        }

        const versionedKey = `${KEY_VERSION}:${key}`;
        const loading = this.loading.get(versionedKey);

        if (loading) {
            const shared = await loading;

            // A cached value checked by another caller may miss what this
            // one needs: then it's loaded again.
            return !shared.cached || isCacheable(shared.value as T)
                ? (shared.value as T)
                : this.get(key, ttlSeconds, load, isCacheable);
        }

        const promise = this.read<T>(versionedKey).then(async (cached) => {
            if (cached !== undefined && isCacheable(cached)) {
                return { value: cached, cached: true };
            }

            this.logger.debug(`Cache miss for '${key}'`);

            const value = await load();

            if (isCacheable(value)) {
                await this.write(versionedKey, value, ttlSeconds);
            }

            return { value, cached: false };
        });

        this.loading.set(versionedKey, promise);

        try {
            return (await promise).value;
        } finally {
            this.loading.delete(versionedKey);
        }
    }

    private async read<T>(key: string): Promise<T | undefined> {
        try {
            const entry = await this.prisma.cacheEntry.findUnique({
                where: { key },
            });

            if (!entry || entry.expiresAt.getTime() <= Date.now()) {
                return undefined;
            }

            return JSON.parse(entry.value) as T;
        } catch (error) {
            this.logger.warn(
                `Could not read the cache entry '${key}': ${String(error)}`,
            );
            return undefined;
        }
    }

    private async write(
        key: string,
        value: unknown,
        ttlSeconds: number,
    ): Promise<void> {
        try {
            const data = {
                value: JSON.stringify(value),
                expiresAt: new Date(Date.now() + ttlSeconds * 1000),
            };

            await this.prisma.cacheEntry.upsert({
                where: { key },
                create: { key, ...data },
                update: data,
            });
        } catch (error) {
            this.logger.warn(
                `Could not write the cache entry '${key}': ${String(error)}`,
            );
        }
    }

    /** Delete the expired entries, to keep the database small. */
    private async prune(): Promise<void> {
        try {
            const { count } = await this.prisma.cacheEntry.deleteMany({
                where: { expiresAt: { lte: new Date() } },
            });

            if (count > 0) {
                this.logger.debug(`Pruned ${count} expired cache entries`);
            }
        } catch (error) {
            this.logger.warn(`Could not prune the cache: ${String(error)}`);
        }
    }
}
