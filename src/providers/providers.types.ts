export const SEARCH_PROVIDERS = Symbol('SEARCH_PROVIDERS');

/**
 * The Inertia page data embedded in the HTML pages (`data-page` attribute).
 */
export class InertiaPageDto<TProps> {
    props: TProps;

    /** Asset version of the Inertia app, sent back to get the next pages as JSON. */
    version?: string;
}

export class ProviderMediaDto {
    type: 'tv' | 'movie';

    id: string;

    canonicalTitle: string;
    aliases: string[];

    /** Release year, only for movies. */
    year?: number;

    tvdbId?: number;
    tmdbId?: number;
    imdbId?: string;
}

export class ProviderBaseDownloadRefDto {
    providerId: string;
    itemId: string;

    data: unknown;
}

export class ProviderReleaseDto<TDownloadRefDto = ProviderBaseDownloadRefDto> {
    id: string;
    providerId: string;

    mediaType: 'tv' | 'movie';

    title: string;
    episodeTitle?: string;

    /** Release year, only for movies: part of the release title. */
    year?: number;

    seasonNumber?: number;
    episodeNumber?: string | number;

    size?: number;
    quality?: string;

    publishedAt?: Date;

    tvdbId?: number;
    tmdbId?: number;
    imdbId?: string;

    /** ISO 639-2 codes (e.g. `ita`, `eng`), default audio track first. */
    audioLanguages: string[];
    /** ISO 639-2 codes (e.g. `ita`, `eng`). */
    subtitleLanguages: string[];

    downloadRef: TDownloadRefDto;
}
