import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectMapper } from '@automapper/nestjs';
import type { Mapper } from '@automapper/core';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { BaseProvider } from '../base.provider.js';
import { ProviderMediaDto, ProviderReleaseDto } from '../providers.types.js';
import {
    type EpisodeNumbering,
    SearchMediaType,
    type SearchRequestDto,
} from '../../search/search.types.js';
import { HlsStreamDto } from '../../extractors/extractors.types.js';
import { CacheService } from '../../cache/cache.service.js';
import { VixcloudExtractor } from '../../extractors/vixcloud/vixcloud.extractor.js';
import { toLanguageCode } from './anime-unity.mapper.js';
import {
    AnimeMappingService,
    fromAbsoluteEpisode,
    fromShowEpisode,
    hasShowSeason,
    toReleaseEpisode,
    toShowEpisode,
} from '../../metadata/anime-mapping.service.js';
import {
    AnimeMappingDto,
    ReleaseEpisodeDto,
    ShowEpisodeDto,
} from '../../metadata/anime-mapping.types.js';
import { AnimeUnityClient } from './anime-unity.client.js';
import {
    AnimeUnityAnimeDto,
    AnimeUnityDownloadRefDataDto,
    AnimeUnityDownloadRefDto,
    AnimeUnityEpisodeDto,
    AnimeUnityLatestVideoDto,
    AnimeUnityReleaseDto,
    AnimeUnityVideoDto,
} from './anime-unity.types.js';

/** Episodes per page of the episodes API (`tab_size`). */
const EPISODES_PAGE_SIZE = 120;

/**
 * Search results whose page (with the IDs) is loaded to map them to the
 * seasons of their TV show. The site returns all the results, the right ones on top.
 */
const MAX_MAPPING_CANDIDATES = 20;

/**
 * Further search results matching the request by title whose page is also
 * loaded (`X Part 2` far down a franchise search): a long franchise has many.
 */
const MAX_TITLE_MAPPING_CANDIDATES = 5;

/**
 * Titles of the anime lists searched for a TV show by ID, without TMDB:
 * the first season's ones find the others too.
 */
const MAX_MAPPED_TITLES = 2;

/** Types of the anime that are TV shows (series of episodes). */
const SERIES_TYPES = new Set(['tv', 'ona']);

/**
 * A sequel title: the site names the later seasons after the first one,
 * with their number (`Frieren: Beyond Journey's End 2`), at times a part
 * (`Chitose Is in the Ramune Bottle Part 2`): the part isn't in the title.
 * A part is read as a season too: only the lists tell when it continues
 * the previous one instead (S01E13), as the mapped anime are numbered.
 */
const SEQUEL_TITLE = /^(.*?\S)\s+(?:(?:Part|Parte|Cour)\s+)?(\d{1,2})$/i;

/**
 * An anime of the site as a media: a TV show season, or a movie.
 */
interface AnimeUnityMediaMatch {
    anime: AnimeUnityAnimeDto;
    media: ProviderMediaDto;

    /** Only for TV shows matched by title. */
    seasonNumber?: number;

    /** Only for TV shows mapped to their seasons (see `AnimeMappingDto`). */
    mapping?: AnimeMappingDto;
}

@Injectable()
export class AnimeUnityProvider extends BaseProvider {
    private readonly logger = new Logger(AnimeUnityProvider.name);

    readonly id = 'anime-unity';
    readonly name = 'AnimeUnity';

    // Only anime: its TV shows are searched by the anime category alone.
    readonly capabilities = {
        movies: true,
        tvShows: false,
        anime: true,
    };

    /** Sent to VixCloud, which only serves its embeds to the embedding site. */
    private readonly referer: string;

    /**
     * TV shows and episodes per TV show included in a browse (RSS) search.
     * The episodes per TV show also limit the searches without a season.
     */
    private readonly browseSeriesLimit: number;
    private readonly browseEpisodesPerSeries: number;

    /** Movies included in a browse (RSS) search. */
    private readonly browseMoviesLimit: number;

    /** How long each kind of response of the site is cached, in seconds. */
    private readonly cacheTtl: {
        search: number;
        title: number;
        season: number;
        latest: number;
        episode: number;
    };

    constructor(
        @InjectMapper() private readonly mapper: Mapper,
        private readonly client: AnimeUnityClient,
        private readonly vixcloudExtractor: VixcloudExtractor,
        private readonly cache: CacheService,
        private readonly animeMapping: AnimeMappingService,
        config: ConfigService,
    ) {
        super();

        this.referer = `${new URL(config.getOrThrow<string>('ANIMEUNITY_URL')).origin}/`;

        this.cacheTtl = {
            search: config.getOrThrow<number>('CACHE_SEARCH_TTL_SECONDS'),
            title: config.getOrThrow<number>('CACHE_TITLE_TTL_SECONDS'),
            season: config.getOrThrow<number>('CACHE_SEASON_TTL_SECONDS'),
            latest: config.getOrThrow<number>('CACHE_LATEST_TTL_SECONDS'),
            episode: config.getOrThrow<number>('CACHE_EPISODE_TTL_SECONDS'),
        };

        this.browseSeriesLimit = config.getOrThrow<number>(
            'BROWSE_SERIES_LIMIT',
        );
        this.browseEpisodesPerSeries = config.getOrThrow<number>(
            'BROWSE_EPISODES_PER_SERIES',
        );
        this.browseMoviesLimit = config.getOrThrow<number>(
            'BROWSE_MOVIES_LIMIT',
        );
    }

    public async search(
        request: SearchRequestDto,
    ): Promise<Array<ProviderReleaseDto<AnimeUnityDownloadRefDto>>> {
        this.logger.debug(
            `Searching on AnimeUnity for Type=${request.type}, Query=${request.query}, Year=${request.year}, Season=${request.seasonNumber}, Episode=${request.episodeNumber}, Browse=${request.isBrowse === true}`,
        );

        const releases = request.isBrowse
            ? await this.browse(request.type, request.episodeNumbering)
            : await this.searchByQuery(request);

        const output: Array<ProviderReleaseDto<AnimeUnityDownloadRefDto>> =
            this.mapper.mapArray(
                releases,
                AnimeUnityReleaseDto,
                ProviderReleaseDto,
            );

        this.logger.debug(
            `Mapped ${output.length} releases for Query=${request.query}, Season=${request.seasonNumber}, Episode=${request.episodeNumber}`,
        );

        return output;
    }

