import { HttpService } from '@nestjs/axios';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { firstValueFrom } from 'rxjs';
import * as cheerio from 'cheerio';
import { CacheService } from '../cache/cache.service.js';
import {
    AnimeEpisodeRangeDto,
    AnimeIdListEntryDto,
    AnimeMappingDto,
    TvdbEpisodeDto,
} from './anime-mapping.types.js';

/** Wait before downloading the lists again after a failure. */
const RETRY_AFTER_FAILURE_MS = 10 * 60 * 1000;

const DOWNLOAD_TIMEOUT_MS = 60_000;

interface AnimeMappingIndex {
    byAnilistId: Map<number, AnimeMappingDto>;
    /** TVDB IDs of the TV shows, by TMDB ID. */
    tvdbIdsByTmdbTvId: Map<number, Set<number>>;
}

/**
 * Maps the anime of the anime databases (AniList, AniDB) to the TVDB/TMDB
 * TV shows that Sonarr knows, with their season and episode numbers:
 * the anime sites list each season (or part of one) as a separate anime,
 * with the episodes numbered from 1.
 *
 * It joins two public lists, downloaded again every
 * `CACHE_ANIME_MAPPING_TTL_SECONDS`:
 * - the IDs of each anime across the databases (`ANIME_ID_MAPPING_URL`);
 * - the TVDB season and episode offset of each AniDB anime
 *   (`ANIME_EPISODE_MAPPING_URL`).
 *
 * @see https://github.com/Fribb/anime-lists
 * @see https://github.com/Anime-Lists/anime-lists
 */
@Injectable()
export class AnimeMappingService {
    private readonly logger = new Logger(AnimeMappingService.name);

    private readonly idMappingUrl: string;
    private readonly episodeMappingUrl: string;
    private readonly ttlSeconds: number;

    private index?: AnimeMappingIndex;
    /** When the index (or a failed load) expires, in ms. */
    private expiresAt = 0;
    private loading?: Promise<AnimeMappingIndex | undefined>;

    constructor(
        private readonly http: HttpService,
        private readonly cache: CacheService,
        config: ConfigService,
    ) {
        this.idMappingUrl = config.getOrThrow<string>('ANIME_ID_MAPPING_URL');
        this.episodeMappingUrl = config.getOrThrow<string>(
            'ANIME_EPISODE_MAPPING_URL',
        );
        this.ttlSeconds = config.getOrThrow<number>(
            'CACHE_ANIME_MAPPING_TTL_SECONDS',
        );
    }

    /**
     * Check if the lists are loaded (or can be loaded now).
     */
    public async isAvailable(): Promise<boolean> {
        return (await this.getIndex()) !== undefined;
    }

    /**
     * Get the mapping of an AniList anime, if known. `undefined` too when
     * the lists can't be loaded: the callers fall back to the titles.
     */
    public async getByAnilistId(
        anilistId: number,
    ): Promise<AnimeMappingDto | undefined> {
        return (await this.getIndex())?.byAnilistId.get(anilistId);
    }

    /**
     * Get the TVDB IDs of a TMDB TV show (one, unless TMDB merged some).
     */
    public async getTvdbIdsByTmdbTvId(tmdbTvId: number): Promise<number[]> {
        return [
            ...((await this.getIndex())?.tvdbIdsByTmdbTvId.get(tmdbTvId) ?? []),
        ];
    }

    private async getIndex(): Promise<AnimeMappingIndex | undefined> {
        if (Date.now() < this.expiresAt) {
            return this.index;
        }

        this.loading ??= this.loadIndex().finally(() => {
            this.loading = undefined;
        });

        // An expired index is used while the new one loads, so that the
        // searches don't wait for the download. It never fails: errors are
        // logged by `loadIndex`.
        return this.index ?? this.loading;
    }

