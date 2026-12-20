import { Transform, Type } from 'class-transformer';
import {
    IsInt,
    IsNotEmpty,
    IsObject,
    IsOptional,
    IsString,
    Max,
    MaxLength,
    Min,
} from 'class-validator';

export enum SabnzbdApiMode {
    VERSION = 'version',
    GET_CONFIG = 'get_config',
    GET_CATS = 'get_cats',
    SERVER_STATS = 'server_stats',
    ADD_FILE = 'addfile',
    ADD_URL = 'addurl',
    QUEUE = 'queue',
    HISTORY = 'history',
    RETRY = 'retry',
    PAUSE = 'pause',
    RESUME = 'resume',
}

export enum SabnzbdDownloadStatus {
    UNKNOWN = 'Unknown',
    QUEUED = 'Queued',
    DOWNLOADING = 'Downloading',
    PAUSED = 'Paused',
    COMPLETED = 'Completed',
    FAILED = 'Failed',
}

export enum SabnzbdQueuePriority {
    PAUSED = 'Paused',
    LOW = 'Low',
    NORMAL = 'Normal',
    HIGH = 'High',
    FORCE = 'Force',
}

export type SabnzbdApiQuery =
    | SabnzbdVersionQueryDto
    | SabnzbdGetConfigQueryDto
    | SabnzbdGetCatsQueryDto
    | SabnzbdServerStatsQueryDto
    | SabnzbdAddFileQueryDto
    | SabnzbdAddUrlQueryDto
    | SabnzbdQueueQueryDto
    | SabnzbdQueueDeleteQueryDto
    | SabnzbdQueuePauseQueryDto
    | SabnzbdQueuePriorityQueryDto
    | SabnzbdPauseQueryDto
    | SabnzbdHistoryQueryDto
    | SabnzbdHistoryDeleteQueryDto;

export class SabnzbdBaseQueryDto {
    mode: SabnzbdApiMode;
    output: 'json';
    apikey?: string;

    [k: string]: any;
}

export class SabnzbdVersionQueryDto extends SabnzbdBaseQueryDto {
    declare mode: SabnzbdApiMode.VERSION;
}

export class SabnzbdVersionResponseDto {
    version: string;
}

export class SabnzbdGetConfigQueryDto extends SabnzbdBaseQueryDto {
    declare mode: SabnzbdApiMode.GET_CONFIG;
}

/**
 * `mode=get_cats`: list the categories.
 * @see https://sabnzbd.org/wiki/configuration/5.1/api
 */
export class SabnzbdGetCatsQueryDto extends SabnzbdBaseQueryDto {
    declare mode: SabnzbdApiMode.GET_CATS;
}

/**
 * `mode=server_stats`: the downloaded bytes.
 * @see https://sabnzbd.org/wiki/configuration/5.1/api
 */
export class SabnzbdServerStatsQueryDto extends SabnzbdBaseQueryDto {
    declare mode: SabnzbdApiMode.SERVER_STATS;
}

export class SabnzbdServerStatsResponseDto {
    /** Bytes downloaded today, this week (from Monday), this month and ever. */
    day: number;
    week: number;
    month: number;
    total: number;

    /** Per Usenet server: none here. */
    servers: Record<string, never>;
}

export class SabnzbdGetCatsResponseDto {
    /** `*` (the default category) first, then the configured ones. */
    categories: string[];
}

export class SabnzbdGetConfigResponseDto {
    config: {
        misc: {
            complete_dir: string;
            pre_check: boolean;

            enable_tv_sorting: boolean;
            tv_categories: string;

            enable_movie_sorting: boolean;
            movie_categories: string;

            enable_date_sorting: boolean;
            date_categories: string;

            history_retention: string;
            history_retention_option: 'all' | 'number';
            history_retention_number: number;
        };

        categories: Array<{
            name: string;
            dir: string;
        }>;

        sorters: Array<{
            name: string;
            type: 'tv' | 'movie' | 'date';
            cat: string;
        }>;
    };
}

/**
 * Parameters shared by `mode=addfile` and `mode=addurl`.
 */
export class SabnzbdAddQueryDto extends SabnzbdBaseQueryDto {
    @IsOptional()
    @IsString()
    @MaxLength(64)
    cat?: string;

    @Type(() => Number)
    @IsInt()
    @Min(-100)
    @Max(2)
    priority: number = -100;
}

export class SabnzbdAddFileQueryDto extends SabnzbdAddQueryDto {
    declare mode: SabnzbdApiMode.ADD_FILE;
}

/**
 * `mode=addurl`: add an NZB by URL, given in `name`.
 */
export class SabnzbdAddUrlQueryDto extends SabnzbdAddQueryDto {
    declare mode: SabnzbdApiMode.ADD_URL;

    @IsString()
    @IsNotEmpty()
    @MaxLength(8192)
    declare name: string;
}

export class SabnzbdAddFileResponseDto {
    status: boolean;
    nzo_ids: string[];
}

