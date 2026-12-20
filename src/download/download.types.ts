import { JsonValue } from '@prisma/client/runtime/client';
import { Download, DownloadStatus } from '../generated/prisma/client.js';

export enum DownloadEvent {
    QUEUED = 'download.queued',
    STARTED = 'download.started',
    /** The worker stopped a download keeping its files, to resume it later. */
    INTERRUPTED = 'download.interrupted',
    COMPLETED = 'download.completed',
    FAILED = 'download.failed',
    CANCELLED = 'download.cancelled',
}

export class DownloadDto implements Download {
    id: string;

    providerId: string;
    itemId: string;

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

export class DownloadQueuedEventPayload extends DownloadEventPayload {
    /** See `DownloadPriority`. */
    priority: number;
    /** Run order among the downloads with the same priority: lowest first. */
    order: number;
}