    private async loadIndex(): Promise<AnimeMappingIndex | undefined> {
        try {
            // Persisted, so that a restart doesn't download the lists again.
            const mappings = await this.cache.get(
                'anime-mapping:list:v2',
                this.ttlSeconds,
                () => this.downloadMappings(),
            );

            this.index = this.buildIndex(mappings);
            this.expiresAt = Date.now() + this.ttlSeconds * 1000;

            this.logger.log(`Loaded ${mappings.length} anime mappings`);
        } catch (error) {
            // Keep the previous index, if any, and retry later.
            this.expiresAt = Date.now() + RETRY_AFTER_FAILURE_MS;

            this.logger.warn(
                `Could not load the anime mapping lists: ${String(error)}`,
            );
        }

        return this.index;
    }

    private buildIndex(mappings: AnimeMappingDto[]): AnimeMappingIndex {
        const index: AnimeMappingIndex = {
            byAnilistId: new Map(),
            tvdbIdsByTmdbTvId: new Map(),
        };

        for (const mapping of mappings) {
            index.byAnilistId.set(mapping.anilistId, mapping);

            if (
                mapping.tmdbTvId !== undefined &&
                mapping.tvdbId !== undefined
            ) {
                const tvdbIds =
                    index.tvdbIdsByTmdbTvId.get(mapping.tmdbTvId) ?? new Set();
                tvdbIds.add(mapping.tvdbId);
                index.tvdbIdsByTmdbTvId.set(mapping.tmdbTvId, tvdbIds);
            }
        }

        return index;
    }

    /**
     * Download the two lists and join them by AniDB ID, keeping the anime
     * with an AniList ID.
     */
    private async downloadMappings(): Promise<AnimeMappingDto[]> {
        const [idList, episodeList] = await Promise.all([
            this.download<AnimeIdListEntryDto[]>(this.idMappingUrl, 'json'),
            this.download<string>(this.episodeMappingUrl, 'text'),
        ]);

        const episodeMappings = this.parseEpisodeMappings(episodeList);
        const mappings: AnimeMappingDto[] = [];

        for (const entry of idList) {
            if (!entry.anilist_id || !entry.anidb_id) {
                continue;
            }

            const episodeMapping = episodeMappings.get(entry.anidb_id);

            mappings.push({
                anilistId: entry.anilist_id,
                anidbId: entry.anidb_id,

                tvdbId: episodeMapping?.tvdbId ?? entry.tvdb_id,
                // The ID list knows the season of fewer anime, without offsets.
                tvdbSeason: episodeMapping
                    ? episodeMapping.tvdbSeason
                    : entry.season?.tvdb,
                tvdbEpisodeOffset: episodeMapping?.tvdbEpisodeOffset ?? 0,
                episodeRanges: episodeMapping?.episodeRanges ?? [],
                excludedEpisodes: episodeMapping?.excludedEpisodes ?? [],

                tmdbTvId: entry.themoviedb_id?.tv,
            });
        }

        return mappings;
    }

    private async download<T>(
        url: string,
        responseType: 'json' | 'text',
    ): Promise<T> {
        this.logger.debug(`Downloading the anime mapping list ${url}`);

        const { data } = await firstValueFrom(
            this.http.get<T>(url, {
                responseType,
                timeout: DOWNLOAD_TIMEOUT_MS,
            }),
        );

        return data;
    }

