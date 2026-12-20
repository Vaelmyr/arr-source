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
    type: SearchMediaType;

    query?: string;

    /**
     * Titles of the media from TMDB (localized, alternative and original),
     * resolved from its IDs: providers search them when there's no query.
     */
    titles?: string[];

    seasonNumber?: number;
    episodeNumber?: number;

    isBrowse?: boolean;
}
