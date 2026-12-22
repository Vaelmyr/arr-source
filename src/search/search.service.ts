import { Inject, Injectable, Logger } from '@nestjs/common';
import { inRange } from 'es-toolkit/math';
import type { Mapper } from '@automapper/core';
import { InjectMapper } from '@automapper/nestjs';
import {
    NewznabApiType,
    NewznabSearchItemDto,
    type NewznabSearchQueryDto,
    type NewznabSearchResponseDto,
} from '../newznab/newznab.types.js';
import { BaseProvider } from '../providers/base.provider.js';
import { TmdbClient } from '../metadata/tmdb.client.js';
import {
    SearchMediaType,
    type EpisodeNumbering,
    type SearchRequestDto,
} from './search.types.js';
import {
    ProviderReleaseDto,
    SEARCH_PROVIDERS,
} from '../providers/providers.types.js';

/** Year of the first movies: earlier numbers in a query are not a year. */
const FIRST_MOVIE_YEAR = 1888;

@Injectable()
export class SearchService {
    private readonly logger = new Logger(SearchService.name);

    constructor(
        @Inject(SEARCH_PROVIDERS) private readonly providers: BaseProvider[],
        @InjectMapper() private readonly mapper: Mapper,
        private readonly tmdb: TmdbClient,
    ) {}

    async search(
        query: NewznabSearchQueryDto,
        episodeNumbering: EpisodeNumbering,
    ): Promise<NewznabSearchResponseDto> {
        // Without a query (`isBrowse`) the providers return their latest
        // releases: Sonarr's RSS sync and indexer test rely on it.
        // A query read in more ways is searched in all of them at once, not
        // one after the other (an indexer timeout): the results of the
        // first one in order that has any are kept.
        // The metadata is of the IDs, the same for every reading.
        const request = await this.resolveMetadata(
            this.toSearchRequest(query, episodeNumbering),
        );
        const searches = await Promise.all(
            this.toSearchRequests(query, request).map((reading) =>
                this.searchProviders(query.cat, reading),
            ),
        );
        const releases: ProviderReleaseDto[] =
            searches.find((found) => found.length > 0) ?? [];

        const items = this.mapper.mapArray(
            releases,
            ProviderReleaseDto,
            NewznabSearchItemDto,
        );

        // Only titles: the enclosure URL embeds the API key.
        this.logger.debug(
            `Mapped ${items.length} search result(s) to NewznabSearchItemDto:`,
            items.map((item) => item.title),
        );

        //TODO: Implement correct `title` and `description` values for the NewznabSearchResponse based on the search query and results.
        return {
            title: 'Title',
            description: 'Description',
            offset: 0,
            total: items.length ?? 0,
            items,
        };
    }

    /**
     * Search the providers of the categories, with the errors logged:
     * a failing provider doesn't fail the others.
     */
    private async searchProviders(
        categories: NewznabSearchQueryDto['cat'],
        searchRequest: SearchRequestDto,
    ): Promise<ProviderReleaseDto[]> {
        const results = await Promise.allSettled(
            this.providers
                .filter((provider) =>
                    provider.supports(categories, searchRequest.type),
                )
                .map((provider) => provider.search(searchRequest)),
        );

        const fulfilledPromises = results
            .filter(
                (
                    result,
                ): result is PromiseFulfilledResult<ProviderReleaseDto[]> =>
                    result.status === 'fulfilled',
            )
            .flatMap((result) => result.value);

        this.logger.debug(`Search results:`, fulfilledPromises);

        const rejectedPromises = results.filter(
            (result): result is PromiseRejectedResult =>
                result.status === 'rejected',
        );

        if (rejectedPromises.length > 0) {
            this.logger.error(
                `Some providers failed to return results: ${rejectedPromises
                    .map((result) =>
                        result.reason instanceof Error
                            ? result.reason.message
                            : String(result.reason),
                    )
                    .join(', ')}`,
            );
        }

        return fulfilledPromises;
    }