    /**
     * Get the releases of the anime matching the search request,
     * searching the site by query and by the titles resolved from the IDs.
     * The site has no TVDB/TMDB IDs: a TV show is found through the lists
     * mapping its anime to the seasons of the TV show or, without them, by title.
     */
    private async searchByQuery(
        request: SearchRequestDto,
    ): Promise<AnimeUnityReleaseDto[]> {
        if (!request.titles?.length) {
            request = {
                ...request,
                titles: await this.getMappedTitles(request),
            };
        }

        const queries = [
            ...new Set(
                [request.query, ...(request.titles ?? [])]
                    .map((query) => query?.trim())
                    .filter((query): query is string => Boolean(query)),
            ),
        ];

        if (queries.length === 0) {
            this.logger.debug('Nothing to search: no query and no titles');
            return [];
        }

        const responses = await Promise.all(
            queries.map(async (query) => {
                try {
                    return await this.cache.get(
                        this.cacheKey('search', query.toLowerCase()),
                        this.cacheTtl.search,
                        () => this.client.search(query),
                    );
                } catch (error) {
                    this.logger.warn(
                        `Could not search '${query}' on AnimeUnity: ${String(error)}`,
                    );
                    return [];
                }
            }),
        );

        // Results of all the queries, in order of relevance, without duplicates.
        const results = [
            ...new Map(
                responses.flat().map((result) => [result.id, result]),
            ).values(),
        ];

        const mapped =
            request.type === SearchMediaType.MOVIE
                ? undefined
                : await this.searchMappedSeasons(results, request);

        const matches = results
            .filter((anime) => this.isOfType(anime, request.type))
            // The anime already found through the mapping: the others are
            // matched by title, e.g. a new season not in the lists yet.
            .filter((anime) => !mapped?.animeIds.has(anime.id))
            .map((anime) => this.matchAnime(anime, request))
            .filter(
                (match): match is AnimeUnityMediaMatch =>
                    match !== undefined &&
                    (request.seasonNumber === undefined ||
                        match.seasonNumber === undefined ||
                        match.seasonNumber === request.seasonNumber) &&
                    // An absolute number is of the whole TV show: not of a
                    // later season by its sequel title.
                    (request.absoluteEpisodeNumber === undefined ||
                        match.seasonNumber === 1),
            );

        this.logger.debug(
            `Found ${matches.length} matching anime on AnimeUnity for Queries=${queries.join(' | ')}, Season=${request.seasonNumber}, Episode=${request.episodeNumber}: ${matches.map((match) => match.anime.title).join(', ')}`,
        );

        return [
            ...(mapped?.releases ?? []),
            ...(
                await Promise.all(
                    matches.map((match) => this.searchMedia(match, request)),
                )
            ).flat(),
        ];
    }

    /**
     * Get the titles of the TV show of a search by ID alone from the anime
     * lists, when TMDB didn't resolve them (disabled or failing): e.g. a
     * Sonarr search by absolute number (`tvdbid=81797&q=1160`).
     */
    private async getMappedTitles(
        request: SearchRequestDto,
    ): Promise<string[]> {
        if (request.query?.trim() || request.type === SearchMediaType.MOVIE) {
            return [];
        }

        const tvdbIds =
            request.tvdbId !== undefined
                ? [request.tvdbId]
                : request.tmdbId !== undefined
                  ? await this.animeMapping.getTvdbIdsByTmdbTvId(request.tmdbId)
                  : [];

        const titles = (
            await Promise.all(
                tvdbIds.map((tvdbId) =>
                    this.animeMapping.getTitlesByTvdbId(tvdbId),
                ),
            )
        ).flatMap((titles) => titles.slice(0, MAX_MAPPED_TITLES));

        if (titles.length > 0) {
            this.logger.debug(
                `Searching TvdbId=${request.tvdbId}, TmdbId=${request.tmdbId} by the titles of the anime lists: ${titles.join(', ')}`,
            );
        }

        return titles;
    }

