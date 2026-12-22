import { Logger } from '@nestjs/common';
import { plainToInstance, Transform, Type } from 'class-transformer';
import {
    ArrayNotEmpty,
    IsBoolean,
    IsIn,
    IsInt,
    IsNotEmpty,
    IsOptional,
    IsPort,
    IsString,
    IsUrl,
    Matches,
    Min,
    validateSync,
} from 'class-validator';
import path from 'node:path';

const logger = new Logger('Configuration');

export const configuration = () => ({
    /**
     * This is the internal download directory for SABnzbd,
     * in case the app is not running in a container
     */
    SABNZBD_INTERNAL_DOWNLOAD_DIR: path.resolve(
        process.env.DATA_ROOT ?? '.dev/data',
        'downloads',
    ),

    /**
     * This is the download directory shared to the *arr stack
     */
    SABNZBD_EXTERNAL_DOWNLOAD_DIR:
        process.env.DOWNLOAD_DIR ?? '/data/downloads',
});

export class EnvConfigDto {
    @IsOptional()
    @IsPort()
    PORT?: string;

    @IsOptional()
    @IsUrl({
        protocols: ['http', 'https'],
        require_protocol: true,
        require_tld: false,
    })
    APP_BASE_URL?: string;

    @IsString()
    @IsNotEmpty()
    DATABASE_URL: string;

    @IsString()
    @IsNotEmpty()
    API_KEY: string;

    @IsOptional()
    @IsString()
    @IsNotEmpty()
    DATA_ROOT?: string;

    @IsOptional()
    @IsString()
    @IsNotEmpty()
    DOWNLOAD_DIR?: string;

    /**
     * Number of downloads running at the same time.
     */
    @Type(() => Number)
    @IsInt()
    @Min(1)
    MAX_CONCURRENT_DOWNLOADS: number = 1;

    /**
     * SABnzbd categories exposed to Sonarr/Radarr, comma-separated
     * (e.g. `tv,movies`). The first one is used when a download has none.
     */
    @Transform(({ value }: { value: unknown }) => parseList(value))
    @ArrayNotEmpty()
    @Matches(/^[\w-]+$/, { each: true })
    SABNZBD_CATEGORIES: string[] = ['tv'];

    /**
     * Number of HLS segments downloaded in parallel by each download.
     */
    @Type(() => Number)
    @IsInt()
    @Min(1)
    DOWNLOAD_SEGMENT_CONCURRENCY: number = 4;

    /**
     * Number of retries for a failed segment, playlist or key request.
     */
    @Type(() => Number)
    @IsInt()
    @Min(0)
    DOWNLOAD_SEGMENT_RETRIES: number = 3;

    /**
     * Maximum number of HLS requests (segments, playlists, keys) to the same
     * host at a time, shared by all the downloads. It is halved when the host
     * answers 429/503 and grows back over time.
     */
    @Type(() => Number)
    @IsInt()
    @Min(1)
    DOWNLOAD_HOST_MAX_CONCURRENCY: number = 8;

    /**
     * How long to stop sending HLS requests to a host after it answers
     * 429/503, in seconds. A longer `Retry-After` wins.
     */
    @Type(() => Number)
    @IsInt()
    @Min(0)
    DOWNLOAD_HOST_THROTTLE_PAUSE_SECONDS: number = 10;

    /**
     * After a 429/503, the concurrent HLS requests allowed to the host grow
     * by one every this many seconds without another one, up to
     * `DOWNLOAD_HOST_MAX_CONCURRENCY`.
     */
    @Type(() => Number)
    @IsInt()
    @Min(1)
    DOWNLOAD_HOST_RECOVERY_SECONDS: number = 30;

    /**
     * Maximum duration of a single segment, playlist or key request, in seconds.
     */
    @Type(() => Number)
    @IsInt()
    @Min(1)
    DOWNLOAD_SEGMENT_TIMEOUT_SECONDS: number = 30;

    /**
     * How many times in a row a download may re-resolve its source when the
     * stream token expires (HTTP 401/403/404/410), without downloading anything
     * in between. Long downloads may refresh any number of times overall.
     */
    @Type(() => Number)
    @IsInt()
    @Min(0)
    DOWNLOAD_SOURCE_REFRESH_LIMIT: number = 3;

