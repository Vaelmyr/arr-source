import { HttpService } from '@nestjs/axios';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { firstValueFrom } from 'rxjs';
import * as cheerio from 'cheerio';
import { CacheService } from '../cache/cache.service.js';
import { TmdbClient } from './tmdb.client.js';
import {
    AnimeEpisodeRangeDto,
    AnimeIdListEntryDto,
    AnimeMappingDto,
    AnimeMappingEntryDto,
    AnimeNumberingDto,
    ReleaseEpisodeDto,
    ShowEpisodeDto,
} from './anime-mapping.types.js';
import type { EpisodeNumbering } from '../search/search.types.js';

/** Wait before downloading the lists again after a failure. */
const RETRY_AFTER_FAILURE_MS = 10 * 60 * 1000;

const DOWNLOAD_TIMEOUT_MS = 60_000;

/** A `<mapping>` of an anime in the episode list. */
interface MappingElement {
    attr: (name: string) => string | undefined;
    text: string;
}

/** The attributes of a database in the episode list. */
interface NumberingAttributes {
    database: EpisodeNumbering;
    /** Of `<anime>`: the default season, or `a` (absolute). */
    defaultSeason: string;
    /** Of `<anime>`. */
    episodeOffset: string;
    /** Of `<mapping>`. */
    season: string;
}

const TMDB_ATTRIBUTES: NumberingAttributes = {
    database: 'tmdb',
    defaultSeason: 'tmdbseason',
    episodeOffset: 'tmdboffset',
    season: 'tmdbseason',
};

const TVDB_ATTRIBUTES: NumberingAttributes = {
    database: 'tvdb',
    defaultSeason: 'defaulttvdbseason',
    episodeOffset: 'episodeoffset',
    season: 'tvdbseason',
};

/** An anime of the episode list. */
type EpisodeMapping = Pick<
    AnimeMappingEntryDto,
    'tvdbId' | 'tmdbTvId' | 'title' | 'numberings'
>;

interface AnimeMappingIndex {
    byAnilistId: Map<number, AnimeMappingEntryDto>;
    /** TVDB IDs of the TV shows, by TMDB ID. */
    tvdbIdsByTmdbTvId: Map<number, Set<number>>;
    /** AniDB titles of the anime of the TV shows, by TVDB ID. */
    titlesByTvdbId: Map<number, string[]>;
}