    /**
     * Get the releases of the TV show of the search request from the anime
     * mapped to its seasons and episodes (`Attack on Titan: The Final
     * Season Part 2` episode 4 is `Attack on Titan` S04E20), with the IDs
     * of those anime. `undefined` when the TV show has no usable mapping,
     * to match the anime by title instead.
     */
    private async searchMappedSeasons(
        results: AnimeUnityAnimeDto[],
        request: SearchRequestDto,
    ): Promise<
        { releases: AnimeUnityReleaseDto[]; animeIds: Set<number> } | undefined
    > {
        const show = await this.getMappedSeasons(
            results.filter((anime) => anime.type !== 'movie'),
            request,
        );

        if (!show) {
            return undefined;
        }

        const { seasons, animeIds } = show;

        const { seasonNumber, episodeNumber } = request;

        // The title of the TV show, as Sonarr searches it or else of its
        // first season on the site (usually in English): the TMDB ones are
        // localized.
        const title =
            request.query?.trim() ||
            this.getFirstSeason(seasons).media.canonicalTitle;

        const matches = seasons.map((season): AnimeUnityMediaMatch => ({
            ...season,
            media: {
                ...season.media,
                canonicalTitle: title,
                aliases: [],
            },
        }));

        this.logger.debug(
            `Found ${matches.length} anime of TvdbId=${matches[0].media.tvdbId}, TmdbId=${matches[0].media.tmdbId} on AnimeUnity for Season=${seasonNumber}, Episode=${episodeNumber}, Absolute=${request.absoluteEpisodeNumber}: ${matches.map((match) => match.anime.title).join(', ')}`,
        );

        // The episodes to search, with their numbers in the TV show.
        const episodes: Array<{
            match: AnimeUnityMediaMatch;
            episode: AnimeUnityEpisodeDto;
            showEpisode: ReleaseEpisodeDto;
        }> = [];

        // The episode of an anime with the given number (from 1), if any.
        const addEpisode = async (
            match: AnimeUnityMediaMatch,
            number: number | undefined,
            showEpisode: ReleaseEpisodeDto | undefined,
        ) => {
            if (number === undefined || !showEpisode) {
                return;
            }

            for (const episode of await this.getEpisodes(
                match.anime,
                number,
                number,
            )) {
                if (
                    episode.seq_number_start <= number &&
                    number <= episode.seq_number_end
                ) {
                    episodes.push({ match, episode, showEpisode });
                }
            }
        };

        if (request.absoluteEpisodeNumber !== undefined) {
            const absoluteEpisode = request.absoluteEpisodeNumber;
            let seasonStarts: Map<number, number> | undefined;

            for (const match of matches) {
                const mapping = match.mapping!;
                const number = fromAbsoluteEpisode(mapping, absoluteEpisode);

                if (number !== undefined || mapping.absoluteEpisodes) {
                    await addEpisode(
                        match,
                        number,
                        number === undefined
                            ? undefined
                            : toReleaseEpisode(mapping, number),
                    );
                    continue;
                }

                // An anime by season: its absolute numbers follow the
                // seasons of the TV show (Attack on Titan 30 is S02E05).
                seasonStarts ??= await this.getSeasonStarts(matches);

                const showEpisode = this.toSeasonEpisode(
                    seasonStarts,
                    absoluteEpisode,
                );

                await addEpisode(
                    match,
                    showEpisode && fromShowEpisode(mapping, showEpisode),
                    showEpisode,
                );
            }
        } else if (seasonNumber !== undefined && episodeNumber !== undefined) {
            const showEpisode = {
                season: seasonNumber,
                episode: episodeNumber,
            };

            for (const match of matches) {
                await addEpisode(
                    match,
                    fromShowEpisode(match.mapping!, showEpisode),
                    showEpisode,
                );
            }
        } else {
            const selected =
                seasonNumber === undefined
                    ? [await this.getLatestSeason(matches)]
                    : matches.filter((match) =>
                          hasShowSeason(match.mapping!, seasonNumber),
                      );

            for (const match of selected) {
                const total = this.getEpisodesCount(match.anime);

                if (total === 0) {
                    continue;
                }

                let animeEpisodes = await this.getEpisodes(
                    match.anime,
                    seasonNumber === undefined
                        ? Math.max(1, total - this.browseEpisodesPerSeries + 1)
                        : 1,
                    total,
                );

                if (seasonNumber === undefined) {
                    animeEpisodes = animeEpisodes.slice(
                        -this.browseEpisodesPerSeries,
                    );
                }

                for (const episode of animeEpisodes) {
                    const showEpisode = toReleaseEpisode(
                        match.mapping!,
                        episode.seq_number_start,
                    );

                    if (
                        showEpisode &&
                        (seasonNumber === undefined ||
                            showEpisode.season === seasonNumber)
                    ) {
                        episodes.push({ match, episode, showEpisode });
                    }
                }
            }
        }

        const releases = (
            await Promise.all(
                episodes.map(({ match, episode, showEpisode }) =>
                    this.searchEpisode(
                        match,
                        episode,
                        episode.videos,
                        showEpisode,
                    ),
                ),
            )
        ).flat();

        return { releases, animeIds };
    }

    /**
     * Get the anime of the requested TV show mapped to its seasons:
     * the TV show of the requested TVDB/TMDB ID or, searching by title,
     * of the anime matching the title (e.g. its first season).
     * The IDs of the anime are loaded from their page, for the first
     * results and a few more matching the request by title, of the
     * requested season (`X Part 2` far down a franchise search, read as
     * season 2 by title alone). `undefined` when none is found.
     *
     * Also the IDs of all the mapped anime of the TV show, even those
     * without usable seasons: they aren't matched by title, with wrong
     * numbers. Those not in the lists yet (e.g. a new season) are.
     */
    private async getMappedSeasons(
        results: AnimeUnityAnimeDto[],
        request: SearchRequestDto,
    ): Promise<
        { seasons: AnimeUnityMediaMatch[]; animeIds: Set<number> } | undefined
    > {
        if (!(await this.animeMapping.isAvailable())) {
            return undefined;
        }

        const titleMatches = results
            .slice(MAX_MAPPING_CANDIDATES)
            .filter((anime) => {
                const match = this.matchAnime(anime, request);

                return (
                    match !== undefined &&
                    (request.seasonNumber === undefined ||
                        match.seasonNumber === request.seasonNumber)
                );
            })
            .slice(0, MAX_TITLE_MAPPING_CANDIDATES);
        const toMap = [
            ...results.slice(0, MAX_MAPPING_CANDIDATES),
            ...titleMatches,
        ];

        const mapped = (
            await Promise.all(
                toMap.map(async (anime) => {
                    const mapping = await this.getMapping(
                        anime,
                        request.episodeNumbering,
                    );

                    return mapping && { anime, mapping };
                }),
            )
        ).filter((entry) => entry !== undefined);

        const candidates = mapped
            .map(({ anime, mapping }) =>
                this.toMappedSeason(anime, mapping, request.episodeNumbering),
            )
            .filter((match) => match !== undefined);

        const show = await this.getRequestedShow(candidates, request);
        const isOfShow = ({ tvdbId, tmdbTvId }: AnimeMappingDto) => {
            // Numbered as on TMDB, by its TMDB show when known: a TVDB show
            // can be split in more TMDB ones, numbered on their own.
            if (
                request.episodeNumbering === 'tmdb' &&
                tmdbTvId !== undefined &&
                show.tmdbIds.size > 0
            ) {
                return show.tmdbIds.has(tmdbTvId);
            }

            return tvdbId !== undefined && show.tvdbIds.has(tvdbId);
        };

        const seasons = candidates.filter((match) => isOfShow(match.mapping!));

        return seasons.length > 0
            ? {
                  seasons,
                  animeIds: new Set(
                      mapped
                          .filter(({ mapping }) => isOfShow(mapping))
                          .map(({ anime }) => anime.id),
                  ),
              }
            : undefined;
    }

