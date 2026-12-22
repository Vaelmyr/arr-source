/**
 * @see https://developer.themoviedb.org/reference/find-by-id
 */
export class TmdbFindResponseDto {
    movie_results: Array<{ id: number }>;
    tv_results: Array<{ id: number }>;
}

export class TmdbAlternativeTitleDto {
    iso_3166_1: string;
    title: string;
}

/**
 * @see https://developer.themoviedb.org/reference/tv-series-details
 */
export class TmdbTvDetailsDto {
    id: number;
    name: string;
    original_name: string;

    /** The seasons, with the specials as season 0. */
    seasons?: Array<{ season_number: number; episode_count: number }>;

    alternative_titles?: {
        results: TmdbAlternativeTitleDto[];
    };
}

/**
 * @see https://developer.themoviedb.org/reference/movie-details
 */
export class TmdbMovieDetailsDto {
    id: number;
    title: string;
    original_title: string;

    alternative_titles?: {
        titles: TmdbAlternativeTitleDto[];
    };
}

/**
 * The IDs a search request can carry, as sent by Sonarr/Radarr.
 */
export class TmdbExternalIdsDto {
    tmdbId?: number;
    imdbId?: string;
    tvdbId?: number;
}
