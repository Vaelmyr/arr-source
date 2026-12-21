import { HlsStreamAudioTrackDto } from '../../extractors/extractors.types.js';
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

export enum StreamingCommunityLocale {
    IT = 'it',
    EN = 'en',
}

export class StreamingCommunityMediaDto {
    id: number;
    slug: string;
    name: string;

    type: 'tv' | 'movie';
    quality?: string;

    /** Only in the title page. */
    tmdb_id?: number | string | null;
    imdb_id?: string | null;
    original_name?: string | null;

    /** Only in the title page. */
    release_date?: string | null;
    /** Only in the title page, in minutes. */
    runtime?: number | null;
    uploaded_at?: string | null;
    created_at?: string | null;
    updated_at?: string | null;

    /** Only in the title, archive and browse pages. */
    seasons_count?: number;
    /** The release date for movies; also in the search results. */
    last_air_date?: string;
}

export class StreamingCommunitySeasonDto {
    id: number;
    number: number;
    title_id: number;

    name?: string;
    plot?: string;

    episodes: Array<StreamingCommunityEpisodeDto>;
}

export class StreamingCommunityEpisodeDto {
    id: number;
    scws_id: number;
    season_id: number;
    number: number | string;

    name?: string;
    plot?: string;

    quality?: string;
    size?: number;
    /** In minutes. */
    duration?: number;

    created_at?: string;
    updated_at?: string;
    uploaded_at?: string;
}
export class StreamingCommunitySearchResponseDto {
    data: StreamingCommunityMediaDto[];

    current_page?: number;
    last_page?: number;
}

export class StreamingCommunityReleaseDto {
    type: 'movie' | 'episode';

    id: string;
    titleId: string;
    /** Only for episodes. */
    episodeId?: number;

    mediaTitle: string;
    episodeTitle?: string;

    /** Only for movies. */
    year?: number;
    tmdbId?: number;
    imdbId?: string;

    seasonNumber?: number;
    episodeNumber?: string | number;

    quality?: string;
    /** Estimated, in bytes. */
    size?: number;

    publishedAt?: Date;

    streamUrl: string;
    audioTracks?: HlsStreamAudioTrackDto[];
    subtitleTracks?: HlsStreamAudioTrackDto[];
    muxedAudioLanguage?: string;
}

/**
 * The Inertia page data embedded in the HTML pages (`data-page` attribute).
 */
export class StreamingCommunityPageJsonDto<TProps> {
    props: TProps;

    /** Asset version of the Inertia app, sent back to get the next pages as JSON. */
    version?: string;
}

export class StreamingCommunityDownloadRefDataDto {
    @IsIn(['episode', 'movie'])
    type: 'episode' | 'movie';

    @IsString()
    @IsNotEmpty()
    titleId: string;

    /** Only for episodes. */
    @ValidateIf(
        (object: StreamingCommunityDownloadRefDataDto) =>
            object.type === 'episode',
    )
    @IsInt()
    @Min(1)
    @Max(Number.MAX_SAFE_INTEGER)
    episodeId?: number;

    @ValidateIf((object, value) => value !== undefined)
    @IsString()
    quality?: string;
}

export class StreamingCommunityDownloadRefDto implements ProviderBaseDownloadRefDto {
    providerId: 'streaming-community';
    itemId: string;

    data: StreamingCommunityDownloadRefDataDto;
}
