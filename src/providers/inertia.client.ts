import { HttpService } from '@nestjs/axios';
import { Logger } from '@nestjs/common';
import { firstValueFrom } from 'rxjs';
import * as cheerio from 'cheerio';
import { InertiaPageDto } from './providers.types.js';

export interface InertiaPageOptions {
    params?: Record<string, string | number>;

    /**
     * Ask only some props of the page (an Inertia partial reload), given
     * the page component. The whole page is loaded while the asset
     * version of the app is unknown.
     */
    partial?: { component: string; props: string[] };

    signal?: AbortSignal;
}

/**
 * Base client of the sites built as Inertia apps, whose pages embed
 * their data (props) as JSON.
 */
export abstract class InertiaClient {
    protected readonly logger = new Logger(this.constructor.name);

    /**
     * Asset version of the site's Inertia app, read from the last page:
     * with it the pages can be asked as JSON instead of HTML.
     */
    private inertiaVersion?: string;

    protected constructor(protected readonly http: HttpService) {}

    /**
     * Get the data (props) of a page of the site.
     * Once the asset version of the app is known, the page is asked as JSON
     * (`X-Inertia`); otherwise, or if the site doesn't answer with JSON,
     * the data is read from the HTML page, which also brings the version.
     * The site answers 409 when the version changed (the site was updated):
     * then the page is asked again as HTML.
     */
    protected async getPage<TProps>(
        url: string,
        { params, partial, signal }: InertiaPageOptions = {},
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
                          ...(partial
                              ? {
                                    'X-Inertia-Partial-Component':
                                        partial.component,
                                    'X-Inertia-Partial-Data':
                                        partial.props.join(','),
                                }
                              : {}),
                      }
                    : { Accept: 'text/html' },
                responseType: 'text',
                signal,
                validateStatus: (status) =>
                    (status >= 200 && status < 300) ||
                    (version !== undefined && status === 409),
            }),
        );

        if (response.status === 409) {
            this.inertiaVersion = undefined;
            return this.getPage(url, { params, partial, signal });
        }

        const isJson = String(response.headers['content-type'] ?? '').includes(
            'application/json',
        );

        this.logger.debug(
            `Loaded the page ${url} as ${isJson ? 'JSON' : 'HTML'}`,
        );

        const page: InertiaPageDto<TProps> = isJson
            ? JSON.parse(response.data)
            : this.parsePage<TProps>(response.data);

        this.inertiaVersion = page.version || undefined;

        return page.props;
    }

    private parsePage<TProps>(html: string): InertiaPageDto<TProps> {
        const $ = cheerio.load(html);

        const dataPage = $('[data-page]').first().attr('data-page');

        if (!dataPage) {
            throw new Error(
                `Unable to extract the Inertia page data from ${this.constructor.name}`,
            );
        }

        return JSON.parse(dataPage);
    }
}
