import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { isAxiosError } from 'axios';
import { mkdir, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { SiteCooldownError } from '../throttle/site-throttle.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { DownloadStatus } from '../generated/prisma/enums.js';
import { ProvidersRegistry } from '../providers/providers.registry.js';
import { findAncestorDir } from '../common/path.utils.js';
import { DownloadEvent } from './download.types.js';
import { FfmpegMuxer } from './hls/ffmpeg.muxer.js';
import { HlsHttpError } from './hls/hls-http.client.js';
import { HlsPlaylistLoader } from './hls/hls-playlist.loader.js';
import { HlsSegmentDownloader } from './hls/hls-segment.downloader.js';
import {
    getTrackDuration,
    type HlsDownloadProgress,
    type HlsSource,
    HlsTrackKind,
} from './hls/hls.types.js';

/**
 * HTTP statuses of a site that is temporarily unavailable or rate limiting us,
 * after which a download is retried.
 */
const TEMPORARY_STATUSES = new Set([429, 500, 502, 503, 504]);

/**
 * Abort reason of the downloads interrupted by an application shutdown:
 * their rows stay `DOWNLOADING` and their files are kept, so that they
 * are re-queued and resumed on the next start.
 */
class ShutdownAbortError extends Error {
    constructor() {
        super('Application shutdown');
        this.name = ShutdownAbortError.name;
    }
}

/**
 * Abort reason of the downloads paused while running: their files are kept
 * and their rows go back to `QUEUED`, unless already set to `PAUSED`.
 */
class InterruptAbortError extends Error {
    constructor() {
        super('Download interrupted');
        this.name = InterruptAbortError.name;
    }
}

@Injectable()
export class DownloadWorker implements OnModuleDestroy {
    private readonly logger = new Logger(DownloadWorker.name);

    private readonly controllers = new Map<string, AbortController>();
    private readonly runs = new Map<string, Promise<void>>();
    private isShuttingDown = false;

    private readonly deleteFilesOnFailure: boolean;
    private readonly retries: number;
    private readonly retryDelayMs: number;

    constructor(
        private readonly prisma: PrismaService,
        private readonly providersRegistry: ProvidersRegistry,
        private readonly eventEmitter: EventEmitter2,
        private readonly playlistLoader: HlsPlaylistLoader,
        private readonly segmentDownloader: HlsSegmentDownloader,
        private readonly muxer: FfmpegMuxer,
        config: ConfigService,
    ) {
        this.deleteFilesOnFailure = config.getOrThrow<boolean>(
            'DELETE_FILES_ON_FAILURE',
        );
        this.retries = config.getOrThrow<number>('DOWNLOAD_RETRIES');
        this.retryDelayMs =
            config.getOrThrow<number>('DOWNLOAD_RETRY_DELAY_SECONDS') * 1000;
    }

    /**
     * Interrupt the running downloads, keeping their files so they are resumed
     * on the next start, and wait for them to stop.
     */
    async onModuleDestroy(): Promise<void> {
        this.isShuttingDown = true;

        if (this.controllers.size > 0) {
            this.logger.log(
                `Interrupting ${this.controllers.size} running download(s), they will resume on the next start.`,
            );
        }

        for (const controller of this.controllers.values()) {
            controller.abort(new ShutdownAbortError());
        }

        await Promise.allSettled(this.runs.values());
    }

    /**
     * Abort a running download. The worker stops it, removes its temporary
     * files and emits `DownloadEvent.CANCELLED` without touching
     * the database row, which is owned by the caller.
     *
     * @returns `true` if the download was running and has been aborted.
     */
    public cancel(downloadId: string): boolean {
        const controller = this.controllers.get(downloadId);

        if (!controller) {
            return false;
        }

        this.logger.debug(`Cancelling download ${downloadId}`);
        controller.abort();

        return true;
    }

    /**
     * Stop a running download keeping its files, so that it resumes from the
     * segments already downloaded. The worker emits `DownloadEvent.INTERRUPTED`
     * once it has stopped.
     *
     * @returns `true` if the download was running and has been interrupted.
     */
    public interrupt(downloadId: string): boolean {
        const controller = this.controllers.get(downloadId);

        if (!controller) {
            return false;
        }

        this.logger.debug(`Interrupting download ${downloadId}`);
        controller.abort(new InterruptAbortError());

        return true;
    }

    /**
     * Run a download: claim it, resolve its source, download the missing
     * segments (resuming a previous attempt) and mux them with ffmpeg.
     */
    public run(downloadId: string): Promise<void> {
        if (this.isShuttingDown) {
            return Promise.resolve();
        }

        const run = this.execute(downloadId).finally(() => {
            this.runs.delete(downloadId);
        });

        this.runs.set(downloadId, run);

        return run;
    }

    private async execute(downloadId: string): Promise<void> {
        // Registered synchronously, so `cancel()` works as soon as `run()` is called.
        const controller = new AbortController();
        const { signal } = controller;
        this.controllers.set(downloadId, controller);

        let claimedDownloadId: string | undefined;
        let tempPath: string | undefined;
        let outcome: DownloadEvent;

        try {
            const download = await this.claim(downloadId);
            if (!download) {
                throw new Error(
                    `Download with ID '${downloadId}' could not be claimed. It may have already been claimed or does not exist.`,
                );
            }

            claimedDownloadId = download.id;
            tempPath = download.tempPath ?? undefined;

            if (!download.tempPath || !download.outputPath) {
                throw new Error(
                    `Missing output paths for Download ID '${downloadId}'.`,
                );
            }

            const tempDir = findAncestorDir(download.tempPath, download.id);
            if (!tempDir) {
                throw new Error(
                    `Temporary path of Download ID '${downloadId}' is not inside its own directory.`,
                );
            }

            const provider = this.providersRegistry.get(download.providerId);

            const resolveSource = async (): Promise<HlsSource> => {
                const stream = await provider.resolveDownload(
                    download.downloadRef,
                    signal,
                );

                if (!stream) {
                    throw new Error(
                        `Failed to resolve download for Download ID '${downloadId}' using Provider ID '${download.providerId}'.`,
                    );
                }

                return this.playlistLoader.load(stream, signal);
            };

            let progressUpdate = Promise.resolve();
            let lastProgressUpdate = 0;

            const onProgress = (progress: HlsDownloadProgress) => {
                const now = Date.now();
                if (now - lastProgressUpdate < 3_000) {
                    return;
                }

                lastProgressUpdate = now;

                this.logger.debug(
                    `Download ${download.id}: ${progress.completedSeconds.toFixed(0)}/${progress.totalSeconds.toFixed(0)}s, ${progress.downloadedBytes} bytes`,
                );

                progressUpdate = progressUpdate
                    .then(async () => {
                        await this.prisma.download.update({
                            where: { id: download.id },
                            data: {
                                downloadedBytes: progress.downloadedBytes,
                                processedSeconds: progress.completedSeconds,
                                speed: progress.speed ?? null,
                                estimatedBytes: this.estimateTotalBytes(
                                    progress.totalSeconds,
                                    progress.completedSeconds,
                                    progress.downloadedBytes,
                                ),
                            },
                        });
                    })
                    .catch((error: unknown) => {
                        this.logger.warn(
                            `Could not save progress for Download ID '${downloadId}': ${String(error)}`,
                        );
                    });
            };

            let source: HlsSource;
            let durationSeconds: number;
            let localTracks: Awaited<
                ReturnType<HlsSegmentDownloader['download']>
            >;

            for (let attempt = 0; ; attempt++) {
                try {
                    source = await resolveSource();
                    signal.throwIfAborted();

                    durationSeconds = await this.saveEstimates(
                        download.id,
                        source,
                    );

                    localTracks = await this.segmentDownloader.download(
                        source,
                        {
                            dir: tempDir,
                            signal,
                            refresh: resolveSource,
                            onProgress,
                        },
                    );
                    break;
                } catch (error) {
                    const delayMs = this.getRetryDelay(error, attempt);

                    if (signal.aborted || delayMs === undefined) {
                        throw error;
                    }

                    this.logger.warn(
                        `Download ${download.id} hit a temporary error (${String(error)}), retrying in ${Math.round(delayMs / 1000)}s (${attempt + 1}/${this.retries})`,
                    );

                    await this.prisma.download.update({
                        where: { id: download.id },
                        data: { speed: null },
                    });

                    await sleep(delayMs, undefined, { signal });
                }
            }

            await progressUpdate;
            signal.throwIfAborted();

            this.logger.debug(`Download ${download.id}: muxing tracks`);

            const totalBytes = await this.muxer.mux(
                localTracks,
                source.stream,
                download.tempPath,
                signal,
            );
            signal.throwIfAborted();

            await mkdir(dirname(download.outputPath), { recursive: true });
            await rename(download.tempPath, download.outputPath);
            await this.removeTempDir(download.id, download.tempPath);

            await this.prisma.download.update({
                where: { id: download.id },
                data: {
                    status: DownloadStatus.COMPLETED,
                    outputPath: download.outputPath,
                    totalBytes,
                    estimatedBytes: null,
                    downloadedBytes: totalBytes,
                    processedSeconds: durationSeconds,
                    speed: null,
                    completedAt: new Date(),
                    error: null,
                },
            });

            outcome = DownloadEvent.COMPLETED;
        } catch (error) {
            outcome = await this.handleError(
                error,
                signal,
                downloadId,
                claimedDownloadId,
                tempPath,
            );
        } finally {
            this.controllers.delete(downloadId);
        }

        // Nothing to schedule while shutting down.
        if (!(signal.reason instanceof ShutdownAbortError)) {
            this.eventEmitter.emit(outcome, { downloadId });
        }
    }

    /**
     * Clean up after an interrupted download, returning the event to emit.
     */
    private async handleError(
        error: unknown,
        signal: AbortSignal,
        downloadId: string,
        claimedDownloadId: string | undefined,
        tempPath: string | undefined,
    ): Promise<DownloadEvent> {
        // Interrupted by a shutdown: keep the row and the files to resume later.
        if (signal.reason instanceof ShutdownAbortError) {
            this.logger.log(
                `Download with ID '${downloadId}' interrupted, it will resume on the next start.`,
            );
            return DownloadEvent.CANCELLED;
        }

        // Paused: keep the files and give the download back to the queue,
        // unless it has been paused on its own (its row is already `PAUSED`).
        if (signal.reason instanceof InterruptAbortError) {
            this.logger.log(`Download with ID '${downloadId}' interrupted.`);

            try {
                await this.prisma.download.updateMany({
                    where: {
                        id: downloadId,
                        status: DownloadStatus.DOWNLOADING,
                    },
                    data: { status: DownloadStatus.QUEUED, speed: null },
                });
            } catch (updateError) {
                this.logger.error(
                    `Could not re-queue download '${downloadId}': ${String(updateError)}`,
                );
            }

            return DownloadEvent.INTERRUPTED;
        }

        // Cancelled: the row is deleted by whoever cancelled it.
        if (signal.aborted) {
            this.logger.log(`Download with ID '${downloadId}' cancelled.`);

            if (tempPath) {
                await this.removeTempDir(downloadId, tempPath);
            }

            return DownloadEvent.CANCELLED;
        }

        const message = error instanceof Error ? error.message : String(error);

        this.logger.error(
            `Download with ID '${downloadId}' failed: ${message}`,
            error instanceof Error ? error.stack : undefined,
        );

        if (tempPath && this.deleteFilesOnFailure) {
            await this.removeTempDir(downloadId, tempPath);
        }

        if (claimedDownloadId) {
            try {
                await this.prisma.download.update({
                    where: { id: claimedDownloadId },
                    data: {
                        status: DownloadStatus.FAILED,
                        speed: null,
                        completedAt: new Date(),
                        error: message,
                    },
                });
            } catch (updateError) {
                this.logger.error(
                    `Could not mark download '${downloadId}' as failed: ${String(updateError)}`,
                );
            }
        }

        return DownloadEvent.FAILED;
    }

    /**
     * Remove the temporary directory of a download (`.partial/<id>/`),
     * or just the temporary file if it is not inside a per-download directory.
     * Errors are logged, not thrown: cleanup must not change the download outcome.
     */
    private async removeTempDir(
        downloadId: string,
        tempPath: string,
    ): Promise<void> {
        const target = findAncestorDir(tempPath, downloadId) ?? tempPath;

        try {
            await rm(target, { recursive: true, force: true });
        } catch (error) {
            this.logger.warn(
                `Could not remove temporary files for Download ID '${downloadId}': ${String(error)}`,
            );
        }
    }

    /**
     * Mark a queued download as `DOWNLOADING`. The progress is not reset:
     * a resumed download starts from the segments already on disk.
     */
    private async claim(downloadId: string) {
        const result = await this.prisma.download.updateMany({
            where: {
                id: downloadId,
                status: DownloadStatus.QUEUED,
            },
            data: {
                status: DownloadStatus.DOWNLOADING,
                startedAt: new Date(),
                completedAt: null,
                error: null,
                speed: null,
            },
        });

        if (result.count !== 1) {
            return;
        }

        return this.prisma.download.findUniqueOrThrow({
            where: { id: downloadId },
        });
    }

    /**
     * Save the duration and the estimated size of a download from its source,
     * returning the duration in seconds.
     */
    private async saveEstimates(
        downloadId: string,
        source: HlsSource,
    ): Promise<number> {
        const video = source.tracks.find(
            (track) => track.kind === HlsTrackKind.VIDEO,
        );
        const durationSeconds = video ? getTrackDuration(video) : 0;
        const { bandwidth } = source.stream;

        await this.prisma.download.update({
            where: { id: downloadId },
            data: {
                durationSeconds,
                estimatedBytes:
                    bandwidth !== undefined &&
                    Number.isFinite(bandwidth) &&
                    bandwidth > 0
                        ? BigInt(Math.ceil((durationSeconds * bandwidth) / 8))
                        : null,
            },
        });

        return durationSeconds;
    }

    /**
     * How long to wait before retrying a download that failed with `error`
     * at the given attempt, or `undefined` if it must not be retried: only
     * temporary failures of the site are, at most `DOWNLOAD_RETRIES` times.
     */
    private getRetryDelay(error: unknown, attempt: number): number | undefined {
        if (attempt >= this.retries) {
            return undefined;
        }

        const backoffMs = this.retryDelayMs * 2 ** attempt;

        for (
            let current: unknown = error;
            current instanceof Error;
            current = current.cause
        ) {
            if (current instanceof SiteCooldownError) {
                return Math.max(
                    backoffMs,
                    current.until.getTime() - Date.now(),
                );
            }

            const status =
                current instanceof HlsHttpError
                    ? current.status
                    : isAxiosError(current)
                      ? current.response?.status
                      : undefined;

            if (status !== undefined && TEMPORARY_STATUSES.has(status)) {
                return backoffMs;
            }
        }

        return undefined;
    }

    private estimateTotalBytes(
        durationSeconds: number,
        processedSeconds: number,
        downloadedBytes: bigint,
    ): bigint | undefined {
        if (
            durationSeconds <= 0 ||
            processedSeconds < 30 ||
            downloadedBytes <= 0n
        ) {
            return undefined;
        }

        if (downloadedBytes > BigInt(Number.MAX_SAFE_INTEGER)) {
            return downloadedBytes;
        }

        const currentBytes = Number(downloadedBytes);
        const estimatedBytes = Math.ceil(
            (currentBytes * durationSeconds) / processedSeconds,
        );

        return BigInt(Math.max(currentBytes, estimatedBytes));
    }
}