    /**
     * How many times a download is retried after a temporary failure of the
     * site (HTTP 429/5xx, or the site cooling down after one), resuming from
     * the segments already downloaded, before it is marked as failed.
     */
    @Type(() => Number)
    @IsInt()
    @Min(0)
    DOWNLOAD_RETRIES: number = 3;

    /**
     * Wait before the first retry of a download, in seconds, doubled at every
     * retry. It lasts at least until the site's cooldown ends.
     */
    @Type(() => Number)
    @IsInt()
    @Min(0)
    DOWNLOAD_RETRY_DELAY_SECONDS: number = 60;

    /**
     * Delete the temporary files of a download when it fails.
     * When `false`, they are kept in `.partial/<id>/` until the history item is deleted.
     */
    @Transform(({ value }: { value: unknown }) => parseBoolean(value))
    @IsBoolean()
    DELETE_FILES_ON_FAILURE: boolean = true;

    /**
     * Kill ffmpeg when muxing a download reports no progress for this long, in seconds.
     */
    @Type(() => Number)
    @IsInt()
    @Min(1)
    DOWNLOAD_MUX_STALL_TIMEOUT_SECONDS: number = 60;

    // How long the responses of the sites are cached, in seconds, by kind
    // (`0` disables the cache of that kind). Downloads never use the cache:
    // they always resolve a fresh stream.

    /** Search results of the provider sites. */
    @Type(() => Number)
    @IsInt()
    @Min(0)
    CACHE_SEARCH_TTL_SECONDS: number = 3600;

    /** Title pages (IDs and original name of a media). */
    @Type(() => Number)
    @IsInt()
    @Min(0)
    CACHE_TITLE_TTL_SECONDS: number = 86400;

    /**
     * Season pages (episode lists) and the TMDB seasons of the TV shows:
     * new episodes and seasons show up at most this late.
     */
    @Type(() => Number)
    @IsInt()
    @Min(0)
    CACHE_SEASON_TTL_SECONDS: number = 900;

    /** Latest releases of the sites, for the RSS feed. */
    @Type(() => Number)
    @IsInt()
    @Min(0)
    CACHE_LATEST_TTL_SECONDS: number = 600;

    /** Streams of an episode or movie (qualities, audio and subtitle tracks). */
    @Type(() => Number)
    @IsInt()
    @Min(0)
    CACHE_EPISODE_TTL_SECONDS: number = 21600;

    /**
     * The anime mapping lists (anime IDs, TVDB seasons and episodes),
     * downloaded again when they expire.
     */
    @Type(() => Number)
    @IsInt()
    @Min(1)
    CACHE_ANIME_MAPPING_TTL_SECONDS: number = 86400;

    /** TMDB responses (IDs and titles). */
    @Type(() => Number)
    @IsInt()
    @Min(0)
    CACHE_METADATA_TTL_SECONDS: number = 86400;

    /**
     * Maximum number of requests to the same site at a time, shared by all
     * the searches and downloads.
     */
    @Type(() => Number)
    @IsInt()
    @Min(1)
    SITE_MAX_CONCURRENT_REQUESTS: number = 2;

    /**
     * Minimum time between the start of two requests to the same site, in
     * milliseconds, plus a random delay up to `SITE_REQUEST_JITTER_MS`.
     */
    @Type(() => Number)
    @IsInt()
    @Min(0)
    SITE_REQUEST_INTERVAL_MS: number = 200;

    @Type(() => Number)
    @IsInt()
    @Min(0)
    SITE_REQUEST_JITTER_MS: number = 200;

    /**
     * How long to stop sending requests to a site after it answers 403, 429
     * or 503 (blocked or rate limited), in seconds. A longer `Retry-After` wins.
     */
    @Type(() => Number)
    @IsInt()
    @Min(0)
    SITE_COOLDOWN_SECONDS: number = 300;

    /**
     * Number of recently aired TV shows included in a browse search
     * (the RSS feed requested by Sonarr without a query).
     */
    @Type(() => Number)
    @IsInt()
    @Min(1)
    BROWSE_SERIES_LIMIT: number = 10;

    /**
     * Number of latest episodes per TV show included in a browse search,
     * and in a search without a season (e.g. by title only).
     */
    @Type(() => Number)
    @IsInt()
    @Min(1)
    BROWSE_EPISODES_PER_SERIES: number = 2;

