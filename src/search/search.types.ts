export enum SearchMediaType {
    TV = 'tv',
    MOVIE = 'movie',
}

export class SearchDbIdentityDto {
    tvdbId?: number;
    tmdbId?: number;
    imdbId?: string;
}

export class SearchRequestDto extends SearchDbIdentityDto {
    /**
     * The media type searched: missing in a generic search (`t=search`)
     * whose categories don't narrow it down, which searches every type.
     */
    type?: SearchMediaType;

    query?: string;

    /**
     * Titles of the media from TMDB (localized, alternative and original),
     * resolved from its IDs: providers search them when there's no query.
     */
    titles?: string[];

    /**
     * Release year of a movie, from the end of the query: clients search
     * movies by title as `Title Year`.
     */
    year?: number;

    seasonNumber?: number;
    episodeNumber?: number;

    isBrowse?: boolean;
}
