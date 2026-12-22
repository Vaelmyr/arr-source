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
    fromShowEpisode,
    hasShowSeason,
    toShowEpisode,
} from '../../metadata/anime-mapping.service.js';
import {
    AnimeMappingDto,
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

/** Types of the anime that are TV shows (series of episodes). */
const SERIES_TYPES = new Set(['tv', 'ona']);

/**
 * A sequel title: the site names the later seasons after the first one,
 * with their number (`Frieren: Beyond Journey's End 2`).
 */
const SEQUEL_TITLE = /^(.*\S)\s+(\d{1,2})$/;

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

        const mappedReleases =
            request.type === SearchMediaType.MOVIE
                ? undefined
                : await this.searchMappedSeasons(results, request);

        const matches = results
            .filter((anime) => this.isOfType(anime, request.type))
            // The TV shows already found through the mapping.
            .filter(
                (anime) =>
                    mappedReleases === undefined || anime.type === 'movie',
            )
            .map((anime) => this.matchAnime(anime, request))
            .filter(
                (match): match is AnimeUnityMediaMatch =>
                    match !== undefined &&
                    (request.seasonNumber === undefined ||
                        match.seasonNumber === undefined ||
                        match.seasonNumber === request.seasonNumber),
            );

        this.logger.debug(
            `Found ${matches.length} matching anime on AnimeUnity for Queries=${queries.join(' | ')}, Season=${request.seasonNumber}, Episode=${request.episodeNumber}: ${matches.map((match) => match.anime.title).join(', ')}`,
        );

        return [
            ...(mappedReleases ?? []),
            ...(
                await Promise.all(
                    matches.map((match) => this.searchMedia(match, request)),
                )
            ).flat(),
        ];
    }

    /**
     * Get the releases of the TV show of the search request from the anime
     * mapped to its seasons and episodes (`Attack on Titan: The Final
     * Season Part 2` episode 4 is `Attack on Titan` S04E20).
     * `undefined` when the TV show has no usable mapping, to match the
     * anime by title instead.
     */
    private async searchMappedSeasons(
        results: AnimeUnityAnimeDto[],
        request: SearchRequestDto,
    ): Promise<AnimeUnityReleaseDto[] | undefined> {
        const seasons = await this.getMappedSeasons(
            results.filter((anime) => anime.type !== 'movie'),
            request,
        );

        if (!seasons) {
            return undefined;
        }

        const { seasonNumber, episodeNumber } = request;

        // The title of the TV show, as Sonarr searches it.
        const title =
            request.query?.trim() ||
            request.titles?.[0] ||
            seasons[0].media.canonicalTitle;

        const matches = seasons.map((season): AnimeUnityMediaMatch => ({
            ...season,
            media: {
                ...season.media,
                canonicalTitle: title,
                aliases: [],
            },
        }));

        this.logger.debug(
            `Found ${matches.length} anime of TvdbId=${matches[0].media.tvdbId} on AnimeUnity for Season=${seasonNumber}, Episode=${episodeNumber}: ${matches.map((match) => match.anime.title).join(', ')}`,
        );

        // The episodes to search, with their numbers in the TV show.
        const episodes: Array<{
            match: AnimeUnityMediaMatch;
            episode: AnimeUnityEpisodeDto;
            showEpisode: ShowEpisodeDto;
        }> = [];

        if (seasonNumber !== undefined && episodeNumber !== undefined) {
            const showEpisode = {
                season: seasonNumber,
                episode: episodeNumber,
            };

            for (const match of matches) {
                const number = fromShowEpisode(match.mapping!, showEpisode);

                if (number === undefined) {
                    continue;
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
            }
        } else {
            const selected =
                seasonNumber === undefined
                    ? [this.getLatestSeason(matches)]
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
                    const showEpisode = toShowEpisode(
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

        return (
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
    }

    /**
     * Get the anime of the requested TV show mapped to its seasons:
     * the TV show of the requested TVDB/TMDB ID or, searching by title,
     * of the anime matching the title (e.g. its first season).
     * The IDs of the anime are loaded from their page, for the first
     * results only. `undefined` when none is found.
     */
    private async getMappedSeasons(
        results: AnimeUnityAnimeDto[],
        request: SearchRequestDto,
    ): Promise<AnimeUnityMediaMatch[] | undefined> {
        if (!(await this.animeMapping.isAvailable())) {
            return undefined;
        }

        const candidates = (
            await Promise.all(
                results.slice(0, MAX_MAPPING_CANDIDATES).map(async (anime) => {
                    const mapping = await this.getMapping(
                        anime,

                        request.episodeNumbering,
                    );

                    return mapping
                        ? this.toMappedSeason(anime, mapping)
                        : undefined;
                }),
            )
        ).filter((match) => match !== undefined);

        const tvdbIds = await this.getRequestedTvdbIds(candidates, request);
        const seasons = candidates.filter((match) =>
            tvdbIds.has(match.media.tvdbId!),
        );

        return seasons.length > 0 ? seasons : undefined;
    }

    /**
     * Get the TVDB IDs of the requested TV show: the requested one, the one
     * of the requested TMDB ID, or those of the anime matching the title.
     */
    private async getRequestedTvdbIds(
        candidates: AnimeUnityMediaMatch[],
        request: SearchRequestDto,
    ): Promise<Set<number>> {
        if (request.tvdbId !== undefined) {
            return new Set([request.tvdbId]);
        }

        if (request.tmdbId !== undefined) {
            const tvdbIds = await this.animeMapping.getTvdbIdsByTmdbTvId(
                request.tmdbId,
            );

            if (tvdbIds.length > 0) {
                return new Set(tvdbIds);
            }
        }

        return new Set(
            candidates
                .filter(
                    (match) =>
                        this.matchAnime(match.anime, request) !== undefined,
                )
                .map((match) => match.media.tvdbId!),
        );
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
     * episodes are in absolute numbering (e.g. One Piece).
     */
    private toMappedSeason(
        anime: AnimeUnityAnimeDto,
        mapping: AnimeMappingDto,
    ): AnimeUnityMediaMatch | undefined {
        if (
            mapping.tvdbId === undefined ||
            (mapping.season === undefined &&
                !mapping.absoluteNumbering &&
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
            },
        };
    }

    /**
     * The anime with the latest episode of the TV show, by its last episode.
     */
    private getLatestSeason(
        matches: AnimeUnityMediaMatch[],
    ): AnimeUnityMediaMatch {
        const lastEpisodes = matches.map((match) => {
            const last = toShowEpisode(
                match.mapping!,
                Math.max(1, this.getEpisodesCount(match.anime)),
            );

            return {
                match,
                // The specials last: an unmapped last episode is one past
                // the lists (e.g. the latest of One Piece), not an older one.
                season: last?.season === 0 ? -2 : (last?.season ?? -1),
                episode: last?.episode ?? -1,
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
     * to match (browse): a sequel title is a later season.
     */
    private toSeason(anime: AnimeUnityAnimeDto): AnimeUnityMediaMatch {
        const candidates = this.getMediaCandidates(anime);

        return candidates.at(-1)!;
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
     */
    private async getEpisodes(
        anime: AnimeUnityAnimeDto,
        from: number,
        to: number,
    ): Promise<AnimeUnityEpisodeDto[]> {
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

        try {
            const pages = await Promise.all(
                pageStarts.map((start) =>
                    this.cache.get(
                        this.cacheKey('episodes', anime.id, start),
                        this.cacheTtl.season,
                        () => this.client.getEpisodes(anime.id, start),
                    ),
                ),
            );

            return pages
                .flatMap((page) => page.episodes ?? [])
                .toSorted((a, b) => a.seq_number_start - b.seq_number_start);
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
     * @param showEpisode The season and episode of a mapped TV show:
     * otherwise the episode keeps its number, in the season of the match.
     */
    private async searchEpisode(
        match: AnimeUnityMediaMatch,
        episode: Pick<AnimeUnityEpisodeDto, 'id' | 'number'>,
        videos: AnimeUnityVideoDto[],
        showEpisode?: ShowEpisodeDto,
    ): Promise<AnimeUnityReleaseDto[]> {
        const isMovie = match.media.type === 'movie';

        try {
            const downloads = await this.cache.get(
                this.cacheKey('downloads', episode.id),
                this.cacheTtl.episode,
                () => this.client.getEpisodeDownloads(episode.id),
                // A new episode may be listed before its videos are ready.
                (downloads) =>
                    downloads.some(
                        (download) => download.renditions.length > 0,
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

                    id: `${match.anime.id}:${episode.id}:${video.language}`,
                    animeId: match.anime.id,
                    animeSlug: match.anime.slug,
                    videoId: video.id,

                    mediaTitle: match.media.canonicalTitle,
                    year: match.media.year,
                    tvdbId: match.media.tvdbId,

                    seasonNumber: isMovie
                        ? undefined
                        : (showEpisode?.season ?? match.seasonNumber),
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
                                    toShowEpisode(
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
        const season = this.toSeason(anime);

        if (
            anime.type === 'movie' ||
            !(await this.animeMapping.isAvailable())
        ) {
            return season;
        }

        const mapping = await this.getMapping(anime, numbering);
        const mapped = mapping && this.toMappedSeason(anime, mapping);

        return mapped
            ? {
                  anime,
                  mapping,
                  media: { ...season.media, tvdbId: mapped.media.tvdbId },
              }
            : season;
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

        const matchingStream = hlsStreams.find(
            (stream) => stream.quality === downloadRefData.quality,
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
     * Key of a cached response of the site, e.g. `anime-unity:episodes:4851:1`.
     */
    private cacheKey(kind: string, ...parts: Array<string | number>): string {
        return [this.id, kind, ...parts].join(':');
    }
}