    /**
     * Complete a search by ID with the TMDB ID and the titles of the media,
     * so that providers can search it by name and match it by ID.
     * On failure the request is returned unchanged: the search goes on by
     * query, if any, and Sonarr falls back to a search by title.
     */
    private async resolveMetadata(
        request: SearchRequestDto,
    ): Promise<SearchRequestDto> {
        const hasIds =
            request.tmdbId !== undefined ||
            request.imdbId !== undefined ||
            request.tvdbId !== undefined;

        // A search of every type can't tell a movie ID from a TV show one.
        if (
            request.isBrowse ||
            !hasIds ||
            !this.tmdb.isEnabled ||
            request.type === undefined
        ) {
            return request;
        }

        try {
            const tmdbId = await this.tmdb.findId(request.type, request);

            if (tmdbId === undefined) {
                this.logger.warn(
                    `No TMDB match for TvdbId=${request.tvdbId}, ImdbId=${request.imdbId}, TmdbId=${request.tmdbId}`,
                );
                return request;
            }

            const titles = await this.tmdb.getTitles(request.type, tmdbId);

            this.logger.debug(
                `Resolved TmdbId=${tmdbId} to titles: ${titles.join(', ')}`,
            );

            return { ...request, tmdbId, titles };
        } catch (error) {
            this.logger.warn(
                `Could not resolve the search IDs on TMDB: ${String(error)}`,
            );
            return request;
        }
    }

    /**
     * The search requests of a query, in the order to search them: an
     * anime title ending in a number is preferably a whole title (`Mob
     * Psycho 100`, a season search), else an absolute episode
     * (`One Piece 1160`).
     * With IDs it is either one, by the titles resolved from the IDs:
     * searched as a whole, the IDs alone always return the latest episodes
     * of the TV show. Without the titles (TMDB off or failing) it is an
     * absolute episode, the usual search by IDs.
     */
    private toSearchRequests(
        query: NewznabSearchQueryDto,
        request: SearchRequestDto,
    ): SearchRequestDto[] {
        const seasonNumber = this.parseNumber(query.season);
        const episodeNumber = this.parseNumber(query.ep);
        // Sonarr searches the anime by absolute number with the anime
        // category alone: a title ending in a number (`Station 19`) is not.
        const absolute =
            request.episodeNumbering === 'tvdb' &&
            request.type === SearchMediaType.TV &&
            this.isAnimeSearch(query.cat) &&
            seasonNumber === undefined &&
            episodeNumber === undefined
                ? this.splitAbsoluteEpisode(query)
                : undefined;

        if (!absolute) {
            return [request];
        }

        const absoluteRequest = { ...request, ...absolute };

        const hasIds = Boolean(query.tvdbid || query.tmdbid || query.imdbid);

        if (hasIds) {
            return this.isShowTitle(query.q ?? '', request.titles ?? [])
                ? [request]
                : [absoluteRequest];
        }

        return absolute.query === undefined
            ? [absoluteRequest]
            : [request, absoluteRequest];
    }

    /**
     * Whether a query is a title of the TV show, whole or as its start
     * (`86` of `86: Eighty Six`), not a title and an episode number.
     */
    private isShowTitle(query: string, titles: string[]): boolean {
        const normalize = (value: string) =>
            value
                .normalize('NFD')
                .replace(/\p{M}/gu, '')
                .replace(/[^\p{L}\p{N}]+/gu, ' ')
                .trim()
                .toLowerCase();
        const text = normalize(query);

        return (
            text.length > 0 &&
            titles
                .map(normalize)
                .some((title) => title === text || title.startsWith(`${text} `))
        );
    }

    private toSearchRequest(
        query: NewznabSearchQueryDto,
        episodeNumbering: EpisodeNumbering,
    ): SearchRequestDto {
        const type = this.getMediaType(query);
        const seasonNumber = this.parseNumber(query.season);
        const episodeNumber = this.parseNumber(query.ep);

        return {
            type,

            ...this.splitYear(type, query.q ?? query.title),

            seasonNumber,
            episodeNumber,
            episodeNumbering,

            tvdbId: this.parseNumber(query.tvdbid),
            tmdbId: this.parseNumber(query.tmdbid),
            imdbId: this.parseImdbId(query.imdbid),

            isBrowse:
                !query.q &&
                !query.title &&
                !query.tvdbid &&
                !query.tmdbid &&
                !query.imdbid,
        };
    }

