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
    StreamingCommunityDownloadRefDataDto,
} from './streaming-community.types.js';
import type { SearchRequestDto } from '../../search/search.types.js';
import { VixcloudExtractor } from '../../extractors/vixcloud/vixcloud.extractor.js';
import { HlsStreamDto } from '../../extractors/extractors.types.js';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { buildEpisodeTag } from '../providers.utils.js';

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

    constructor(
        @InjectMapper() private readonly mapper: Mapper,
        private readonly client: StreamingCommunityClient,
        private readonly vixcloudExtractor: VixcloudExtractor,
        config: ConfigService,
    ) {
        super();

        const baseUrl = config.getOrThrow<string>('STREAMING_COMMUNITY_URL');
        this.referer = `${new URL(baseUrl).origin}/`;
    }

    public async search(
        request: SearchRequestDto,
    ): Promise<Array<ProviderReleaseDto<StreamingCommunityDownloadRefDto>>> {
        this.logger.debug(
            `Searching on StreamingCommunity for Query=${request.query}, Season=${request.seasonNumber}, Episode=${request.episodeNumber}`,
        );

        const response = await this.client.search(request.query ?? '');

        // Array of matching media (movies or TV shows) from the search results mapped to ProviderMediaDto
        const media = this.mapper
            .mapArray(
                response.data,
                StreamingCommunityMediaDto,
                ProviderMediaDto,
            )
            .filter((media) => this.matches(media, request));

        this.logger.debug(
            `Found ${media.length} matching media on StreamingCommunity for Query=${request.query}, Season=${request.seasonNumber}, Episode=${request.episodeNumber}`,
        );

        const releases: StreamingCommunityReleaseDto[] = [];

        for (const item of media) {
            if (item.type === 'tv' && request.seasonNumber !== undefined) {
                let season: StreamingCommunitySeasonDto;

                try {
                    season = await this.client.getSeason(
                        item.id,
                        request.seasonNumber,
                    );
                } catch (error) {
                    this.logger.warn(
                        `Could not fetch season ${request.seasonNumber} for ${item.canonicalTitle}: ${String(error)}`,
                    );
                    continue;
                }

                if (!season || !Array.isArray(season.episodes)) {
                    this.logger.warn(
                        `Invalid season response for ${item.canonicalTitle}, season ${request.seasonNumber}`,
                    );
                    continue;
                }

                this.logger.debug(
                    `Fetched season details for TV Show=${item.canonicalTitle}, Season=${season.number}`,
                );

                const episodesToFetch = (
                    request.episodeNumber
                        ? [
                              season.episodes.find(
                                  (ep) =>
                                      Number(ep.number) ===
                                      request.episodeNumber,
                              ),
                          ]
                        : season.episodes
                ).filter((episode) => episode !== undefined);

                if (episodesToFetch.length === 0) {
                    this.logger.warn(
                        `No episodes found for TV Show=${item.canonicalTitle}, Season=${season.number}, Episode=${request.episodeNumber}`,
                    );
                    continue;
                }

                for (const episode of episodesToFetch) {
                    try {
                        const streamingServer =
                            await this.client.getEpisodeVideoServer(
                                item.id,
                                episode.id,
                            );

                        this.logger.debug(
                            `Fetched streaming server for TV Show=${item.canonicalTitle}, Season=${season.number}, Episode=${episode.number}`,
                            streamingServer,
                        );

                        if (
                            !this.vixcloudExtractor.canHandle(streamingServer)
                        ) {
                            this.logger.error(
                                `Unsupported streaming server for TV Show=${item.canonicalTitle}, Season=${season.number}, Episode=${episode.number}: ${streamingServer}`,
                            );
                            continue;
                        }

                        const hlsStreams = await this.vixcloudExtractor.extract(
                            streamingServer,
                            { referer: this.referer },
                        );

                        this.logger.debug(
                            `Extracted HLS streams for TV Show=${item.canonicalTitle}, Season=${season.number}, Episode=${episode.number}`,
                            JSON.stringify(hlsStreams, null, 2),
                        );

                        for (const stream of hlsStreams) {
                            const publishedAt = new Date(
                                episode.uploaded_at ??
                                    episode.updated_at ??
                                    episode.created_at ??
                                    Date.now(),
                            );

                            releases.push({
                                type: 'episode',

                                id: `${item.id}:${season.id}:${episode.id}`,
                                titleId: item.id,
                                episodeId: episode.id,

                                mediaTitle: item.canonicalTitle,
                                episodeTitle:
                                    episode.name ??
                                    [
                                        season.name,
                                        buildEpisodeTag(
                                            season.number,
                                            episode.number,
                                        ),
                                    ]
                                        .filter(Boolean)
                                        .join('.'),

                                seasonNumber: season.number,
                                episodeNumber: episode.number,

                                quality: stream.quality,

                                publishedAt: Number.isFinite(
                                    publishedAt.getTime(),
                                )
                                    ? publishedAt
                                    : new Date(),

                                streamUrl: stream.url,
                                audioTracks: stream.audioTracks,
                                subtitleTracks: stream.subtitleTracks,
                            });
                        }
                    } catch (error) {
                        this.logger.warn(
                            `Could not fetch episode ${episode.number} for ${item.canonicalTitle}: ${String(error)}`,
                        );
                    }
                }
            } else if (item.type === 'movie') {
                //TODO: Fetch movie details and map them to ProviderRelease[]
                this.logger.warn(
                    `Movie support is not yet implemented for StreamingCommunityProvider. Skipping movie: ${item.canonicalTitle}`,
                );
            }
        }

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

        const hlsStreams = await this.vixcloudExtractor.extract(
            streamingServer,
            { referer: this.referer, signal },
        );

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