    /**
     * Get the TVDB and TMDB IDs of the requested TV show: the requested
     * ones (the TVDB ones of the requested TMDB ID, when missing), or those
     * of the anime matching the title.
     */
    private async getRequestedShow(
        candidates: AnimeUnityMediaMatch[],
        request: SearchRequestDto,
    ): Promise<{ tvdbIds: Set<number>; tmdbIds: Set<number> }> {
        const titleMatches = candidates
            .filter((match) => this.matchAnime(match.anime, request))
            .map((match) => match.mapping!);

        let tvdbIds =
            request.tvdbId !== undefined
                ? [request.tvdbId]
                : request.tmdbId !== undefined
                  ? await this.animeMapping.getTvdbIdsByTmdbTvId(request.tmdbId)
                  : [];

        if (tvdbIds.length === 0) {
            tvdbIds = titleMatches
                .map((mapping) => mapping.tvdbId)
                .filter((id) => id !== undefined);
        }

        const tmdbIds =
            request.tmdbId !== undefined
                ? [request.tmdbId]
                : request.tvdbId !== undefined
                  ? []
                  : titleMatches
                        .map((mapping) => mapping.tmdbTvId)
                        .filter((id) => id !== undefined);

        return { tvdbIds: new Set(tvdbIds), tmdbIds: new Set(tmdbIds) };
    }

    /**
     * Get the mapping of an anime to its TV show season, from its AniList ID.
     * Errors are logged: the anime is then matched by title.
     */
    private async getMapping(
        anime: AnimeUnityAnimeDto,
        numbering: EpisodeNumbering,
    ): Promise<AnimeMappingDto | undefined> {
        try {
            const details = await this.cache.get(
                this.cacheKey('anime', anime.id),
                this.cacheTtl.title,
                () => this.client.getAnime(anime.id, anime.slug),
            );

            return details.anilist_id
                ? await this.animeMapping.getByAnilistId(
                      details.anilist_id,
                      numbering,
                  )
                : undefined;
        } catch (error) {
            this.logger.warn(
                `Could not load the IDs of ${anime.title}: ${String(error)}`,
            );
            return undefined;
        }
    }

    /**
     * An anime as a mapped TV show season, if its season is known or its
     * episodes are in absolute numbering (e.g. One Piece), and its TV show
     * is known on the database of the numbering (or, for TMDB, on TVDB).
     */
    private toMappedSeason(
        anime: AnimeUnityAnimeDto,
        mapping: AnimeMappingDto,
        numbering: EpisodeNumbering,
    ): AnimeUnityMediaMatch | undefined {
        const showId =
            numbering === 'tmdb'
                ? (mapping.tmdbTvId ?? mapping.tvdbId)
                : mapping.tvdbId;

        if (
            showId === undefined ||
            (mapping.season === undefined &&
                !mapping.absoluteNumbering &&
                !mapping.absoluteEpisodes &&
                mapping.episodeRanges.length === 0)
        ) {
            return undefined;
        }

        return {
            anime,
            mapping,
            media: {
                ...this.toMedia(anime, [anime.title]),
                tvdbId: mapping.tvdbId,
                tmdbId: mapping.tmdbTvId,
            },
        };
    }

    /**
     * The anime with the first episode of the TV show, by its first episode
     * (the specials last).
     */
    private getFirstSeason(
        matches: AnimeUnityMediaMatch[],
    ): AnimeUnityMediaMatch {
        const firstEpisodes = matches.map((match) => {
            const first = toShowEpisode(match.mapping!, 1);

            return {
                match,
                season:
                    !first || first.season === 0
                        ? Number.MAX_SAFE_INTEGER
                        : first.season,
                episode: first?.episode ?? Number.MAX_SAFE_INTEGER,
            };
        });

        return firstEpisodes.reduce((first, current) =>
            current.season < first.season ||
            (current.season === first.season && current.episode < first.episode)
                ? current
                : first,
        ).match;
    }

    /**
     * The absolute number of the first episode of each season of the TV
     * show (from 1), counting the episodes of its anime on the site: only
     * as far as the seasons are complete, without gaps (an anime of the
     * TV show not on the site, or not among the results). A season is
     * counted up to its last episode on the site: an anime of its end
     * missing from the site shifts the later ones.
     */
    private async getSeasonStarts(
        matches: AnimeUnityMediaMatch[],
    ): Promise<Map<number, number>> {
        // The episodes of the TV show of each season covered by the anime.
        const covered = new Map<number, Set<number>>();
        const cover = (season: number, episode: number) => {
            if (season > 0) {
                covered.set(
                    season,
                    (covered.get(season) ?? new Set()).add(episode),
                );
            }
        };

        const lastNumbers = await Promise.all(
            matches.map((match) => this.getLastEpisodeNumber(match.anime)),
        );

        for (const [index, match] of matches.entries()) {
            const mapping = match.mapping!;
            const last = lastNumbers[index];

            for (let episode = 1; episode <= last; episode++) {
                const showEpisode = toShowEpisode(mapping, episode);

                if (showEpisode) {
                    cover(showEpisode.season, showEpisode.episode);
                }
            }

            // The other episodes of the TV show of a double episode.
            for (const range of mapping.episodeRanges) {
                if (range.extra && range.start <= last) {
                    cover(range.season, range.start + range.offset);
                }
            }
        }

        const starts = new Map<number, number>();
        let start = 1;

        for (let season = 1; covered.has(season); season++) {
            starts.set(season, start);

            const episodes = covered.get(season)!;
            const size = Math.max(...episodes);

            // A gap: the starts of the later seasons aren't known.
            if (episodes.size !== size) {
                break;
            }

            start += size;
        }

        this.logger.debug(
            `Absolute starts of the seasons: ${[...starts].map(([season, start]) => `S${season}=${start}`).join(', ')}`,
        );

        return starts;
    }

