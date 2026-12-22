import type { EpisodeNumbering } from '../search/search.types.js';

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
    /** A single episode of the mapping text (`;anidb-show;`). */
    single?: boolean;
    /**
     * Another episode of the TV show of a single episode (`;1-1+2;`): the
     * AniDB episode is found from it, but it is numbered as the first one.
     */
    extra?: boolean;
}

/**
 * How the episodes of an anime are numbered in its TV show, on a database:
 * TMDB, as HolyArrs numbers them, or TVDB, as Sonarr does.
 */
export class AnimeNumberingDto {
    numberedBy: EpisodeNumbering;
    /**
     * The season of the episodes without an explicit range:
     * missing when the anime is in absolute numbering or unknown.
     */
    season?: number;
    /** Added to the AniDB episode number to get the one of the TV show. */
    episodeOffset: number;
    /**
     * Numbered without seasons on TMDB (e.g. One Piece): the episode keeps
     * the absolute number, in the season of its range (as HolyArrs numbers
     * them, e.g. S16E657). On TVDB the ranges number them by season.
     */
    absoluteNumbering: boolean;
    /**
     * In absolute numbering in the list (`a`), on either database: the
     * episodes plus the offset are the absolute ones of the TV show.
     */
    absoluteEpisodes?: boolean;
    /** Episodes mapped explicitly, before the default season. */
    episodeRanges: AnimeEpisodeRangeDto[];
    /** Episodes that are not in the TV show (recaps and the like). */
    excludedEpisodes: number[];
}

/**
 * The IDs of an anime (an AniDB entry: usually one season, or a part of
 * one) and its numbering in the TV show it belongs to, on each database
 * the lists know.
 */
export class AnimeMappingEntryDto {
    anilistId: number;
    anidbId: number;

    tvdbId?: number;
    tmdbTvId?: number;

    numberings: Partial<Record<EpisodeNumbering, AnimeNumberingDto>>;

    /** The main title on AniDB (romanized), from the episode list. */
    title?: string;
}

/**
 * Where an anime is in the TV show it belongs to, numbered as requested
 * (or as on the other database, when the lists know only that one).
 */
export class AnimeMappingDto extends AnimeNumberingDto {
    anilistId: number;
    anidbId: number;

    tvdbId?: number;
    tmdbTvId?: number;
}

/** A season and episode of a TV show. */
export class ShowEpisodeDto {
    season: number;
    episode: number;
}

/**
 * The episode of a TV show of a release: without season, the absolute
 * number (as Sonarr reads it, e.g. `E1160`).
 */
export class ReleaseEpisodeDto {
    season?: number;
    episode: number;
}