    /**
     * Number of movies added last included in a browse search
     * (the RSS feed requested by Radarr without a query).
     */
    @Type(() => Number)
    @IsInt()
    @Min(1)
    BROWSE_MOVIES_LIMIT: number = 10;

    /**
     * TMDB API key (v3) or API Read Access Token (v4). When set, searches by
     * ID (tvdbid, imdbid, tmdbid) are enabled: the IDs are resolved to the
     * titles to search on the providers, and results are matched by ID.
     * An empty value disables it, like a missing one.
     */
    @IsOptional()
    @Transform(({ value }: { value: unknown }) =>
        typeof value === 'string' && value.trim() === '' ? undefined : value,
    )
    @IsString()
    @IsNotEmpty()
    TMDB_API_KEY?: string;

    /**
     * Language of the titles requested to TMDB, as `language-COUNTRY`
     * (e.g. `it-IT`): it should match the language of the providers' titles.
     * The country selects the alternative titles to search.
     */
    @Matches(/^[a-z]{2}-[A-Z]{2}$/)
    TMDB_LANGUAGE: string = 'it-IT';

    /**
     * Base URL of the TMDB API.
     */
    @IsUrl({ protocols: ['http', 'https'], require_protocol: true })
    TMDB_URL: string = 'https://api.themoviedb.org/3';

    /**
     * List of the IDs of each anime on the anime and media databases
     * (AniList, AniDB, TVDB, TMDB), from Fribb/anime-lists.
     */
    @IsUrl({ protocols: ['http', 'https'], require_protocol: true })
    ANIME_ID_MAPPING_URL: string =
        'https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-full.json';

    /**
     * List of the TVDB season and episodes of each AniDB anime,
     * from Anime-Lists/anime-lists.
     */
    @IsUrl({ protocols: ['http', 'https'], require_protocol: true })
    ANIME_EPISODE_MAPPING_URL: string =
        'https://raw.githubusercontent.com/Anime-Lists/anime-lists/master/anime-list-master.xml';

    /**
     * Base URL of StreamingCommunity, whose domain changes from time to time.
     */
    @IsUrl({ protocols: ['http', 'https'], require_protocol: true })
    STREAMING_COMMUNITY_URL: string = 'https://streamingcommunityz.here';

    /**
     * Locale of the StreamingCommunity pages (`it` or `en`): it sets the
     * language of the titles and of the episode names.
     */
    @IsIn(['it', 'en'])
    STREAMING_COMMUNITY_LOCALE: string = 'it';

    /**
     * ISO 639-2 code of the audio of the StreamingCommunity streams without
     * separate audio tracks (audio inside the video), used in the release
     * titles and in the downloaded files.
     */
    @Matches(/^[a-z]{3}$/)
    STREAMING_COMMUNITY_AUDIO_LANGUAGE: string = 'ita';

    /**
     * Base URL of AnimeUnity, whose domain changes from time to time.
     */
    @IsUrl({ protocols: ['http', 'https'], require_protocol: true })
    ANIMEUNITY_URL: string = 'https://animeunity.cv';

    /**
     * Base URL of VixCloud, the video host used by StreamingCommunity and AnimeUnity.
     */
    @IsUrl({ protocols: ['http', 'https'], require_protocol: true })
    VIXCLOUD_URL: string = 'https://vixcloud.cc';
}

function parseList(value: unknown): unknown {
    if (typeof value !== 'string') {
        return value;
    }

    return value
        .split(',')
        .map((item) => item.trim())
        .filter((item) => item !== '');
}

function parseBoolean(value: unknown): unknown {
    if (typeof value !== 'string') {
        return value;
    }

    const normalized = value.trim().toLowerCase();

    if (['true', '1', 'yes'].includes(normalized)) {
        return true;
    }

    if (['false', '0', 'no'].includes(normalized)) {
        return false;
    }

    return value;
}

export const validateEnv = (
    config: Record<string, unknown>,
): Record<string, unknown> => {
    const env = plainToInstance(EnvConfigDto, config);

    const errors = validateSync(env);

    if (errors.length > 0) {
        throw new Error(
            `Invalid environment variables: ${errors.map((error) => error.property).join(', ')}`,
        );
    }

    logger.log('Environment variables validated successfully');

    // Return the converted values (numbers, booleans) and defaults, so that
    // `ConfigService.get` doesn't return the raw strings of `process.env`.
    return { ...config, ...env };
};
