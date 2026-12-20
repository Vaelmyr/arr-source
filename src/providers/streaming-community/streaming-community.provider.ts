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
import { createLimiter, type Limiter } from '../../common/concurrency.utils.js';
import {
    SearchMediaType,
    type SearchRequestDto,
} from '../../search/search.types.js';
import { VixcloudExtractor } from '../../extractors/vixcloud/vixcloud.extractor.js';
import { HlsStreamDto } from '../../extractors/extractors.types.js';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { buildEpisodeTag } from '../providers.utils.js';

/**
 * Search results to check by ID (one title page each) in a search by ID.
 * The searched titles come from TMDB, so the right one is usually on top.
 */
const MAX_ID_MATCH_CANDIDATES = 5;

@Injectable()
export class StreamingCommunityProvider extends BaseProvider {
    private readonly logger = new Logger(StreamingCommunityProvider.name);

    readonly id = 'streaming-community';
    readonly name = 'Streaming Community';

    readonly capabilities = {
        movies: false,
        tvShows: true,
        anime: false,
    };

    /** Sent to VixCloud, which only serves its embeds to the embedding site. */
    private readonly referer: string;

    /** Language of the streams without separate audio tracks. */
    private readonly audioLanguage: string;

    /** Maximum number of parallel requests to the site during a search. */
    private readonly searchConcurrency: number;

    /** TV shows and episodes per TV show included in a browse (RSS) search. */
    private readonly browseSeriesLimit: number;
    private readonly browseEpisodesPerSeries: number;

    constructor(
        @InjectMapper() private readonly mapper: Mapper,
        private readonly client: StreamingCommunityClient,
        private readonly vixcloudExtractor: VixcloudExtractor,
        config: ConfigService,
    ) {
        super();

        const baseUrl = config.getOrThrow<string>('STREAMING_COMMUNITY_URL');
        this.referer = `${new URL(baseUrl).origin}/`;
        this.audioLanguage = config.getOrThrow<string>(
            'STREAMING_COMMUNITY_AUDIO_LANGUAGE',
        );

        this.searchConcurrency =
            config.getOrThrow<number>('SEARCH_CONCURRENCY');
        this.browseSeriesLimit = config.getOrThrow<number>(
            'BROWSE_SERIES_LIMIT',
        );
        this.browseEpisodesPerSeries = config.getOrThrow<number>(
            'BROWSE_EPISODES_PER_SERIES',
        );
    }

