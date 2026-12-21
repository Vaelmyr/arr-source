import { HttpService } from '@nestjs/axios';
import { Injectable, Logger } from '@nestjs/common';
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
    private readonly logger = new Logger(StreamingCommunityClient.name);

    /** Locale of the pages, from `STREAMING_COMMUNITY_LOCALE`. */
    private readonly locale: StreamingCommunityLocale;

    /**
     * Asset version of the site's Inertia app, read from the last page:
     * with it the pages can be asked as JSON instead of HTML.
     */
    private inertiaVersion?: string;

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

    public async getSeason(
        mediaId: string,
        seasonNumber: number,
        locale = this.locale,
    ): Promise<StreamingCommunitySeasonDto> {
        const props = await this.getPage<{
            loadedSeason: StreamingCommunitySeasonDto;
        }>(`/${locale}/titles/${mediaId}/season-${seasonNumber}`);

        return props.loadedSeason;
    }

    /**
     * Get the details of a title from its page, including the IDs
     * (`tmdb_id`, `imdb_id`) and the original name, missing from the search results.
     */
    public async getTitle(
        mediaId: string,
        locale = this.locale,
    ): Promise<StreamingCommunityMediaDto> {
        const props = await this.getPage<{
            title: StreamingCommunityMediaDto;
        }>(`/${locale}/titles/${mediaId}`);

        return props.title;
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
        const props = await this.getPage<{
            titles?: StreamingCommunityMediaDto[];
        }>(`/${locale}/archive`, { type, sort });

        // The HTML page of the archive encodes the names twice (`L&#039;angelo`).
        return (props.titles ?? []).map((title) => ({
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

    /**
     * Get the data (props) of a page of the site, an Inertia app.
     * Once the asset version of the app is known, the page is asked as JSON
     * (`X-Inertia`); otherwise, or if the site doesn't answer with JSON,
     * the data is read from the HTML page, which also brings the version.
     * The site answers 409 when the version changed (the site was updated):
     * then the page is asked again as HTML.
     */
    private async getPage<TProps>(
        url: string,
        params?: Record<string, string | number>,
    ): Promise<TProps> {
        const version = this.inertiaVersion;

        const response = await firstValueFrom(
            this.http.get<string>(url, {
                params,
                headers: version
                    ? {
                          Accept: 'text/html, application/xhtml+xml',
                          'X-Inertia': 'true',
                          'X-Inertia-Version': version,
                          'X-Requested-With': 'XMLHttpRequest',
                      }
                    : { Accept: 'text/html' },
                responseType: 'text',
                validateStatus: (status) =>
                    (status >= 200 && status < 300) ||
                    (version !== undefined && status === 409),
            }),
        );

        if (response.status === 409) {
            this.inertiaVersion = undefined;
            return this.getPage(url, params);
        }

        const isJson = String(response.headers['content-type'] ?? '').includes(
            'application/json',
        );

        this.logger.debug(
            `Loaded the page ${url} as ${isJson ? 'JSON' : 'HTML'}`,
        );

        const page: StreamingCommunityPageJsonDto<TProps> = isJson
            ? JSON.parse(response.data)
            : this.parsePage<TProps>(response.data);

        this.inertiaVersion = page.version || undefined;

        return page.props;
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
