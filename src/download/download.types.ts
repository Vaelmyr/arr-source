import { JsonValue } from '@prisma/client/runtime/client';
import { Download, DownloadStatus } from '../generated/prisma/client.js';

export enum DownloadEvent {
    QUEUED = 'download.queued',
    STARTED = 'download.started',
    PAUSED = 'download.paused',
    RESUMED = 'download.resumed',
    COMPLETED = 'download.completed',
    FAILED = 'download.failed',
    CANCELLED = 'download.cancelled',
}

export class DownloadDto implements Download {
    id: string;

    providerId: string;
    itemId: string;
    titleId: string;

    title: string;
    category: string | null;

    downloadRef: JsonValue;

    status: DownloadStatus;
    priority: number;

    totalBytes: bigint | null;
    estimatedBytes: bigint | null;
    downloadedBytes: bigint;
    durationSeconds: number | null;
    processedSeconds: number;
    speed: number | null;

    outputPath: string | null;
    tempPath: string | null;

    error: string | null;

    createdAt: Date;
    updatedAt: Date;
    startedAt: Date | null;
    completedAt: Date | null;
}

export class DownloadEventPayload {
    downloadId: string;
}

export class DownloadResultDto {
    outputPath: string;
    totalBytes: bigint;
}

export class DownloadOptionsDto {
    outputPath: string;
    onProgress?: (progress: DownloadProgressDto) => void;
    signal?: AbortSignal;
}

export class DownloadProgressDto {
    outputBytes: bigint;
    outTimeSeconds: number;
    speed?: number;
}