    /**
     * The season and episode of an absolute episode number, from the
     * absolute starts of the seasons: in the last one starting before it.
     */
    private toSeasonEpisode(
        seasonStarts: Map<number, number>,
        absoluteEpisode: number,
    ): ShowEpisodeDto | undefined {
        let showEpisode: ShowEpisodeDto | undefined;

        for (const [season, start] of seasonStarts) {
            if (start <= absoluteEpisode) {
                showEpisode = { season, episode: absoluteEpisode - start + 1 };
            }
        }

        return showEpisode;
    }

    /**
     * The number of the last episode of an anime on the site: not its
     * episodes count, as the numbers drift from the positions (`.5`
     * episodes, numbering not from 1). 0 without episodes.
     */
    private async getLastEpisodeNumber(
        anime: AnimeUnityAnimeDto,
    ): Promise<number> {
        const total = this.getEpisodesCount(anime);

        if (total === 0) {
            return 0;
        }

        const episodes = await this.getEpisodes(anime, total, total);

        return Math.max(
            0,
            ...episodes.map((episode) => episode.seq_number_end),
        );
    }

    /**
     * The anime with the latest episode of the TV show, by its last episode.
     */
    private async getLatestSeason(
        matches: AnimeUnityMediaMatch[],
    ): Promise<AnimeUnityMediaMatch> {
        const lastNumbers = await Promise.all(
            matches.map((match) => this.getLastEpisodeNumber(match.anime)),
        );

        const lastEpisodes = matches.map((match, index) => {
            const last = toShowEpisode(
                match.mapping!,
                Math.max(1, lastNumbers[index]),
            );

            if (last) {
                return {
                    match,
                    // The specials last.
                    season: last.season === 0 ? -2 : last.season,
                    episode: last.episode,
                };
            }

            // An unmapped last episode is one past the lists (e.g. the
            // latest of One Piece), not an older one: the latest of the
            // last season of its ranges.
            return {
                match,
                season: Math.max(
                    -1,
                    ...match
                        .mapping!.episodeRanges.filter(
                            (range) => range.season > 0,
                        )
                        .map((range) => range.season),
                ),
                episode: Number.MAX_SAFE_INTEGER,
            };
        });

        return lastEpisodes.reduce((latest, current) =>
            current.season > latest.season ||
            (current.season === latest.season &&
                current.episode > latest.episode)
                ? current
                : latest,
        ).match;
    }

    /**
     * Check if an anime is of the requested media type (of any type when
     * missing). OVAs and specials are left out: they aren't seasons.
     */
    private isOfType(
        anime: AnimeUnityAnimeDto,
        type: SearchMediaType | undefined,
    ): boolean {
        const isMovie = anime.type === 'movie';
        const isSeries = SERIES_TYPES.has(anime.type);

        switch (type) {
            case SearchMediaType.MOVIE:
                return isMovie;

            case SearchMediaType.TV:
                return isSeries;

            default:
                return isMovie || isSeries;
        }
    }

    /**
     * Match an anime with the search request, as a movie or as a season of
     * a TV show: the first season by its title, a later one by the title of
     * the first season and its number (`Frieren 2` is `Frieren` season 2).
     */
    private matchAnime(
        anime: AnimeUnityAnimeDto,
        request: SearchRequestDto,
    ): AnimeUnityMediaMatch | undefined {
        return this.getMediaCandidates(anime).find((candidate) =>
            this.matches(candidate.media, request),
        );
    }

    /**
     * The ways to read an anime as a media, the most literal first:
     * a movie, a TV show season by its own title (the first season),
     * or a later season of a TV show by its sequel title.
     */
    private getMediaCandidates(
        anime: AnimeUnityAnimeDto,
    ): AnimeUnityMediaMatch[] {
        const titles = [
            ...new Set(
                [anime.title, anime.title_ja, anime.title_it]
                    .map((title) => title?.trim())
                    .filter((title): title is string => Boolean(title)),
            ),
        ];

        if (anime.type === 'movie') {
            return [
                {
                    anime,
                    media: this.toMedia(anime, titles),
                },
            ];
        }

        const candidates: AnimeUnityMediaMatch[] = [
            {
                anime,
                media: this.toMedia(anime, titles),
                seasonNumber: 1,
            },
        ];

        const sequel = this.parseSequelTitle(anime.title);

        if (sequel) {
            // The other titles of a sequel end with its number too.
            const baseTitles = titles
                .map((title) => this.parseSequelTitle(title))
                .filter(
                    (parsed) => parsed?.seasonNumber === sequel.seasonNumber,
                )
                .map((parsed) => parsed!.baseTitle);

            candidates.push({
                anime,
                media: this.toMedia(anime, [...new Set(baseTitles)]),
                seasonNumber: sequel.seasonNumber,
            });
        }

        return candidates;
    }

    /**
     * Read the season of an anime from its title alone, without a query
     * to match (browse): a sequel title is a later season only if the site
     * has an anime with its base title, the first season (`Frieren 2`,
     * not `Kaiju No. 8`).
     */
    private async toTitleSeason(
        anime: AnimeUnityAnimeDto,
    ): Promise<AnimeUnityMediaMatch> {
        const candidates = this.getMediaCandidates(anime);
        const sequel = candidates.at(-1)!;

        if (sequel.seasonNumber === undefined || sequel.seasonNumber === 1) {
            return sequel;
        }

        return (await this.hasAnimeTitled(sequel.media.canonicalTitle, anime))
            ? sequel
            : candidates[0];
    }

    /**
     * Check if the site has another TV show anime with the given title.
     * Errors are logged: the title is then taken as not found.
     */
    private async hasAnimeTitled(
        title: string,
        other: AnimeUnityAnimeDto,
    ): Promise<boolean> {
        const normalized = title.trim().toLowerCase();

        try {
            const results = await this.cache.get(
                this.cacheKey('search', normalized),
                this.cacheTtl.search,
                () => this.client.search(title),
            );

            return results.some(
                (anime) =>
                    anime.id !== other.id &&
                    this.isOfType(anime, SearchMediaType.TV) &&
                    [anime.title, anime.title_ja, anime.title_it].some(
                        (animeTitle) =>
                            animeTitle?.trim().toLowerCase() === normalized,
                    ),
            );
        } catch (error) {
            this.logger.warn(
                `Could not search '${title}' on AnimeUnity: ${String(error)}`,
            );
            return false;
        }
    }