    /**
     * Parse the AniDB -> TVDB list (`anime-list-master.xml`), by AniDB ID.
     */
    private parseEpisodeMappings(
        xml: string,
    ): Map<
        number,
        Pick<
            AnimeMappingDto,
            | 'tvdbId'
            | 'tvdbSeason'
            | 'tvdbEpisodeOffset'
            | 'episodeRanges'
            | 'excludedEpisodes'
        >
    > {
        const $ = cheerio.load(xml, { xml: true });
        const mappings = new Map<
            number,
            Pick<
                AnimeMappingDto,
                | 'tvdbId'
                | 'tvdbSeason'
                | 'tvdbEpisodeOffset'
                | 'episodeRanges'
                | 'excludedEpisodes'
            >
        >();

        $('anime').each((_, element) => {
            const anime = $(element);
            const anidbId = this.parseInteger(anime.attr('anidbid'));

            if (anidbId === undefined) {
                return;
            }

            // The single episodes go first: they override the ranges.
            const singleEpisodes: AnimeEpisodeRangeDto[] = [];
            const episodeRanges: AnimeEpisodeRangeDto[] = [];
            const excludedEpisodes: number[] = [];

            // Only the regular episodes (AniDB season 1), not the specials.
            anime.find('mapping[anidbseason="1"]').each((_, mappingElement) => {
                const mapping = $(mappingElement);
                const tvdbSeason = this.parseInteger(
                    mapping.attr('tvdbseason'),
                );

                if (tvdbSeason === undefined) {
                    return;
                }

                const start = this.parseInteger(mapping.attr('start'));
                const end = this.parseInteger(mapping.attr('end'));

                if (start !== undefined && end !== undefined) {
                    episodeRanges.push({
                        tvdbSeason,
                        start,
                        end,
                        offset: this.parseInteger(mapping.attr('offset')) ?? 0,
                    });
                }

                // Single episodes, as `;anidb-tvdb;` (`-0`: not on TVDB).
                for (const [, anidb, tvdb] of mapping
                    .text()
                    .matchAll(/;(\d+)-(\d+)/g)) {
                    if (Number(tvdb) > 0) {
                        singleEpisodes.push({
                            tvdbSeason,
                            start: Number(anidb),
                            end: Number(anidb),
                            offset: Number(tvdb) - Number(anidb),
                        });
                    } else {
                        excludedEpisodes.push(Number(anidb));
                    }
                }
            });

            mappings.set(anidbId, {
                tvdbId: this.parseInteger(anime.attr('tvdbid')),
                // `a`: absolute numbering, without seasons.
                tvdbSeason: this.parseInteger(anime.attr('defaulttvdbseason')),
                tvdbEpisodeOffset:
                    this.parseInteger(anime.attr('episodeoffset')) ?? 0,
                episodeRanges: [...singleEpisodes, ...episodeRanges],
                excludedEpisodes,
            });
        });

        return mappings;
    }

    private parseInteger(value: string | undefined): number | undefined {
        if (value === undefined || !/^-?\d+$/.test(value.trim())) {
            return undefined;
        }

        return Number(value);
    }
}

/**
 * Get the TVDB season and episode of an episode of an anime (its number
 * on the anime databases, from 1), if mapped.
 */
export function toTvdbEpisode(
    mapping: AnimeMappingDto,
    episode: number,
): TvdbEpisodeDto | undefined {
    if (mapping.excludedEpisodes.includes(episode)) {
        return undefined;
    }

    const range = mapping.episodeRanges.find(
        (range) => range.start <= episode && episode <= range.end,
    );

    if (range) {
        return { season: range.tvdbSeason, episode: episode + range.offset };
    }

    if (mapping.tvdbSeason === undefined) {
        return undefined;
    }

    const tvdbEpisode = episode + mapping.tvdbEpisodeOffset;

    return tvdbEpisode > 0
        ? { season: mapping.tvdbSeason, episode: tvdbEpisode }
        : undefined;
}

/**
 * Get the number of the episode of an anime (from 1) that is the given
 * TVDB episode, if the anime has it.
 */
export function fromTvdbEpisode(
    mapping: AnimeMappingDto,
    tvdbEpisode: TvdbEpisodeDto,
): number | undefined {
    const candidates = [
        ...mapping.episodeRanges
            .filter((range) => range.tvdbSeason === tvdbEpisode.season)
            .map((range) => tvdbEpisode.episode - range.offset),
        tvdbEpisode.episode - mapping.tvdbEpisodeOffset,
    ];

    // The explicit ranges win over the default season: check both ways.
    return candidates.find((episode) => {
        if (episode < 1) {
            return false;
        }

        const mapped = toTvdbEpisode(mapping, episode);

        return (
            mapped?.season === tvdbEpisode.season &&
            mapped.episode === tvdbEpisode.episode
        );
    });
}

/**
 * Check if an anime has episodes in the given TVDB season.
 */
export function hasTvdbSeason(
    mapping: AnimeMappingDto,
    tvdbSeason: number,
): boolean {
    return (
        mapping.tvdbSeason === tvdbSeason ||
        mapping.episodeRanges.some((range) => range.tvdbSeason === tvdbSeason)
    );
}
