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
    ADD_FILE = 'addfile',
    QUEUE = 'queue',
    HISTORY = 'history',
    RETRY = 'retry',
}

export enum SabnzbdDownloadStatus {
    UNKNOWN = 'Unknown',
    QUEUED = 'Queued',
    DOWNLOADING = 'Downloading',
    PAUSED = 'Paused',
    COMPLETED = 'Completed',
    FAILED = 'Failed',
}

export enum SabnzbdDownloadPriority {
    DEFAULT = -100,
    PAUSED = -2,
    LOW = -1,
    NORMAL = 0,
    HIGH = 1,
    FORCE = 2,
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
    | SabnzbdAddFileQueryDto
    | SabnzbdQueueQueryDto
    | SabnzbdQueueDeleteQueryDto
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

export class SabnzbdAddFileQueryDto extends SabnzbdBaseQueryDto {
    declare mode: SabnzbdApiMode.ADD_FILE;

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
    percentage: number;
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