    /**
     * Split a sequel title in the title of the first season and the
     * season number (from 2), e.g. `Frieren 2` -> `Frieren`, 2.
     */
    private parseSequelTitle(
        title: string,
    ): { baseTitle: string; seasonNumber: number } | undefined {
        const match = SEQUEL_TITLE.exec(title.trim());
        const seasonNumber = Number(match?.[2]);

        if (!match || seasonNumber < 2) {
            return undefined;
        }

        return { baseTitle: match[1], seasonNumber };
    }

    private toMedia(
        anime: AnimeUnityAnimeDto,
        titles: string[],
    ): ProviderMediaDto {
        const isMovie = anime.type === 'movie';

        return {
            type: isMovie ? 'movie' : 'tv',
            id: String(anime.id),
            canonicalTitle: titles[0],
            aliases: titles.slice(1),
            // For TV shows the year of a season isn't the year of the show.
            year: isMovie ? (anime.year ?? undefined) : undefined,
        };
    }

    /**
     * Get the releases of a matching anime: the movie or, for a TV show
     * season, the requested episode, all the episodes of the season or,
     * without a season, the latest episodes.
     */
    private async searchMedia(
        match: AnimeUnityMediaMatch,
        request: SearchRequestDto,
    ): Promise<AnimeUnityReleaseDto[]> {
        if (match.media.type === 'movie') {
            return this.searchMovie(match);
        }

        const total = this.getEpisodesCount(match.anime);

        if (total === 0) {
            this.logger.debug(`No episodes found for ${match.anime.title}`);
            return [];
        }

        const absoluteEpisode = request.absoluteEpisodeNumber;

        if (absoluteEpisode !== undefined) {
            // By title: the episodes of the site keep their absolute numbers.
            const episodes = (
                await this.getEpisodes(
                    match.anime,
                    absoluteEpisode,
                    absoluteEpisode,
                )
            ).filter(
                (episode) =>
                    episode.seq_number_start <= absoluteEpisode &&
                    absoluteEpisode <= episode.seq_number_end,
            );

            return (
                await Promise.all(
                    episodes.map((episode) =>
                        this.searchEpisode(match, episode, episode.videos, {
                            episode: absoluteEpisode,
                        }),
                    ),
                )
            ).flat();
        }

        const episodeNumber = request.episodeNumber;

        let episodes: AnimeUnityEpisodeDto[];

        if (request.seasonNumber === undefined) {
            episodes = (
                await this.getEpisodes(
                    match.anime,
                    Math.max(1, total - this.browseEpisodesPerSeries + 1),
                    total,
                )
            ).slice(-this.browseEpisodesPerSeries);
        } else if (episodeNumber === undefined) {
            episodes = await this.getEpisodes(match.anime, 1, total);
        } else {
            episodes = (
                await this.getEpisodes(
                    match.anime,
                    episodeNumber,
                    episodeNumber,
                )
            ).filter(
                (episode) =>
                    episode.seq_number_start <= episodeNumber &&
                    episodeNumber <= episode.seq_number_end,
            );
        }

        return (
            await Promise.all(
                episodes.map((episode) =>
                    this.searchEpisode(match, episode, episode.videos),
                ),
            )
        ).flat();
    }

    /**
     * Number of episodes of an anime: of its language with the most.
     */
    private getEpisodesCount(anime: AnimeUnityAnimeDto): number {
        return Math.max(
            0,
            ...(anime.variants ?? []).map(
                (variant) => variant.episodes_count ?? 0,
            ),
        );
    }

    /**
     * Get the episodes of an anime in the given range of positions
     * (1-based), from the pages that contain it, sorted by number.
     * More episodes than the range may be returned.
     *
     * The range can also be of episode numbers, which drift from the
     * positions (`.5` episodes, numbering not from 1): the previous or the
     * next pages are loaded too, until the episodes cover the range.
     */
    private async getEpisodes(
        anime: AnimeUnityAnimeDto,
        from: number,
        to: number,
    ): Promise<AnimeUnityEpisodeDto[]> {
        // The episodes are numbered from 1 (e.g. not `ep=0`).
        from = Math.max(1, from);

        if (to < from) {
            return [];
        }

        const pageStarts: number[] = [];

        // Whole pages, to share the cache between the searches.
        for (
            let start =
                Math.floor((from - 1) / EPISODES_PAGE_SIZE) *
                    EPISODES_PAGE_SIZE +
                1;
            start <= to;
            start += EPISODES_PAGE_SIZE
        ) {
            pageStarts.push(start);
        }

        const getPage = (start: number) =>
            this.cache.get(
                this.cacheKey('episodes', anime.id, start),
                this.cacheTtl.season,
                () => this.client.getEpisodes(anime.id, start),
            );

        try {
            const pages = await Promise.all(pageStarts.map(getPage));
            let episodes = pages.flatMap((page) => page.episodes ?? []);

            let first = pageStarts[0];
            let last = pageStarts.at(-1)!;
            const total = pages[0]?.total ?? 0;

            for (;;) {
                const numbers = episodes.flatMap((episode) => [
                    episode.seq_number_start,
                    episode.seq_number_end,
                ]);

                if (
                    numbers.length > 0 &&
                    Math.max(...numbers) < to &&
                    last + EPISODES_PAGE_SIZE <= total
                ) {
                    last += EPISODES_PAGE_SIZE;
                    episodes = [
                        ...episodes,
                        ...((await getPage(last)).episodes ?? []),
                    ];
                } else if (
                    numbers.length > 0 &&
                    Math.min(...numbers) > from &&
                    first > 1
                ) {
                    first -= EPISODES_PAGE_SIZE;
                    episodes = [
                        ...((await getPage(first)).episodes ?? []),
                        ...episodes,
                    ];
                } else if (numbers.length === 0 && total > 0 && first > total) {
                    // Past the last page (empty): the numbers drifted past
                    // the positions, start again from the last page.
                    first = last =
                        Math.floor((total - 1) / EPISODES_PAGE_SIZE) *
                            EPISODES_PAGE_SIZE +
                        1;
                    episodes = (await getPage(first)).episodes ?? [];
                } else {
                    break;
                }
            }

            return episodes.toSorted(
                (a, b) => a.seq_number_start - b.seq_number_start,
            );
        } catch (error) {
            this.logger.warn(
                `Could not fetch the episodes ${from}-${to} of ${anime.title}: ${String(error)}`,
            );
            return [];
        }
    }