    public async search(
        request: SearchRequestDto,
    ): Promise<Array<ProviderReleaseDto<StreamingCommunityDownloadRefDto>>> {
        this.logger.debug(
            `Searching on StreamingCommunity for Query=${request.query}, Season=${request.seasonNumber}, Episode=${request.episodeNumber}, Browse=${request.isBrowse === true}`,
        );

        // Shared by the whole search, so that the requests to the site are
        // limited overall, however many media and episodes match.
        const limit = createLimiter(this.searchConcurrency);

        const releases = request.isBrowse
            ? await this.browse(limit)
            : await this.searchByQuery(request, limit);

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
        limit: Limiter,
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
                    return (await limit(() => this.client.search(query))).data;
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

        let media = this.mapper.mapArray(
            results,
            StreamingCommunityMediaDto,
            ProviderMediaDto,
        );

        // Search results have no IDs: to match by ID, load the title page of
        // the first candidates of the requested type.
        if (this.hasIds(request)) {
            const type =
                request.type === SearchMediaType.MOVIE ? 'movie' : 'tv';

            media = await this.withTitleDetails(
                media
                    .filter((item) => item.type === type)
                    .slice(0, MAX_ID_MATCH_CANDIDATES),
                limit,
            );
        }

        media = media.filter((item) => this.matches(item, request));

        this.logger.debug(
            `Found ${media.length} matching media on StreamingCommunity for Queries=${queries.join(' | ')}, Season=${request.seasonNumber}, Episode=${request.episodeNumber}`,
        );

        return (
            await Promise.all(
                media.map((item) => this.searchMedia(item, request, limit)),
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
        limit: Limiter,
    ): Promise<ProviderMediaDto[]> {
        return Promise.all(
            media.map(async (item) => {
                try {
                    const title = await limit(() =>
                        this.client.getTitle(item.id),
                    );

                    return this.mapper.map(
                        title,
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

    /**
     * Get the latest releases, for the RSS feed (a search without query):
     * the last episodes of the TV shows that aired most recently.
     */
    private async browse(
        limit: Limiter,
    ): Promise<StreamingCommunityReleaseDto[]> {
        const tvShows = (
            await limit(() => this.client.getRecentlyAiredTvShows())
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
                        limit,
                        (episodes) =>
                            episodes.slice(-this.browseEpisodesPerSeries),
                    ),
                ),
            )
        ).flat();
    }

    /**
     * Get the releases of a matching media: the requested episode,
     * or all the episodes of the requested season.
     */
    private async searchMedia(
        item: ProviderMediaDto,
        request: SearchRequestDto,
        limit: Limiter,
    ): Promise<StreamingCommunityReleaseDto[]> {
        if (item.type === 'movie') {
            //TODO: Fetch movie details and map them to ProviderRelease[]
            this.logger.warn(
                `Movie support is not yet implemented for StreamingCommunityProvider. Skipping movie: ${item.canonicalTitle}`,
            );
            return [];
        }

        if (item.type !== 'tv' || request.seasonNumber === undefined) {
            return [];
        }

        return this.searchSeason(
            item,
            request.seasonNumber,
            limit,
            (episodes) =>
                request.episodeNumber
                    ? episodes.filter(
                          (episode) =>
                              Number(episode.number) === request.episodeNumber,
                      )
                    : episodes,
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
        limit: Limiter,
        selectEpisodes: (
            episodes: StreamingCommunityEpisodeDto[],
        ) => StreamingCommunityEpisodeDto[],
    ): Promise<StreamingCommunityReleaseDto[]> {
        let season: StreamingCommunitySeasonDto;

        try {
            season = await limit(() =>
                this.client.getSeason(item.id, seasonNumber),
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
                    limit(() => this.searchEpisode(item, season, episode)),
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
            const streamingServer = await this.client.getEpisodeVideoServer(
                item.id,
                episode.id,
            );

            this.logger.debug(
                `Fetched streaming server for TV Show=${item.canonicalTitle}, Season=${season.number}, Episode=${episode.number}`,
                streamingServer,
            );

            if (!this.vixcloudExtractor.canHandle(streamingServer)) {
                this.logger.error(
                    `Unsupported streaming server for TV Show=${item.canonicalTitle}, Season=${season.number}, Episode=${episode.number}: ${streamingServer}`,
                );
                return [];
            }

            const hlsStreams = (
                await this.vixcloudExtractor.extract(streamingServer, {
                    referer: this.referer,
                })
            ).map((stream) => this.withMuxedAudioLanguage(stream));

            this.logger.debug(
                `Extracted HLS streams for TV Show=${item.canonicalTitle}, Season=${season.number}, Episode=${episode.number}`,
                JSON.stringify(hlsStreams, null, 2),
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

        const streamingServer = await this.client.getEpisodeVideoServer(
            downloadRefData.titleId,
            downloadRefData.episodeId,
            signal,
        );

        this.logger.debug(
            `Fetched streaming server for StreamingCommunity with DownloadRef=${JSON.stringify(downloadRefData)}`,
            streamingServer,
        );

        if (!this.vixcloudExtractor.canHandle(streamingServer)) {
            this.logger.error(
                `Unsupported streaming server for StreamingCommunity with DownloadRef=${JSON.stringify(downloadRefData)}: ${streamingServer}`,
            );
            return;
        }

        const hlsStreams = (
            await this.vixcloudExtractor.extract(streamingServer, {
                referer: this.referer,
                signal,
            })
        ).map((stream) => this.withMuxedAudioLanguage(stream));

        this.logger.debug(
            `Extracted HLS streams for StreamingCommunity with DownloadRef=${JSON.stringify(downloadRefData)}`,
            JSON.stringify(hlsStreams, null, 2),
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
