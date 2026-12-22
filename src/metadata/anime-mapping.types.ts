/**
 * An entry of the anime ID list (Fribb/anime-lists, `anime-list-full.json`):
 * the IDs of an anime on the anime and media databases.
 */
export class AnimeIdListEntryDto {
    type?: string;

    anidb_id?: number;
    anilist_id?: number;
    mal_id?: number;

    tvdb_id?: number;
    themoviedb_id?: { tv?: number; movie?: number };

    /** The TVDB/TMDB season, when known. */
    season?: { tvdb?: number; tmdb?: number };
}

/**
 * Episodes of an AniDB anime mapped to a season of the TV show, from
 * `start` to `end` (AniDB episode numbers): the episode of the TV show is
 * the AniDB one plus `offset`.
 */
export class AnimeEpisodeRangeDto {
    season: number;
    start: number;
    end: number;
    offset: number;
}

/**
 * Where an anime (an AniDB entry: usually one season, or a part of one)
 * is in the TV show it belongs to. The seasons and episodes are numbered
 * as on TMDB, as HolyArrs numbers them, or as on TVDB for the anime that
 * the list maps to TVDB only.
 */
export class AnimeMappingDto {
    anilistId: number;
    anidbId: number;

    tvdbId?: number;
    tmdbTvId?: number;

    /** The database of the numbering below, when known. */
    numberedBy?: 'tmdb' | 'tvdb';
    /**
     * The season of the episodes without an explicit range:
     * missing when the anime is in absolute numbering or unknown.
     */
    season?: number;
    /** Added to the AniDB episode number to get the one of the TV show. */
    episodeOffset: number;
    /**
     * Numbered without seasons (e.g. One Piece): the episode keeps the
     * absolute number, in the season of its range (as HolyArrs numbers
     * them, e.g. S16E657).
     */
    absoluteNumbering: boolean;
    /** Episodes mapped explicitly, before the default season. */
    episodeRanges: AnimeEpisodeRangeDto[];
    /** Episodes that are not in the TV show (recaps and the like). */
    excludedEpisodes: number[];
}

/** A season and episode of a TV show. */
export class ShowEpisodeDto {
    season: number;
    episode: number;
}
