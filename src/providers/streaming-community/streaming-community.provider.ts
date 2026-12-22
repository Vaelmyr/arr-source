import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectMapper } from '@automapper/nestjs';
import type { Mapper } from '@automapper/core';
import { BaseProvider } from '../base.provider.js';
import { StreamingCommunityClient } from './streaming-community.client.js';
import { ProviderMediaDto, ProviderReleaseDto } from '../providers.types.js';
import {
    StreamingCommunityMediaDto,
    StreamingCommunityReleaseDto,
    StreamingCommunityDownloadRefDto,
    StreamingCommunitySeasonDto,
    StreamingCommunityEpisodeDto,
    StreamingCommunityDownloadRefDataDto,
} from './streaming-community.types.js';
import {
    SearchMediaType,
    type SearchRequestDto,
} from '../../search/search.types.js';
import { VixcloudExtractor } from '../../extractors/vixcloud/vixcloud.extractor.js';
import { HlsStreamDto } from '../../extractors/extractors.types.js';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { buildEpisodeTag } from '../providers.utils.js';
import { CacheService } from '../../cache/cache.service.js';

/**
 * Search results whose title page (IDs and original name) is loaded to
 * match them, one request each: by ID, or by name when no result matches.
 * The right one is usually on top.
 */
const MAX_TITLE_PAGE_CANDIDATES = 5;

@Injectable()
export class StreamingCommunityProvider extends BaseProvider {
    private readonly logger = new Logger(StreamingCommunityProvider.name);

    readonly id = 'streaming-community';
    readonly name = 'Streaming Community';

    readonly capabilities = {
        movies: true,
        tvShows: true,
        // On the site anime are TV shows (and movies) like the others.
        anime: true,
    };

    /** Sent to VixCloud, which only serves its embeds to the embedding site. */
    private readonly referer: string;

    /** Language of the streams without separate audio tracks. */
    private readonly audioLanguage: string;

    /**
     * TV shows and episodes per TV show included in a browse (RSS) search.
     * The episodes per TV show also limit the searches without a season.
     */
    private readonly browseSeriesLimit: number;
    private readonly browseEpisodesPerSeries: number;

    /** Movies added last included in a browse (RSS) search. */
    private readonly browseMoviesLimit: number;