/**
 * Maps the anime of the anime databases (AniList, AniDB) to the TVDB/TMDB
 * TV shows, with their season and episode numbers (as HolyArrs numbers them):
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
        private readonly tmdb: TmdbClient,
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
     * Get the mapping of an AniList anime, if known, numbered as requested
     * (or as on the other database, when the lists know only that one).
     * `undefined` too when the lists can't be loaded: the callers fall back
     * to the titles.
     */
    public async getByAnilistId(
        anilistId: number,
        numbering: EpisodeNumbering,
    ): Promise<AnimeMappingDto | undefined> {
        const entry = (await this.getIndex())?.byAnilistId.get(anilistId);

        if (!entry) {
            return undefined;
        }

        const { numberings, anidbId, tvdbId, tmdbTvId } = entry;
        const other = numberings[numbering === 'tmdb' ? 'tvdb' : 'tmdb'];
        const mapping: AnimeMappingDto = {
            anilistId,
            anidbId,
            tvdbId,
            tmdbTvId,
            ...(numberings[numbering] ??
                // The seasons of the other database, which usually match:
                // not its absolute numbering (`a`, on either database),
                // whose seasons don't.
                (other && !other.absoluteEpisodes ? other : undefined) ?? {
                    numberedBy: numbering,
                    episodeOffset: 0,
                    absoluteNumbering: false,
                    episodeRanges: [],
                    excludedEpisodes: [],
                }),
        };

        return mapping.absoluteNumbering && numbering === 'tmdb'
            ? this.withTmdbSeasons(mapping, numberings.tvdb)
            : mapping;
    }

    /**
     * Take the seasons of an anime in absolute numbering from TMDB, when
     * enabled: the list lags behind the airing, without the latest season.
     * The episodes are counted across the seasons (One Piece season 16 is
     * 643-692), and the last season takes all the episodes after its start:
     * the announced seasons, still without episodes, are left out.
     * The ranges are of AniDB numbers, as in the list: the absolute ones
     * minus the episode offset of the anime.
     * The single episodes of the list still override the TMDB seasons, and
     * its excluded episodes (not on TMDB) are skipped in the counts.
     * Without TMDB (disabled, or failing) the seasons of the list are used.
     */
    private async withTmdbSeasons(
        mapping: AnimeMappingDto,
        tvdb: AnimeNumberingDto | undefined,
    ): Promise<AnimeMappingDto> {
        if (!this.tmdb.isEnabled || mapping.tmdbTvId === undefined) {
            return this.withListSeasons(mapping, tvdb);
        }

        try {
            const seasons = (
                await this.tmdb.getSeasonEpisodeCounts(mapping.tmdbTvId)
            ).filter(({ episodes }) => episodes > 0);
            const excluded = mapping.excludedEpisodes.toSorted((a, b) => a - b);

            // The AniDB number of the episode at a TMDB position (from 1).
            const toAnidbEpisode = (position: number) => {
                let episode = position - mapping.episodeOffset;

                for (const excludedEpisode of excluded) {
                    if (excludedEpisode <= episode) {
                        episode++;
                    }
                }

                return episode;
            };

            const episodeRanges: AnimeEpisodeRangeDto[] = [];
            let start = 1;

            for (const [index, { season, episodes }] of seasons.entries()) {
                const isLast = index === seasons.length - 1;

                episodeRanges.push({
                    season,
                    start: toAnidbEpisode(start),
                    end: isLast
                        ? Number.MAX_SAFE_INTEGER
                        : toAnidbEpisode(start + episodes) - 1,
                    offset: 0,
                });
                start += episodes;
            }

            return episodeRanges.length > 0
                ? {
                      ...mapping,
                      // The single episodes go first: they override.
                      episodeRanges: [
                          ...mapping.episodeRanges.filter(
                              (range) => range.single,
                          ),
                          ...episodeRanges,
                      ],
                  }
                : this.withListSeasons(mapping, tvdb);
        } catch (error) {
            this.logger.warn(
                `Could not load the TMDB seasons of TmdbId=${mapping.tmdbTvId}: ${String(error)}`,
            );
            return this.withListSeasons(mapping, tvdb);
        }
    }

    /**
     * The seasons of an anime in absolute numbering from the list, without
     * TMDB: its TMDB ones or else the TVDB ones, which usually match.
     * As with TMDB, the last season takes all the episodes after its start.
     * Without any, the episodes are searched by their absolute number alone.
     */
    private withListSeasons(
        mapping: AnimeMappingDto,
        tvdb: AnimeNumberingDto | undefined,
    ): AnimeMappingDto {
        const ranges = mapping.episodeRanges.some((range) => !range.single)
            ? mapping.episodeRanges
            : [
                  ...mapping.episodeRanges,
                  // Only the TVDB seasons: its single episodes and specials
                  // (e.g. recaps in season 0) are numbered as on TVDB.
                  ...(tvdb?.episodeRanges ?? []).filter(
                      (range) => !range.single && range.season > 0,
                  ),
              ];

        if (ranges.length === 0) {
            return mapping;
        }

        // Of the ranges, not of the single episodes (e.g. a recap after
        // the last range, in the specials).
        const seasonRanges = ranges.filter((range) => !range.single);

        if (seasonRanges.length === 0) {
            return mapping;
        }

        const last = seasonRanges.reduce((last, range) =>
            range.end > last.end ? range : last,
        );

        return {
            ...mapping,
            episodeRanges: ranges.map((range) =>
                range === last
                    ? { ...range, end: Number.MAX_SAFE_INTEGER }
                    : range,
            ),
        };
    }

    /**
     * Get the AniDB titles of the anime of a TVDB TV show, the first season
     * first: to search it by name when its titles aren't known otherwise
     * (TMDB disabled or failing).
     */
    public async getTitlesByTvdbId(tvdbId: number): Promise<string[]> {
        return (await this.getIndex())?.titlesByTvdbId.get(tvdbId) ?? [];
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
            // Persisted, so that a restart doesn't download the lists again:
            // they expire `ttlSeconds` after the download, not after the load.
            const { downloadedAt, mappings } = await this.cache.get(
                'anime-mapping:list:v11',
                this.ttlSeconds,
                async () => {
                    const mappings = await this.downloadMappings();

                    // When cached: the cache expires `ttlSeconds` after.
                    return { downloadedAt: Date.now(), mappings };
                },
                // Cached with a longer TTL (since lowered): downloaded again,
                // otherwise it would be expired at every load.
                ({ downloadedAt }) =>
                    downloadedAt + this.ttlSeconds * 1000 > Date.now(),
            );

            this.index = this.buildIndex(mappings);
            this.expiresAt = downloadedAt + this.ttlSeconds * 1000;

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

    private buildIndex(mappings: AnimeMappingEntryDto[]): AnimeMappingIndex {
        const index: AnimeMappingIndex = {
            byAnilistId: new Map(),
            tvdbIdsByTmdbTvId: new Map(),
            titlesByTvdbId: new Map(),
        };

        for (const mapping of mappings) {
            index.byAnilistId.set(mapping.anilistId, mapping);

            if (mapping.tvdbId !== undefined && mapping.title) {
                const titles = index.titlesByTvdbId.get(mapping.tvdbId) ?? [];
                const tvdb = mapping.numberings.tvdb;
                // The first season (or the whole TV show) first.
                const isFirst =
                    tvdb?.episodeOffset === 0 &&
                    (tvdb.season === 1 || tvdb.absoluteEpisodes === true);

                if (!titles.includes(mapping.title)) {
                    if (isFirst) {
                        titles.unshift(mapping.title);
                    } else {
                        titles.push(mapping.title);
                    }
                }

                index.titlesByTvdbId.set(mapping.tvdbId, titles);
            }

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
    private async downloadMappings(): Promise<AnimeMappingEntryDto[]> {
        const [idList, episodeList] = await Promise.all([
            this.download<AnimeIdListEntryDto[]>(this.idMappingUrl, 'json'),
            this.download<string>(this.episodeMappingUrl, 'text'),
        ]);

        const episodeMappings = this.parseEpisodeMappings(episodeList);
        const mappings: AnimeMappingEntryDto[] = [];

        for (const entry of idList) {
            if (!entry.anilist_id || !entry.anidb_id) {
                continue;
            }

            const episodeMapping = episodeMappings.get(entry.anidb_id);

            mappings.push({
                anilistId: entry.anilist_id,
                anidbId: entry.anidb_id,

                tvdbId: episodeMapping?.tvdbId ?? entry.tvdb_id,
                tmdbTvId: episodeMapping?.tmdbTvId ?? entry.themoviedb_id?.tv,
                title: episodeMapping?.title,

                numberings: episodeMapping
                    ? episodeMapping.numberings
                    : {
                          // The ID list knows the season of fewer anime,
                          // without offsets.
                          tmdb: this.toSeasonNumbering(
                              'tmdb',
                              entry.season?.tmdb,
                          ),
                          tvdb: this.toSeasonNumbering(
                              'tvdb',
                              entry.season?.tvdb,
                          ),
                      },
            });
        }

        return mappings;
    }

    /** The numbering of an anime that is all in one season, if known. */
    private toSeasonNumbering(
        numberedBy: EpisodeNumbering,
        season: number | undefined,
    ): AnimeNumberingDto | undefined {
        return season === undefined
            ? undefined
            : {
                  numberedBy,
                  season,
                  episodeOffset: 0,
                  absoluteNumbering: false,
                  episodeRanges: [],
                  excludedEpisodes: [],
              };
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
     * Parse the AniDB -> TVDB/TMDB list (`anime-list-master.xml`), by AniDB
     * ID, with the TMDB and the TVDB numbering of each anime, when known.
     */
    private parseEpisodeMappings(xml: string): Map<number, EpisodeMapping> {
        const $ = cheerio.load(xml, { xml: true });
        const mappings = new Map<number, EpisodeMapping>();

        $('anime').each((_, element) => {
            const anime = $(element);
            const anidbId = this.parseInteger(anime.attr('anidbid'));

            if (anidbId === undefined) {
                return;
            }

            // Only the regular episodes (AniDB season 1), not the specials.
            const mappingElements = anime
                .find('mapping[anidbseason="1"]')
                .toArray()
                .map((mappingElement): MappingElement => {
                    const mapping = $(mappingElement);

                    return {
                        attr: (name) => mapping.attr(name),
                        text: mapping.text(),
                    };
                });

            const animeAttr = (name: string) => anime.attr(name);

            mappings.set(anidbId, {
                tvdbId: this.parseInteger(anime.attr('tvdbid')),
                tmdbTvId: this.parseInteger(anime.attr('tmdbtv')),
                title:
                    anime.children('name').first().text().trim() || undefined,
                numberings: {
                    tmdb: this.parseNumbering(
                        animeAttr,
                        mappingElements,
                        TMDB_ATTRIBUTES,
                    ),
                    tvdb: this.parseNumbering(
                        animeAttr,
                        mappingElements,
                        TVDB_ATTRIBUTES,
                    ),
                },
            });
        });

        return mappings;
    }

    /**
     * Parse the numbering of an anime on a database, if the list has it.
     */
    private parseNumbering(
        animeAttr: (name: string) => string | undefined,
        mappingElements: MappingElement[],
        attributes: NumberingAttributes,
    ): AnimeNumberingDto | undefined {
        const defaultSeason = animeAttr(attributes.defaultSeason)?.trim();

        // The single episodes go first: they override the ranges.
        const singleEpisodes: AnimeEpisodeRangeDto[] = [];
        const episodeRanges: AnimeEpisodeRangeDto[] = [];
        const excludedEpisodes: number[] = [];
        let hasMappings = false;

        for (const mapping of mappingElements) {
            const season = this.parseInteger(mapping.attr(attributes.season));

            if (season === undefined) {
                continue;
            }

            hasMappings = true;

            const start = this.parseInteger(mapping.attr('start'));
            const end = this.parseInteger(mapping.attr('end'));

            if (start !== undefined) {
                episodeRanges.push({
                    season,
                    start,
                    // Without an end: all the episodes after the start
                    // (the airing season, e.g. One Piece on TVDB).
                    end: end ?? Number.MAX_SAFE_INTEGER,
                    offset: this.parseInteger(mapping.attr('offset')) ?? 0,
                });
            }

            // Single episodes, as `;anidb-show;` (`-0`: not in the TV show),
            // or `;anidb-show+show;` when they are more in the TV show.
            for (const [, anidb, shows] of mapping.text.matchAll(
                /;(\d+)-(\d+(?:\+\d+)*)/g,
            )) {
                const [show, ...extras] = shows.split('+').map(Number);

                if (show > 0) {
                    singleEpisodes.push(
                        ...[
                            show,
                            ...extras.filter((episode) => episode > 0),
                        ].map((episode, index) => ({
                            season,
                            start: Number(anidb),
                            end: Number(anidb),
                            offset: episode - Number(anidb),
                            single: true,
                            extra: index > 0,
                        })),
                    );
                } else {
                    excludedEpisodes.push(Number(anidb));
                }
            }
        }

        if (!defaultSeason && !hasMappings) {
            return undefined;
        }

        return {
            numberedBy: attributes.database,
            // `a`: absolute numbering, without seasons.
            season: this.parseInteger(defaultSeason),
            episodeOffset:
                this.parseInteger(animeAttr(attributes.episodeOffset)) ?? 0,
            // On TVDB the ranges number the absolute anime by season.
            absoluteNumbering:
                defaultSeason === 'a' && attributes.database === 'tmdb',
            absoluteEpisodes: defaultSeason === 'a',
            episodeRanges: [...singleEpisodes, ...episodeRanges],
            excludedEpisodes,
        };
    }

    private parseInteger(value: string | undefined): number | undefined {
        if (value === undefined || !/^-?\d+$/.test(value.trim())) {
            return undefined;
        }

        return Number(value);
    }
}

/**
 * Get the episode of the TV show of an episode of an anime for a release:
 * as `toShowEpisode` or, for an anime in absolute numbering on TVDB
 * without the season of the episode, its absolute number alone.
 */
export function toReleaseEpisode(
    mapping: AnimeMappingDto,
    episode: number,
): ReleaseEpisodeDto | undefined {
    const showEpisode = toShowEpisode(mapping, episode);

    if (
        showEpisode ||
        mapping.numberedBy !== 'tvdb' ||
        !mapping.absoluteEpisodes ||
        mapping.excludedEpisodes.includes(episode)
    ) {
        return showEpisode;
    }

    return { episode: episode + mapping.episodeOffset };
}

/**
 * Get the number of the episode of an anime (from 1) with the given
 * absolute number in the TV show, if the anime is in absolute numbering.
 */
export function fromAbsoluteEpisode(
    mapping: AnimeMappingDto,
    absoluteEpisode: number,
): number | undefined {
    const episode = absoluteEpisode - mapping.episodeOffset;

    return mapping.absoluteEpisodes &&
        episode >= 1 &&
        !mapping.excludedEpisodes.includes(episode)
        ? episode
        : undefined;
}

/**
 * Get the season and episode in the TV show of an episode of an anime
 * (its number on the anime databases, from 1), if mapped.
 */
export function toShowEpisode(
    mapping: AnimeMappingDto,
    episode: number,
): ShowEpisodeDto | undefined {
    if (mapping.excludedEpisodes.includes(episode)) {
        return undefined;
    }

    const range = mapping.episodeRanges.find(
        (range) =>
            !range.extra && range.start <= episode && episode <= range.end,
    );

    if (range) {
        return {
            season: range.season,
            // The absolute number: of the TV show, not of the season.
            episode: mapping.absoluteNumbering
                ? episode + mapping.episodeOffset
                : episode + range.offset,
        };
    }

    if (mapping.season === undefined) {
        return undefined;
    }

    const showEpisode = episode + mapping.episodeOffset;

    return showEpisode > 0
        ? { season: mapping.season, episode: showEpisode }
        : undefined;
}

/**
 * Get the number of the episode of an anime (from 1) that is the given
 * episode of the TV show, if the anime has it.
 */
export function fromShowEpisode(
    mapping: AnimeMappingDto,
    showEpisode: ShowEpisodeDto,
): number | undefined {
    if (mapping.absoluteNumbering) {
        const episode = showEpisode.episode - mapping.episodeOffset;
        const mapped = toShowEpisode(mapping, episode);

        // The lists lag behind the airing: trust the episodes past them.
        const isLatest = mapping.episodeRanges.every(
            (range) => range.end < episode,
        );

        return episode >= 1 &&
            (mapped?.season === showEpisode.season ||
                (mapped === undefined && isLatest))
            ? episode
            : undefined;
    }

    const candidates = [
        ...mapping.episodeRanges
            .filter((range) => range.season === showEpisode.season)
            .map((range) => showEpisode.episode - range.offset),
        showEpisode.episode - mapping.episodeOffset,
    ];

    // The explicit ranges win over the default season: check both ways.
    return candidates.find((episode) => {
        if (episode < 1) {
            return false;
        }

        const mapped = toShowEpisode(mapping, episode);

        return (
            (mapped?.season === showEpisode.season &&
                mapped.episode === showEpisode.episode) ||
            // The other episodes of the TV show of a single episode.
            mapping.episodeRanges.some(
                (range) =>
                    range.extra &&
                    range.season === showEpisode.season &&
                    range.start === episode &&
                    episode + range.offset === showEpisode.episode,
            )
        );
    });
}

/**
 * Check if an anime has episodes in the given season of the TV show.
 */
export function hasShowSeason(
    mapping: AnimeMappingDto,
    season: number,
): boolean {
    return (
        mapping.season === season ||
        mapping.episodeRanges.some((range) => range.season === season)
    );
}
