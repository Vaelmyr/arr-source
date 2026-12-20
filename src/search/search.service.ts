import { Inject, Injectable, Logger } from '@nestjs/common';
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
import { SearchMediaType, type SearchRequestDto } from './search.types.js';
import {
    ProviderReleaseDto,
    SEARCH_PROVIDERS,
} from '../providers/providers.types.js';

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
    ): Promise<NewznabSearchResponseDto> {
        // Without a query (`isBrowse`) the providers return their latest
        // releases: Sonarr's RSS sync and indexer test rely on it.
        const searchRequest = await this.resolveMetadata(
            this.toSearchRequest(query),
        );

        const results = await Promise.allSettled(
            this.providers
                .filter((provider) =>
                    provider.supports(query.cat, searchRequest.type),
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

        const items = this.mapper.mapArray(
            fulfilledPromises,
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

        if (request.isBrowse || !hasIds || !this.tmdb.isEnabled) {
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

    private toSearchRequest(query: NewznabSearchQueryDto): SearchRequestDto {
        return {
            type: this.getMediaType(query),

            query: query.q ?? query.title,

            seasonNumber: this.parseNumber(query.season),
            episodeNumber: this.parseNumber(query.ep),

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

    private getMediaType(query: NewznabSearchQueryDto): SearchMediaType {
        if (
            query.t === NewznabApiType.SEARCH ||
            query.t === NewznabApiType.TV_SEARCH
        ) {
            return SearchMediaType.TV;
        }

        if (query.t === NewznabApiType.MOVIE) {
            return SearchMediaType.MOVIE;
        }

        throw new Error(`Unsupported Newznab search type: ${query.t}`);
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