    /** Locale of the pages: part of the cache keys, as it changes the titles. */
    private readonly locale: string;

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
        private readonly client: StreamingCommunityClient,
        private readonly vixcloudExtractor: VixcloudExtractor,
        private readonly cache: CacheService,
        config: ConfigService,
    ) {
        super();

        const baseUrl = config.getOrThrow<string>('STREAMING_COMMUNITY_URL');
        this.referer = `${new URL(baseUrl).origin}/`;
        this.audioLanguage = config.getOrThrow<string>(
            'STREAMING_COMMUNITY_AUDIO_LANGUAGE',
        );
        this.locale = config.getOrThrow<string>('STREAMING_COMMUNITY_LOCALE');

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
    ): Promise<Array<ProviderReleaseDto<StreamingCommunityDownloadRefDto>>> {
        this.logger.debug(
            `Searching on StreamingCommunity for Type=${request.type}, Query=${request.query}, Year=${request.year}, Season=${request.seasonNumber}, Episode=${request.episodeNumber}, Browse=${request.isBrowse === true}`,
        );

        const releases = request.isBrowse
            ? await this.browse(request.type)
            : await this.searchByQuery(request);

        const output: Array<
            ProviderReleaseDto<StreamingCommunityDownloadRefDto>
        > = this.mapper.mapArray(
            releases,
            StreamingCommunityReleaseDto,
            ProviderReleaseDto,
        );

        this.logger.debug(
            `Mapped ${output.length} releases for Query=${request.query}, Season=${request.seasonNumber}, Episode=${request.episodeNumber}`,
            JSON.stringify(output, null, 2),
        );

        return output;
    }

    /**
     * Get the releases of the media matching the search request,
     * searching the site by query and by the titles resolved from the IDs.
     */
    private async searchByQuery(
        request: SearchRequestDto,
    ): Promise<StreamingCommunityReleaseDto[]> {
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
                        async () => (await this.client.search(query)).data,
                    );
                } catch (error) {
                    this.logger.warn(
                        `Could not search '${query}' on StreamingCommunity: ${String(error)}`,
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

        // Only the media of the requested type (of any type in a generic
        // search): a movie with the title of the show isn't a match.
        const type =
            request.type === undefined
                ? undefined
                : request.type === SearchMediaType.MOVIE
                  ? 'movie'
                  : 'tv';

        let media = this.mapper
            .mapArray(results, StreamingCommunityMediaDto, ProviderMediaDto)
            .filter((item) => type === undefined || item.type === type);

        // Search results have no IDs and only the localized name, while
        // Sonarr/Radarr search by the original one: to match by ID, or by
        // name when no result matches, load the title page of the first
        // candidates.
        if (
            this.hasIds(request) ||
            !media.some((item) => this.matches(item, request))
        ) {
            media = await this.withTitleDetails(
                media.slice(0, MAX_TITLE_PAGE_CANDIDATES),
            );
        }

        media = media.filter((item) => this.matches(item, request));

        this.logger.debug(
            `Found ${media.length} matching media on StreamingCommunity for Queries=${queries.join(' | ')}, Season=${request.seasonNumber}, Episode=${request.episodeNumber}`,
        );

        return (
            await Promise.all(
                media.map((item) => this.searchMedia(item, request)),
            )
        ).flat();
    }

    private hasIds(request: SearchRequestDto): boolean {
        return (
            request.tmdbId !== undefined ||
            request.imdbId !== undefined ||
            request.tvdbId !== undefined
        );
    }

    /**
     * Complete the given media with the details of their title page
     * (IDs and original name). A media whose page can't be loaded is kept
     * as it is, and will be matched by title.
     */
    private async withTitleDetails(
        media: ProviderMediaDto[],
    ): Promise<ProviderMediaDto[]> {
        return Promise.all(
            media.map(async (item) => {
                try {
                    return this.mapper.map(
                        await this.getTitle(item.id),
                        StreamingCommunityMediaDto,
                        ProviderMediaDto,
                    );
                } catch (error) {
                    this.logger.warn(
                        `Could not load the title page of ${item.canonicalTitle}: ${String(error)}`,
                    );
                    return item;
                }
            }),
        );
    }

    /** Get the title page of a media. */
    private getTitle(mediaId: string): Promise<StreamingCommunityMediaDto> {
        return this.cache.get(
            this.cacheKey('title', mediaId),
            this.cacheTtl.title,
            () => this.client.getTitle(mediaId),
        );
    }

    /**
     * Get the latest releases of a media type, or of every type,
     * for the RSS feed (a search without query).
     */
    private async browse(
        type: SearchMediaType | undefined,
    ): Promise<StreamingCommunityReleaseDto[]> {
        switch (type) {
            case SearchMediaType.MOVIE:
                return this.browseMovies();

            case SearchMediaType.TV:
                return this.browseTvShows();

            default:
                return (
                    await Promise.all([
                        this.browseTvShows(),
                        this.browseMovies(),
                    ])
                ).flat();
        }
    }

    /**
     * Get the releases of the movies added last.
     */
    private async browseMovies(): Promise<StreamingCommunityReleaseDto[]> {
        const movies = (
            await this.cache.get(
                this.cacheKey('latest', 'movie'),
                this.cacheTtl.latest,
                () => this.client.getArchive('movie', 'created_at'),
            )
        )
            .filter((movie) => movie.type === 'movie')
            .slice(0, this.browseMoviesLimit);

        this.logger.debug(
            `Browsing the ${movies.length} movies added last: ${movies.map((movie) => movie.name).join(', ')}`,
        );

        return (
            await Promise.all(
                movies.map((movie) =>
                    this.searchMovie(
                        this.mapper.map(
                            movie,
                            StreamingCommunityMediaDto,
                            ProviderMediaDto,
                        ),
                    ),
                ),
            )
        ).flat();
    }

    /**
     * Get the last episodes of the TV shows that aired most recently.
     */
    private async browseTvShows(): Promise<StreamingCommunityReleaseDto[]> {
        const tvShows = (
            await this.cache.get(
                this.cacheKey('latest', 'tv'),
                this.cacheTtl.latest,
                () => this.client.getArchive('tv', 'last_air_date'),
            )
        )
            .filter(
                (tvShow) =>
                    tvShow.type === 'tv' && (tvShow.seasons_count ?? 0) > 0,
            )
            .slice(0, this.browseSeriesLimit);

        this.logger.debug(
            `Browsing the latest episodes of ${tvShows.length} recently aired TV shows: ${tvShows.map((tvShow) => tvShow.name).join(', ')}`,
        );

        return (
            await Promise.all(
                tvShows.map((tvShow) =>
                    this.searchSeason(
                        this.mapper.map(
                            tvShow,
                            StreamingCommunityMediaDto,
                            ProviderMediaDto,
                        ),
                        tvShow.seasons_count!,
                        (episodes) =>
                            episodes.slice(-this.browseEpisodesPerSeries),
                    ),
                ),
            )
        ).flat();
    }

    /**
     * Get the releases of a matching media: the movie or, for a TV show,
     * the requested episode, all the episodes of the requested season or,
     * without a season, the latest episodes.
     */
    private async searchMedia(
        item: ProviderMediaDto,
        request: SearchRequestDto,
    ): Promise<StreamingCommunityReleaseDto[]> {
        if (item.type === 'movie') {
            return this.searchMovie(item);
        }

        // Absolute anime episodes (Sonarr): the site numbers by season.
        if (item.type !== 'tv' || request.absoluteEpisodeNumber !== undefined) {
            return [];
        }

        if (request.seasonNumber === undefined) {
            return this.searchLatestEpisodes(item);
        }

        return this.searchSeason(item, request.seasonNumber, (episodes) =>
            request.episodeNumber
                ? episodes.filter(
                      (episode) =>
                          Number(episode.number) === request.episodeNumber,
                  )
                : episodes,
        );
    }

    /**
     * Get the releases of the latest episodes of a TV show, as in the RSS
     * feed, for the searches without a season (e.g. by title only): all the
     * episodes would take a request each.
     */
    private async searchLatestEpisodes(
        item: ProviderMediaDto,
    ): Promise<StreamingCommunityReleaseDto[]> {
        let seasonsCount: number | undefined;

        try {
            // Search results have no season count: it is in the title page.
            seasonsCount = (await this.getTitle(item.id)).seasons_count;
        } catch (error) {
            this.logger.warn(
                `Could not load the title page of ${item.canonicalTitle}: ${String(error)}`,
            );
            return [];
        }

        if (!seasonsCount || seasonsCount < 1) {
            this.logger.debug(`No seasons found for ${item.canonicalTitle}`);
            return [];
        }

        return this.searchSeason(item, seasonsCount, (episodes) =>
            episodes.slice(-this.browseEpisodesPerSeries),
        );
    }

    /**
     * Get the releases of some episodes of a season.
     *
     * @param selectEpisodes Picks the episodes to resolve, from all the
     * episodes of the season sorted by number.
     */
    private async searchSeason(
        item: ProviderMediaDto,
        seasonNumber: number,
        selectEpisodes: (
            episodes: StreamingCommunityEpisodeDto[],
        ) => StreamingCommunityEpisodeDto[],
    ): Promise<StreamingCommunityReleaseDto[]> {
        let season: StreamingCommunitySeasonDto;

        try {
            season = await this.cache.get(
                this.cacheKey('season', item.id, seasonNumber),
                this.cacheTtl.season,
                () => this.client.getSeason(item.id, seasonNumber),
            );
        } catch (error) {
            this.logger.warn(
                `Could not fetch season ${seasonNumber} for ${item.canonicalTitle}: ${String(error)}`,
            );
            return [];
        }

        if (!season || !Array.isArray(season.episodes)) {
            this.logger.warn(
                `Invalid season response for ${item.canonicalTitle}, season ${seasonNumber}`,
            );
            return [];
        }

        this.logger.debug(
            `Fetched season details for TV Show=${item.canonicalTitle}, Season=${season.number}`,
        );

        const episodes = selectEpisodes(
            season.episodes.toSorted(
                (a, b) => Number(a.number) - Number(b.number),
            ),
        );

        if (episodes.length === 0) {
            this.logger.warn(
                `No episodes found for TV Show=${item.canonicalTitle}, Season=${season.number}`,
            );
            return [];
        }

        return (
            await Promise.all(
                episodes.map((episode) =>
                    this.searchEpisode(item, season, episode),
                ),
            )
        ).flat();
    }

    /**
     * Get the releases of an episode, one per available quality.
     * Errors are logged, so that one episode doesn't fail the whole search.
     */
    private async searchEpisode(
        item: ProviderMediaDto,
        season: StreamingCommunitySeasonDto,
        episode: StreamingCommunityEpisodeDto,
    ): Promise<StreamingCommunityReleaseDto[]> {
        try {
            // Only the qualities and tracks matter here: the URLs of the
            // streams expire, but downloads resolve fresh ones.
            const hlsStreams = await this.cache.get(
                this.cacheKey('episode', item.id, episode.id),
                this.cacheTtl.episode,
                () => this.extractStreams(item.id, episode.id),
            );

            const publishedAt = new Date(
                episode.uploaded_at ??
                    episode.updated_at ??
                    episode.created_at ??
                    Date.now(),
            );

            return hlsStreams.map((stream): StreamingCommunityReleaseDto => ({
                type: 'episode',

                id: `${item.id}:${season.id}:${episode.id}`,
                titleId: item.id,
                episodeId: episode.id,

                mediaTitle: item.canonicalTitle,
                episodeTitle:
                    episode.name ??
                    [
                        season.name,
                        buildEpisodeTag(season.number, episode.number),
                    ]
                        .filter(Boolean)
                        .join('.'),

                seasonNumber: season.number,
                episodeNumber: episode.number,

                quality: stream.quality,
                size: this.estimateSize(episode.duration, stream.bandwidth),

                publishedAt: Number.isFinite(publishedAt.getTime())
                    ? publishedAt
                    : new Date(),

                streamUrl: stream.url,
                audioTracks: stream.audioTracks,
                subtitleTracks: stream.subtitleTracks,
                muxedAudioLanguage: stream.muxedAudioLanguage,
            }));
        } catch (error) {
            this.logger.warn(
                `Could not fetch episode ${episode.number} for ${item.canonicalTitle}: ${String(error)}`,
            );
            return [];
        }
    }

    /**
     * Get the releases of a movie, one per available quality.
     * Errors are logged, so that one movie doesn't fail the whole search.
     */
    private async searchMovie(
        item: ProviderMediaDto,
    ): Promise<StreamingCommunityReleaseDto[]> {
        try {
            // The search results have no IDs and runtime: they are in the title page.
            const title = await this.getTitle(item.id);

            // Only the qualities and tracks matter here: the URLs of the
            // streams expire, but downloads resolve fresh ones.
            const hlsStreams = await this.cache.get(
                this.cacheKey('movie', item.id),
                this.cacheTtl.episode,
                () => this.extractStreams(item.id),
            );

            const media = this.mapper.map(
                title,
                StreamingCommunityMediaDto,
                ProviderMediaDto,
            );

            const publishedAt = new Date(
                title.uploaded_at ??
                    title.updated_at ??
                    title.created_at ??
                    Date.now(),
            );

            return hlsStreams.map((stream): StreamingCommunityReleaseDto => ({
                type: 'movie',

                id: item.id,
                titleId: item.id,

                mediaTitle: media.canonicalTitle,
                year: media.year,
                tmdbId: media.tmdbId,
                imdbId: media.imdbId,

                quality: stream.quality,
                size: this.estimateSize(
                    title.runtime ?? undefined,
                    stream.bandwidth,
                ),

                publishedAt: Number.isFinite(publishedAt.getTime())
                    ? publishedAt
                    : new Date(),

                streamUrl: stream.url,
                audioTracks: stream.audioTracks,
                subtitleTracks: stream.subtitleTracks,
                muxedAudioLanguage: stream.muxedAudioLanguage,
            }));
        } catch (error) {
            this.logger.warn(
                `Could not fetch the movie ${item.canonicalTitle}: ${String(error)}`,
            );
            return [];
        }
    }

    /**
     * Estimate the size of a release, in bytes, from the duration of the
     * episode or movie (in minutes) and the bandwidth of the stream (in bits per
     * second), which includes its audio. The size is unknown before
     * downloading, but clients filter the releases by size.
     */
    private estimateSize(
        durationMinutes: number | undefined,
        bandwidth: number | undefined,
    ): number | undefined {
        if (
            !durationMinutes ||
            !bandwidth ||
            !Number.isFinite(durationMinutes) ||
            !Number.isFinite(bandwidth) ||
            durationMinutes <= 0 ||
            bandwidth <= 0
        ) {
            return undefined;
        }

        return Math.round((durationMinutes * 60 * bandwidth) / 8);
    }

    /**
     * Resolve a download reference to an actual HLS stream URL.
     */
    public validateDownloadRef(data: StreamingCommunityDownloadRefDataDto) {
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
            return false;
        }

        const downloadRef = plainToInstance(
            StreamingCommunityDownloadRefDataDto,
            data,
        );

        return validateSync(downloadRef, { whitelist: true }).length === 0;
    }

    public async resolveDownload(
        downloadRefData: StreamingCommunityDownloadRefDataDto,
        signal?: AbortSignal,
    ): Promise<HlsStreamDto | undefined> {
        this.logger.debug(
            `Resolving download for StreamingCommunity with DownloadRef=${JSON.stringify(downloadRefData)}`,
        );

        // Never cached: the stream URLs are signed and expire.
        const hlsStreams = await this.extractStreams(
            downloadRefData.titleId,
            downloadRefData.type === 'episode'
                ? downloadRefData.episodeId
                : undefined,
            signal,
        );

        const matchingStream = hlsStreams.find(
            (stream) => stream.quality === downloadRefData.quality,
        );

        if (!matchingStream) {
            this.logger.error(
                `No matching HLS stream found for StreamingCommunity with DownloadRef=${JSON.stringify(downloadRefData)} and Quality=${downloadRefData.quality}`,
            );
            return;
        }

        this.logger.debug(
            `Found matching HLS stream for StreamingCommunity with DownloadRef=${JSON.stringify(downloadRefData)} and Quality=${downloadRefData.quality}`,
            JSON.stringify(matchingStream, null, 2),
        );

        return matchingStream;
    }

    /**
     * Get the HLS streams of a movie or, with `episodeId`, of an episode
     * (one per quality) from its video server, with the audio language of the streams without audio tracks.
     *
     * @throws An error if the video server isn't supported.
     */
    private async extractStreams(
        titleId: StreamingCommunityDownloadRefDataDto['titleId'],
        episodeId?: StreamingCommunityDownloadRefDataDto['episodeId'],
        signal?: AbortSignal,
    ): Promise<HlsStreamDto[]> {
        const streamingServer = await this.client.getVideoServer(
            titleId,
            episodeId,
            signal,
        );

        if (!this.vixcloudExtractor.canHandle(streamingServer)) {
            throw new Error(
                `Unsupported streaming server for TitleId=${titleId}, EpisodeId=${episodeId}: ${streamingServer}`,
            );
        }

        const hlsStreams = (
            await this.vixcloudExtractor.extract(streamingServer, {
                referer: this.referer,
                language: this.locale,
                signal,
            })
        ).map((stream) => this.withMuxedAudioLanguage(stream));

        this.logger.debug(
            `Extracted HLS streams for TitleId=${titleId}, EpisodeId=${episodeId}`,
            JSON.stringify(hlsStreams, null, 2),
        );

        return hlsStreams;
    }

    /**
     * Key of a cached response of the site, e.g. `streaming-community:it:season:123-slug:2`.
     */
    private cacheKey(kind: string, ...parts: Array<string | number>): string {
        return [this.id, this.locale, kind, ...parts].join(':');
    }

    /**
     * Set the audio language of a stream without separate audio tracks:
     * the audio is inside the video, and its playlist doesn't declare it.
     */
    private withMuxedAudioLanguage(stream: HlsStreamDto): HlsStreamDto {
        if (stream.audioTracks?.length) {
            return stream;
        }

        return {
            ...stream,
            muxedAudioLanguage: this.audioLanguage,
        };
    }

    protected override matchesByTitle(
        media: ProviderMediaDto,
        request: SearchRequestDto,
    ): boolean {
        if (super.matchesByTitle(media, request)) {
            return true;
        }

        return this.matchesByLocalizedSubtitle(media, request);
    }

    private matchesByLocalizedSubtitle(
        media: ProviderMediaDto,
        request: SearchRequestDto,
    ): boolean {
        const normalizedRequestedTitle = this.normalizeTitle(
            request.query ?? '',
        );

        for (const separator of [' - ', ' – ', ' — ']) {
            const index = media.canonicalTitle.indexOf(separator);

            if (index <= 0) {
                continue;
            }

            const baseTitle = media.canonicalTitle.slice(0, index);

            if (this.normalizeTitle(baseTitle) === normalizedRequestedTitle) {
                return true;
            }
        }

        return false;
    }
}