    /**
     * Get the releases of the first episode of a movie, one per language
     * and quality. Errors are logged, so that one movie doesn't fail the
     * whole search.
     */
    private async searchMovie(
        match: AnimeUnityMediaMatch,
    ): Promise<AnimeUnityReleaseDto[]> {
        const [episode] = await this.getEpisodes(match.anime, 1, 1);

        if (!episode) {
            this.logger.debug(`No video found for ${match.anime.title}`);
            return [];
        }

        return this.searchEpisode(match, episode, episode.videos);
    }

    /**
     * Get the releases of the given videos of an episode (or movie), one per
     * language and quality. Errors are logged, so that one episode doesn't
     * fail the whole search.
     *
     * @param showEpisode The season and episode of a mapped TV show, or the
     * absolute episode alone: otherwise the episode keeps its number, in
     * the season of the match.
     */
    private async searchEpisode(
        match: AnimeUnityMediaMatch,
        episode: Pick<AnimeUnityEpisodeDto, 'id' | 'number'>,
        videos: AnimeUnityVideoDto[],
        showEpisode?: ReleaseEpisodeDto,
    ): Promise<AnimeUnityReleaseDto[]> {
        const isMovie = match.media.type === 'movie';

        // Numbered by the site: a half episode (`12.5`, a recap) has no
        // number Sonarr can parse, or is read as another episode.
        if (
            !isMovie &&
            !showEpisode &&
            /^\d+\.\d+$/.test(String(episode.number ?? '').trim())
        ) {
            this.logger.debug(
                `Skipping episode ${episode.number} of ${match.anime.title}: a half episode`,
            );
            return [];
        }

        try {
            const downloads = await this.cache.get(
                this.cacheKey('downloads', episode.id),
                this.cacheTtl.episode,
                () => this.client.getEpisodeDownloads(episode.id),
                // A new episode may be listed before its videos are ready,
                // in some languages only (e.g. the Italian dub later): the
                // cached downloads without a requested video, or its
                // renditions, are reloaded: the other videos don't matter.
                (downloads) =>
                    downloads.length > 0 &&
                    videos.every(
                        (video) =>
                            (downloads.find(
                                (download) => download.id === video.id,
                            )?.renditions.length ?? 0) > 0,
                    ),
            );

            // The episodes have no date: they are published when found.
            const publishedAt = new Date();

            // The hidden videos (`is_hidden`) are listed and played by the
            // site like the others: e.g. the Italian dubs after the first episode.
            return videos.flatMap((video) => {
                const renditions =
                    downloads.find((download) => download.id === video.id)
                        ?.renditions ?? [];

                return renditions.map((rendition): AnimeUnityReleaseDto => ({
                    type: isMovie ? 'movie' : 'episode',

                    // By video: an episode can have more in a language.
                    id: `${match.anime.id}:${episode.id}:${video.id}:${video.language}`,
                    animeId: match.anime.id,
                    animeSlug: match.anime.slug,
                    videoId: video.id,

                    mediaTitle: match.media.canonicalTitle,
                    year: match.media.year,
                    tvdbId: match.media.tvdbId,
                    tmdbId: match.media.tmdbId,

                    seasonNumber: isMovie
                        ? undefined
                        : showEpisode
                          ? showEpisode.season
                          : match.seasonNumber,
                    episodeNumber: isMovie
                        ? undefined
                        : showEpisode
                          ? String(showEpisode.episode)
                          : episode.number,

                    language: video.language,

                    quality: `${rendition.quality}p`,
                    size: rendition.size * 1024,

                    publishedAt,
                }));
            });
        } catch (error) {
            this.logger.warn(
                `Could not fetch the downloads of episode ${episode.number} of ${match.anime.title}: ${String(error)}`,
            );
            return [];
        }
    }

    /**
     * Get the releases of the latest episodes of a media type, or of every
     * type, for the RSS feed (a search without query).
     */
    private async browse(
        type: SearchMediaType | undefined,
        numbering: EpisodeNumbering,
    ): Promise<AnimeUnityReleaseDto[]> {
        let videos: AnimeUnityLatestVideoDto[];

        try {
            videos = await this.cache.get(
                this.cacheKey('latest'),
                this.cacheTtl.latest,
                () => this.client.getLatestEpisodes(),
            );
        } catch (error) {
            this.logger.warn(
                `Could not fetch the latest episodes of AnimeUnity: ${String(error)}`,
            );
            return [];
        }

        // The latest episodes of each anime, the anime with the newest first.
        const episodesByAnime = new Map<
            number,
            {
                anime: AnimeUnityAnimeDto;
                episodes: Map<number, AnimeUnityLatestVideoDto[]>;
            }
        >();

        for (const video of videos) {
            const anime = video.episode.anime;

            if (!this.isOfType(anime, type)) {
                continue;
            }

            let entry = episodesByAnime.get(anime.id);

            if (!entry) {
                entry = { anime, episodes: new Map() };
                episodesByAnime.set(anime.id, entry);
            }

            const episodeVideos = entry.episodes.get(video.episode.id) ?? [];
            entry.episodes.set(video.episode.id, [...episodeVideos, video]);
        }

        const entries = [...episodesByAnime.values()];
        const series = entries
            .filter((entry) => entry.anime.type !== 'movie')
            .slice(0, this.browseSeriesLimit);
        const movies = entries
            .filter((entry) => entry.anime.type === 'movie')
            .slice(0, this.browseMoviesLimit);

        this.logger.debug(
            `Browsing the latest episodes of ${series.length} anime and ${movies.length} movies: ${[...series, ...movies].map((entry) => entry.anime.title).join(', ')}`,
        );

        return (
            await Promise.all(
                [...series, ...movies].map(async ({ anime, episodes }) => {
                    const match = await this.toBrowseMatch(anime, numbering);

                    return Promise.all(
                        [...episodes.values()]
                            .slice(0, this.browseEpisodesPerSeries)
                            .map((episodeVideos) => {
                                const episode = episodeVideos[0].episode;
                                const showEpisode =
                                    match.mapping &&
                                    toReleaseEpisode(
                                        match.mapping,
                                        episode.seq_number_start,
                                    );

                                // Not in the TV show, as in the searches.
                                if (match.mapping && !showEpisode) {
                                    return [];
                                }

                                return this.searchEpisode(
                                    match,
                                    episode,
                                    episodeVideos,
                                    showEpisode,
                                );
                            }),
                    );
                }),
            )
        ).flat(2);
    }