    /**
     * Get the media type of a search. A generic search (`t=search`) is for
     * every type, unless its categories are all of movies or all of TV
     * (e.g. HolyArrs searches movies by title with `t=search&cat=2000`).
     */
    private getMediaType(
        query: NewznabSearchQueryDto,
    ): SearchMediaType | undefined {
        switch (query.t) {
            case NewznabApiType.MOVIE:
                return SearchMediaType.MOVIE;

            case NewznabApiType.TV_SEARCH:
                return SearchMediaType.TV;

            case NewznabApiType.SEARCH:
                return this.getCategoriesMediaType(query.cat);
        }

        throw new Error(`Unsupported Newznab search type: ${String(query.t)}`);
    }

    /**
     * Get the media type of the given comma-separated categories: movies
     * when they are all movie categories (2000-2999), TV when they are all
     * TV categories (5000-5999), otherwise (or without categories) none.
     */
    private getCategoriesMediaType(
        categoryString: string | undefined,
    ): SearchMediaType | undefined {
        const categories = (categoryString ?? '')
            .split(',')
            .filter((category) => category.trim() !== '')
            .map(Number);

        if (categories.length === 0) {
            return undefined;
        }

        if (categories.every((category) => inRange(category, 2000, 3000))) {
            return SearchMediaType.MOVIE;
        }

        if (categories.every((category) => inRange(category, 5000, 6000))) {
            return SearchMediaType.TV;
        }

        return undefined;
    }

    /**
     * Check if a search is of the anime category (5070) alone.
     */
    private isAnimeSearch(categoryString: string | undefined): boolean {
        const categories = (categoryString ?? '')
            .split(',')
            .filter((category) => category.trim() !== '')
            .map(Number);

        return (
            categories.length > 0 &&
            categories.every((category) => category === 5070)
        );
    }

    /**
     * Split the release year from the end of a query that can be for a
     * movie, as clients search movies by title as `Title Year`
     * (e.g. `Inception 2010`). Numbers that can't be a release year are part
     * of the title (e.g. `Blade Runner 2049`), as is a title made only of a
     * year (`1917`).
     */
    private splitYear(
        type: SearchMediaType | undefined,
        query: string | undefined,
    ): Pick<SearchRequestDto, 'query' | 'year'> {
        const match = /^(.*\S)\s+\(?(\d{4})\)?$/.exec(query?.trim() ?? '');

        if (type === SearchMediaType.TV || !match) {
            return { query };
        }

        const year = Number(match[2]);

        if (year < FIRST_MOVIE_YEAR || year > new Date().getFullYear() + 1) {
            return { query };
        }

        return { query: match[1], year };
    }

    /**
     * Split the absolute episode number from a Sonarr anime search, without
     * season: the whole query with the IDs (`tvdbid=81797&q=1160`), or the
     * end of the query by title (`One Piece 1160`, padded as `05`).
     */
    private splitAbsoluteEpisode(
        query: NewznabSearchQueryDto,
    ): Pick<SearchRequestDto, 'query' | 'absoluteEpisodeNumber'> | undefined {
        const text = query.q?.trim() ?? '';
        const hasIds = Boolean(query.tvdbid || query.tmdbid || query.imdbid);

        if (hasIds && /^\d+$/.test(text)) {
            return { query: undefined, absoluteEpisodeNumber: Number(text) };
        }

        const match = /^(.*\S)\s+(\d{2,})$/.exec(text);

        // The episodes start from 1: `Gundam 00` is a title.
        return match && Number(match[2]) > 0
            ? { query: match[1], absoluteEpisodeNumber: Number(match[2]) }
            : undefined;
    }

    private parseNumber(value: string | undefined): number | undefined {
        if (value === undefined) {
            return undefined;
        }

        const number = Number(value);
        return Number.isFinite(number) ? number : undefined;
    }

    /**
     * Normalize an IMDb ID to its `tt`-prefixed form: Sonarr sends it with
     * the prefix (`tt0903747`), Radarr without (`0903747`).
     */
    private parseImdbId(value: string | undefined): string | undefined {
        const digits = value?.trim().replace(/^tt/i, '');

        return digits && /^\d+$/.test(digits) ? `tt${digits}` : undefined;
    }
}
