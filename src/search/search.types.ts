export enum SearchMediaType {
    TV = 'tv',
    MOVIE = 'movie',
}

/**
 * How a client numbers the seasons and episodes of the anime: as on TMDB
 * (HolyArrs), or as on TVDB (Sonarr).
 */
export type EpisodeNumbering = 'tmdb' | 'tvdb';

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

    /**
     * Absolute number of an anime episode, without season: Sonarr searches
     * the anime by it, at the end of the query (`One Piece 1160`) or as the
     * whole query with the IDs.
     */
    absoluteEpisodeNumber?: number;

    /** How the client numbers the seasons and episodes of the anime. */
    episodeNumbering: EpisodeNumbering;

    isBrowse?: boolean;
}
