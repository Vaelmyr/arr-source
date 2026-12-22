import { HttpService } from '@nestjs/axios';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { firstValueFrom } from 'rxjs';
import { SearchMediaType } from '../search/search.types.js';
import { CacheService } from '../cache/cache.service.js';
import {
    TmdbExternalIdsDto,
    TmdbFindResponseDto,
    TmdbMovieDetailsDto,
    TmdbTvDetailsDto,
} from './tmdb.types.js';

/**
 * Client for The Movie Database (TMDB), used to turn the IDs sent by
 * Sonarr/Radarr into the titles to search on the providers.
 * Enabled only when `TMDB_API_KEY` is set.
 *
 * @see https://developer.themoviedb.org/reference/intro/getting-started
 */
@Injectable()
export class TmdbClient {
    private readonly logger = new Logger(TmdbClient.name);

    private readonly apiKey?: string;

    /** Language of the titles (`it-IT`), and country of the alternative titles (`IT`). */
    private readonly language: string;
    private readonly country: string;

    /** How long the TMDB responses are cached, in seconds. */
    private readonly cacheTtl: number;

    /** How long the seasons of a TV show are cached: new ones show up this late. */
    private readonly seasonCacheTtl: number;

    constructor(
        private readonly http: HttpService,
        private readonly cache: CacheService,
        config: ConfigService,
    ) {
        // `ConfigService` falls back to `process.env` for a value validated as
        // `undefined`, so an empty key may still come back as `''`.
        this.apiKey = config.get<string>('TMDB_API_KEY') || undefined;
        this.language = config.getOrThrow<string>('TMDB_LANGUAGE');
        this.country = this.language.split('-')[1];
        this.cacheTtl = config.getOrThrow<number>('CACHE_METADATA_TTL_SECONDS');
        this.seasonCacheTtl = config.getOrThrow<number>(
            'CACHE_SEASON_TTL_SECONDS',
        );
    }

    public get isEnabled(): boolean {
        return this.apiKey !== undefined;
    }

    /**
     * Get the TMDB ID of a media from the given IDs: the TMDB ID itself,
     * or the one found from its IMDb or TVDB ID.
     */
    public async findId(
        type: SearchMediaType,
        ids: TmdbExternalIdsDto,
    ): Promise<number | undefined> {
        if (ids.tmdbId !== undefined) {
            return ids.tmdbId;
        }

        const externalIds: Array<[source: string, id: string | undefined]> = [
            ['imdb_id', ids.imdbId],
            ['tvdb_id', ids.tvdbId?.toString()],
        ];

        for (const [source, externalId] of externalIds) {
            if (!externalId) {
                continue;
            }

            const found = await this.cached(
                `find:${source}:${externalId}`,
                () =>
                    this.get<TmdbFindResponseDto>(`/find/${externalId}`, {
                        external_source: source,
                    }),
            );

            const results =
                type === SearchMediaType.MOVIE
                    ? found.movie_results
                    : found.tv_results;

            if (results[0]) {
                return results[0].id;
            }
        }

        return undefined;
    }

    /**
     * Get the titles of a media, most relevant first: the localized title,
     * the alternative titles of the country and the original title.
     */
    public async getTitles(
        type: SearchMediaType,
        tmdbId: number,
    ): Promise<string[]> {
        const titles =
            type === SearchMediaType.MOVIE
                ? await this.getMovieTitles(tmdbId)
                : await this.getTvTitles(tmdbId);

        return [...new Set(titles.map((title) => title.trim()))].filter(
            Boolean,
        );
    }

    /**
     * Get the number of episodes of each season of a TV show, in order,
     * without the specials. Cached as the season pages of the sites, not as
     * the titles: the last season takes the new episodes until TMDB opens
     * the next one, so a new season has to show up soon.
     */
    public async getSeasonEpisodeCounts(
        tmdbId: number,
    ): Promise<Array<{ season: number; episodes: number }>> {
        const details = await this.cached(
            `tv-seasons:${tmdbId}`,
            () =>
                this.get<TmdbTvDetailsDto>(`/tv/${tmdbId}`, {
                    language: this.language,
                }),
            this.seasonCacheTtl,
        );

        return (details.seasons ?? [])
            .filter((season) => season.season_number > 0)
            .toSorted((a, b) => a.season_number - b.season_number)
            .map((season) => ({
                season: season.season_number,
                episodes: season.episode_count,
            }));
    }

    private async getTvTitles(tmdbId: number): Promise<string[]> {
        const details = await this.getTvDetails(tmdbId);

        return [
            details.name,
            ...this.getCountryTitles(details.alternative_titles?.results),
            details.original_name,
        ];
    }

    private getTvDetails(tmdbId: number): Promise<TmdbTvDetailsDto> {
        return this.cached(`tv:${tmdbId}`, () =>
            this.get<TmdbTvDetailsDto>(`/tv/${tmdbId}`, {
                language: this.language,
                append_to_response: 'alternative_titles',
            }),
        );
    }

    private async getMovieTitles(tmdbId: number): Promise<string[]> {
        const details = await this.cached(`movie:${tmdbId}`, () =>
            this.get<TmdbMovieDetailsDto>(`/movie/${tmdbId}`, {
                language: this.language,
                append_to_response: 'alternative_titles',
            }),
        );

        return [
            details.title,
            ...this.getCountryTitles(details.alternative_titles?.titles),
            details.original_title,
        ];
    }

    private getCountryTitles(
        titles: Array<{ iso_3166_1: string; title: string }> | undefined,
    ): string[] {
        return (titles ?? [])
            .filter((title) => title.iso_3166_1 === this.country)
            .map((title) => title.title);
    }

    private async get<T>(
        url: string,
        params: Record<string, string>,
    ): Promise<T> {
        if (!this.apiKey) {
            throw new Error('TMDB is not configured: set TMDB_API_KEY');
        }

        // A v4 "API Read Access Token" is a JWT sent as bearer token,
        // a v3 "API Key" is sent as query parameter.
        const isAccessToken = this.apiKey.startsWith('eyJ');

        const { data } = await firstValueFrom(
            this.http.get<T>(url, {
                params: isAccessToken
                    ? params
                    : { ...params, api_key: this.apiKey },
                headers: isAccessToken
                    ? { Authorization: `Bearer ${this.apiKey}` }
                    : undefined,
            }),
        );

        return data;
    }

    private cached<T>(
        key: string,
        load: () => Promise<T>,
        ttlSeconds = this.cacheTtl,
    ): Promise<T> {
        return this.cache.get(`tmdb:${this.language}:${key}`, ttlSeconds, load);
    }
}
