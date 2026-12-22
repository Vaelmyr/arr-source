import { ProviderBaseDownloadRefDto } from '../providers.types.js';
import {
    IsIn,
    IsInt,
    IsNotEmpty,
    IsString,
    Max,
    Min,
    ValidateIf,
} from 'class-validator';

export class AnimeUnityAnimeDto {
    id: number;
    slug: string;

    /** Usually the English title. */
    title: string;
    title_ja?: string | null;
    title_it?: string | null;

    type: 'tv' | 'ona' | 'ova' | 'special' | 'movie' | (string & {});
    year?: number | null;

    /** The languages of the anime, with their episodes count. */
    variants?: AnimeUnityVariantDto[];

    /** Only in the anime page. */
    anilist_id?: number | null;
    mal_id?: number | null;
}

export class AnimeUnityVariantDto {
    /** `ita` (dubbed), `jpn` or `chn` (subtitled in Italian). */
    language: string;
    episodes_count?: number | null;
}

export class AnimeUnitySearchResponseDto {
    data: AnimeUnityAnimeDto[];

    count?: number;
    hasMore?: boolean;
}

export class AnimeUnityEpisodeDto {
    id: number;
    /** Usually an integer, numbered from 1 in each anime (season). */
    number: string;
    seq_number_start: number;
    seq_number_end: number;

    /** One video per language. */
    videos: AnimeUnityVideoDto[];
}

export class AnimeUnityVideoDto {
    id: number;
    language: string;
    /** In seconds. */
    runtime?: number | null;
    scws_id: number;
}

/**
 * A page of the episodes of an anime, from the episode `start` (1-based).
 */
export class AnimeUnityEpisodesPageDto {
    episodes: AnimeUnityEpisodeDto[];

    start: number;
    tab_size: number;
    total: number;
}

/**
 * The downloadable renditions of a video of an episode.
 */
export class AnimeUnityVideoDownloadsDto {
    /** The video ID. */
    id: number;
    language: string;

    renditions: Array<{
        /** Height, e.g. `1080`. */
        quality: number;
        /** In kilobytes. */
        size: number;
    }>;
}

/**
 * A video of the latest episodes (the home page feed).
 */
export class AnimeUnityLatestVideoDto extends AnimeUnityVideoDto {
    episode: Omit<AnimeUnityEpisodeDto, 'videos'> & {
        anime: AnimeUnityAnimeDto;
    };
}

export class AnimeUnityLatestEpisodesResponseDto {
    data: AnimeUnityLatestVideoDto[];
}

export class AnimeUnityReleaseDto {
    type: 'movie' | 'episode';

    /** `<animeId>:<episodeId>:<videoId>:<language>`. */
    id: string;
    animeId: number;
    animeSlug: string;
    videoId: number;

    mediaTitle: string;

    /** Only for movies. */
    year?: number;
    /** Only for TV shows mapped to TVDB/TMDB. */
    tvdbId?: number;
    tmdbId?: number;

    seasonNumber?: number;
    episodeNumber?: string;

    /** As on the site (`ita`, `jpn`, `chn`). */
    language: string;

    quality: string;
    /** In bytes. */
    size?: number;

    publishedAt?: Date;
}

export class AnimeUnityDownloadRefDataDto {
    @IsIn(['episode', 'movie'])
    type: 'episode' | 'movie';

    @IsInt()
    @Min(1)
    @Max(Number.MAX_SAFE_INTEGER)
    animeId: number;

    @IsString()
    @IsNotEmpty()
    animeSlug: string;

    /** The video of the episode in the chosen language. */
    @IsInt()
    @Min(1)
    @Max(Number.MAX_SAFE_INTEGER)
    videoId: number;

    @IsString()
    @IsNotEmpty()
    language: string;

    @ValidateIf((object, value) => value !== undefined)
    @IsString()
    quality?: string;
}

export class AnimeUnityDownloadRefDto implements ProviderBaseDownloadRefDto {
    providerId: 'anime-unity';
    itemId: string;

    data: AnimeUnityDownloadRefDataDto;
}