/**
 * `mode=queue` without `name`: list the queue.
 */
export class SabnzbdQueueQueryDto extends SabnzbdBaseQueryDto {
    declare mode: SabnzbdApiMode.QUEUE;
    declare name?: undefined;
}

/**
 * `mode=queue&name=delete`: delete items from the queue.
 * @see https://sabnzbd.org/wiki/configuration/5.1/api#queue_delete
 */
export class SabnzbdQueueDeleteQueryDto extends SabnzbdBaseQueryDto {
    declare mode: SabnzbdApiMode.QUEUE;
    declare name: 'delete';

    value: string;
    del_files?: '0' | '1';
}

export class SabnzbdQueueDeleteResponseDto {
    status: boolean;
    nzo_ids: string[];
}

/**
 * `mode=queue&name=pause|resume`: pause or resume items of the queue.
 * @see https://sabnzbd.org/wiki/configuration/5.1/api
 */
export class SabnzbdQueuePauseQueryDto extends SabnzbdBaseQueryDto {
    declare mode: SabnzbdApiMode.QUEUE;
    declare name: 'pause' | 'resume';

    value: string;
}

export class SabnzbdQueuePauseResponseDto {
    status: boolean;
    nzo_ids: string[];
}

/**
 * `mode=queue&name=priority`: change the priority of items of the queue.
 * @see https://sabnzbd.org/wiki/configuration/5.1/api
 */
export class SabnzbdQueuePriorityQueryDto extends SabnzbdBaseQueryDto {
    declare mode: SabnzbdApiMode.QUEUE;
    declare name: 'priority';

    value: string;
    /** See `DownloadPriority`. */
    value2: string;
}

export class SabnzbdQueuePriorityResponseDto {
    /** New position of the (first) item in the queue, from 0. */
    position: number;
}

/**
 * `mode=pause|resume`: pause or resume the whole queue.
 * @see https://sabnzbd.org/wiki/configuration/5.1/api
 */
export class SabnzbdPauseQueryDto extends SabnzbdBaseQueryDto {
    declare mode: SabnzbdApiMode.PAUSE | SabnzbdApiMode.RESUME;
}

export class SabnzbdPauseResponseDto {
    status: boolean;
}

export class SabnzbdQueueResponseDto {
    queue: {
        paused: boolean;
        slots: SabnzbdQueueSlotDto[];
    };
}

export class SabnzbdQueueSlotDto {
    nzo_id: string;
    filename: string;

    index: number;
    status: SabnzbdDownloadStatus;

    priority: SabnzbdQueuePriority;
    cat: string;

    timeleft: string;
    timeelapsed: string;
    mb: string;
    mbleft: string;
    /** A string, as in SABnzbd: typed clients reject a number. */
    percentage: string;
}

/**
 * `mode=history` without `name`: list the history.
 */
export class SabnzbdHistoryQueryDto extends SabnzbdBaseQueryDto {
    declare mode: SabnzbdApiMode.HISTORY;
    declare name?: undefined;
}

/**
 * `mode=history&name=delete`: delete items from the history.
 * @see https://sabnzbd.org/wiki/configuration/5.1/api#history_delete
 */
export class SabnzbdHistoryDeleteQueryDto extends SabnzbdBaseQueryDto {
    declare mode: SabnzbdApiMode.HISTORY;
    declare name: 'delete';

    value: string;
    del_files?: '0' | '1';
    archive?: '0' | '1';
}

export class SabnzbdHistoryDeleteResponseDto {
    status: boolean;
}

export class SabnzbdHistoryResponseDto {
    history: {
        slots: SabnzbdHistorySlotDto[];
    };
}

export class SabnzbdHistorySlotDto {
    nzo_id: string;

    name: string;
    nzb_name: string;

    cat: string;
    category: string;

    status: SabnzbdDownloadStatus;

    bytes: number;
    storage: string;

    fail_message: string;
    download_time: number;
}

export class SabnzbdDownloadRefDto {
    @Transform(({ value }) =>
        typeof value === 'string' ? value.trim() : value,
    )
    @IsString()
    @IsNotEmpty()
    providerId: string;

    @Transform(({ value }) =>
        typeof value === 'string' ? value.trim() : value,
    )
    @IsString()
    @IsNotEmpty()
    itemId: string;

    @Transform(({ value }) =>
        typeof value === 'string' ? value.trim() : value,
    )
    @IsString()
    @IsNotEmpty()
    @MaxLength(500)
    title: string;

    @IsObject()
    data: Record<string, unknown>;
}

export class SabnzbdUploadedFileXmlObject {
    nzb: {
        '@xmlns': string;
        head: {
            meta: {
                '@type': 'X-Private-Download-Ref';
                '#': string;
            };
        };
        file: {
            '@poster': string;
            '@date': string;
            '@subject': string;
            groups: {
                group: string;
            };
            segments: {
                segment: {
                    '@bytes': string;
                    '@number': string;
                    '#': string;
                };
            };
        };
    };
}