    /**
     * Read an anime of the latest episodes as a media: a TV show mapped to
     * its seasons, as in the searches, or else by its title alone.
     * The title is still read from the anime: the site has no title of the
     * whole TV show.
     */
    private async toBrowseMatch(
        anime: AnimeUnityAnimeDto,
        numbering: EpisodeNumbering,
    ): Promise<AnimeUnityMediaMatch> {
        if (
            anime.type === 'movie' ||
            !(await this.animeMapping.isAvailable())
        ) {
            return this.toTitleSeason(anime);
        }

        const mapping = await this.getMapping(anime, numbering);
        const mapped =
            mapping && this.toMappedSeason(anime, mapping, numbering);
        const candidates = this.getMediaCandidates(anime);
        const season = candidates.at(-1)!;
        // The sequel title only if the TV show has that season: `Kaiju
        // No. 8` is the first season, not `Kaiju No.` season 8.
        const titled =
            season.seasonNumber !== undefined &&
            season.seasonNumber !== 1 &&
            mapping &&
            !hasShowSeason(mapping, season.seasonNumber)
                ? candidates[0]
                : season;

        if (mapped) {
            return {
                anime,
                mapping,
                media: {
                    ...titled.media,
                    tvdbId: mapped.media.tvdbId,
                    tmdbId: mapped.media.tmdbId,
                },
            };
        }

        // Without the IDs of the TV show, its seasons still tell a sequel
        // title, when the mapping has them.
        return mapping &&
            (mapping.season !== undefined || mapping.episodeRanges.length > 0)
            ? titled
            : this.toTitleSeason(anime);
    }

    public validateDownloadRef(data: AnimeUnityDownloadRefDataDto) {
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
            return false;
        }

        const downloadRef = plainToInstance(AnimeUnityDownloadRefDataDto, data);

        return validateSync(downloadRef, { whitelist: true }).length === 0;
    }

    /**
     * Resolve a download reference to the HLS stream of its video
     * in the chosen quality. Never cached: the stream URLs are signed
     * and expire.
     */
    public async resolveDownload(
        downloadRefData: AnimeUnityDownloadRefDataDto,
        signal?: AbortSignal,
    ): Promise<HlsStreamDto | undefined> {
        this.logger.debug(
            `Resolving download for AnimeUnity with DownloadRef=${JSON.stringify(downloadRefData)}`,
        );

        const embedUrl = await this.client.getEmbedUrl(
            downloadRefData.animeId,
            downloadRefData.animeSlug,
            downloadRefData.videoId,
            signal,
        );

        if (!this.vixcloudExtractor.canHandle(embedUrl)) {
            throw new Error(
                `Unsupported streaming server for AnimeId=${downloadRefData.animeId}, VideoId=${downloadRefData.videoId}: ${embedUrl}`,
            );
        }

        const hlsStreams = await this.vixcloudExtractor.extract(embedUrl, {
            referer: this.referer,
            signal,
        });

        const matchingStream = this.findStream(
            hlsStreams,
            downloadRefData.quality,
        );

        if (!matchingStream) {
            this.logger.error(
                `No matching HLS stream found for AnimeUnity with DownloadRef=${JSON.stringify(downloadRefData)}, available qualities: ${hlsStreams.map((stream) => stream.quality).join(', ')}`,
            );
            return;
        }

        // The audio is inside the video, and its playlist doesn't declare it.
        return {
            ...matchingStream,
            muxedAudioLanguage: matchingStream.audioTracks?.length
                ? undefined
                : toLanguageCode(downloadRefData.language),
        };
    }

    /**
     * Find the HLS stream of a quality of the site's downloads: the one of
     * that height or else the nearest, as the stream can be a bit shorter
     * (e.g. `1036p` for a `1080p` download not in 16:9).
     */
    private findStream(
        streams: HlsStreamDto[],
        quality: string | undefined,
    ): HlsStreamDto | undefined {
        const height = parseInt(quality ?? '', 10);
        const heights = streams.map((stream) =>
            parseInt(stream.quality ?? '', 10),
        );

        if (Number.isNaN(height)) {
            return streams.find((stream) => stream.quality === quality);
        }

        let nearest: number | undefined;

        for (const [index, streamHeight] of heights.entries()) {
            if (
                !Number.isNaN(streamHeight) &&
                (nearest === undefined ||
                    Math.abs(streamHeight - height) <
                        Math.abs(heights[nearest] - height))
            ) {
                nearest = index;
            }
        }

        return nearest === undefined ? undefined : streams[nearest];
    }

    /**
     * Key of a cached response of the site, e.g. `anime-unity:episodes:4851:1`.
     */
    private cacheKey(kind: string, ...parts: Array<string | number>): string {
        return [this.id, kind, ...parts].join(':');
    }
}
