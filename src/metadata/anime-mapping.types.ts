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
 * Episodes of an AniDB anime mapped to a TVDB season, from `start` to `end`
 * (AniDB episode numbers): the TVDB episode is the AniDB one plus `offset`.
 */
export class AnimeEpisodeRangeDto {
    tvdbSeason: number;
    start: number;
    end: number;
    offset: number;
}

/**
 * Where an anime (an AniDB entry: usually one season, or a part of one)
 * is in the TVDB TV show it belongs to.
 */
export class AnimeMappingDto {
    anilistId: number;
    anidbId: number;

    tvdbId?: number;
    /**
     * The TVDB season of the episodes without an explicit range:
     * missing when the anime is in absolute numbering or unknown.
     */
    tvdbSeason?: number;
    /** Added to the AniDB episode number to get the TVDB one. */
    tvdbEpisodeOffset: number;
    /** Episodes mapped explicitly, before the default season. */
    episodeRanges: AnimeEpisodeRangeDto[];
    /** Episodes that are not on TVDB (recaps and the like). */
    excludedEpisodes: number[];

    tmdbTvId?: number;
}

export class TvdbEpisodeDto {
    season: number;
    episode: number;
}
