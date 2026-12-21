import { HttpService } from '@nestjs/axios';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SiteThrottleService } from '../../throttle/site-throttle.service.js';
import { firstValueFrom, map } from 'rxjs';
import * as cheerio from 'cheerio';
import {
    StreamingCommunityLocale,
    StreamingCommunitySearchResponseDto,
    StreamingCommunityPageJsonDto,
    StreamingCommunitySeasonDto,
    StreamingCommunityMediaDto,
} from './streaming-community.types.js';

@Injectable()
export class StreamingCommunityClient {
    /** Locale of the pages, from `STREAMING_COMMUNITY_LOCALE`. */
    private readonly locale: StreamingCommunityLocale;

    constructor(
        private readonly http: HttpService,
        config: ConfigService,
        throttle: SiteThrottleService,
    ) {
        throttle.attach(this.http.axiosRef);

        this.locale = config.getOrThrow<StreamingCommunityLocale>(
            'STREAMING_COMMUNITY_LOCALE',
        );
    }

    public async search(
        query: string,
        locale = this.locale,
    ): Promise<StreamingCommunitySearchResponseDto> {
        const { data } = await firstValueFrom(
            this.http.get<StreamingCommunitySearchResponseDto>(
                `/${locale}/search`,
                {
                    params: {
                        q: query,
                        page: 1,
                        lang: locale,
                    },
                },
            ),
        );

        return data;
    }

    //TODO: Try to use `Content-Type: application/json` instead of parsing the HTML page
    public async getSeason(
        mediaId: string,
        seasonNumber: number,
        locale = this.locale,
    ): Promise<StreamingCommunitySeasonDto> {
        const parsedPage = await firstValueFrom(
            this.http
                .get<string>(
                    `/${locale}/titles/${mediaId}/season-${seasonNumber}`,
                    {
                        headers: {
                            Accept: 'text/html',
                        },
                        responseType: 'text',
                    },
                )
                .pipe(
                    map((html) =>
                        this.parsePage<{
                            loadedSeason: StreamingCommunitySeasonDto;
                        }>(html.data),
                    ),
                ),
        );

        return parsedPage.props.loadedSeason;
    }

    /**
     * Get the details of a title from its page, including the IDs
     * (`tmdb_id`, `imdb_id`) and the original name, missing from the search results.
     */
    public async getTitle(
        mediaId: string,
        locale = this.locale,
    ): Promise<StreamingCommunityMediaDto> {
        const parsedPage = await firstValueFrom(
            this.http
                .get<string>(`/${locale}/titles/${mediaId}`, {
                    headers: {
                        Accept: 'text/html',
                    },
                    responseType: 'text',
                })
                .pipe(
                    map((html) =>
                        this.parsePage<{
                            title: StreamingCommunityMediaDto;
                        }>(html.data),
                    ),
                ),
        );

        return parsedPage.props.title;
    }

    /**
     * Get the titles of a type from the archive, newest first:
     * by `last_air_date` the TV shows with new episodes are on top,
     * by `created_at` the titles added last.
     */
    public async getArchive(
        type: StreamingCommunityMediaDto['type'],
        sort: 'last_air_date' | 'created_at',
        locale = this.locale,
    ): Promise<StreamingCommunityMediaDto[]> {
        const parsedPage = await firstValueFrom(
            this.http
                .get<string>(`/${locale}/archive`, {
                    params: {
                        type,
                        sort,
                    },
                    headers: {
                        Accept: 'text/html',
                    },
                    responseType: 'text',
                })
                .pipe(
                    map((html) =>
                        this.parsePage<{
                            titles?: StreamingCommunityMediaDto[];
                        }>(html.data),
                    ),
                ),
        );

        // The archive encodes the names twice (`L&#039;angelo`).
        return (parsedPage.props.titles ?? []).map((title) => ({
            ...title,
            name: this.decodeHtmlEntities(title.name),
        }));
    }

    /**
     * Get the URL of the video server of a movie or, with `episodeId`,
     * of an episode of a TV show.
     */
    public async getVideoServer(
        titleId: string,
        episodeId?: number,
        signal?: AbortSignal,
        locale = this.locale,
    ): Promise<string> {
        const iframeSrc = await firstValueFrom(
            this.http
                .get(`/${locale}/iframe/${titleId}`, {
                    params:
                        episodeId === undefined
                            ? { language: locale }
                            : {
                                  episode_id: episodeId,
                                  language: locale,
                                  next_episode: 1,
                              },
                    headers: {
                        Accept: 'text/html',
                    },
                    responseType: 'text',
                    signal,
                })
                .pipe(map((html) => this.parseIframe(html.data))),
        );

        return iframeSrc;
    }

    private parsePage<TProps>(
        html: string,
    ): StreamingCommunityPageJsonDto<TProps> {
        const $ = cheerio.load(html);

        const dataPage = $('[data-page]').first().attr('data-page');

        if (!dataPage) {
            throw new Error(
                'Unable to extract Inertia page data from Streaming Community',
            );
        }

        return JSON.parse(dataPage);
    }

    private decodeHtmlEntities(value: string): string {
        return cheerio.load(value, null, false).root().text();
    }

    private parseIframe(html: string): string {
        const $ = cheerio.load(html);

        const iframeSrc = $('iframe').first().attr('src');

        if (!iframeSrc) {
            throw new Error(
                'Unable to extract iframe src from Streaming Community',
            );
        }

        return iframeSrc;
    }
}
