import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma.service.js';
import { DownloadStatus } from '../generated/prisma/enums.js';
import { ProvidersRegistry } from '../providers/providers.registry.js';
import { DownloadEvent } from './download.types.js';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { FfmpegDownloader } from './downloaders/ffmpeg.downloader.js';
import { mkdir, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { findAncestorDir } from '../common/path.utils.js';

@Injectable()
export class DownloadWorker {
    private readonly logger = new Logger(DownloadWorker.name);

    private readonly controllers = new Map<string, AbortController>();

    constructor(
        private readonly prisma: PrismaService,
        private readonly providersRegistry: ProvidersRegistry,
        private readonly eventEmitter: EventEmitter2,
        private readonly ffmpegDownloader: FfmpegDownloader,
    ) {}

    /**
     * Abort a running download. The worker stops ffmpeg, removes the
     * temporary file and emits `DownloadEvent.CANCELLED` without touching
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
     * Run a download by claiming it, resolving the source, and downloading it using ffmpeg.
     */
    public async run(downloadId: string): Promise<void> {
        // Registered synchronously, so `cancel()` works as soon as `run()` is called.
        const controller = new AbortController();
        const { signal } = controller;
        this.controllers.set(downloadId, controller);

        let claimedDownloadId: string | undefined;
        let tempPath: string | undefined;
        let isCompleted = false;

        try {
            const download = await this.claim(downloadId);
            if (!download) {
                throw new Error(
                    `Download with ID '${downloadId}' could not be claimed. It may have already been claimed or does not exist.`,
                );
            }

            claimedDownloadId = download.id;
            tempPath = download.tempPath ?? undefined;

            const provider = this.providersRegistry.get(download.providerId);
            const source = await provider.resolveDownload(download.downloadRef);
            signal.throwIfAborted();

            if (!source) {
                throw new Error(
                    `Failed to resolve download for Download ID '${downloadId}' using Provider ID '${download.providerId}'.`,
                );
            }

            if (!download.tempPath || !download.outputPath) {
                throw new Error(
                    `Missing output paths for Download ID '${downloadId}'.`,
                );
            }

            const durationSeconds = await this.ffmpegDownloader.probeDuration(
                source,
                signal,
            );
            signal.throwIfAborted();

            const initialEstimatedBytes =
                durationSeconds !== undefined &&
                source.bandwidth !== undefined &&
                Number.isFinite(source.bandwidth) &&
                source.bandwidth > 0
                    ? BigInt(
                          Math.ceil((durationSeconds * source.bandwidth) / 8),
                      )
                    : null;

            if (durationSeconds !== undefined) {
                await this.prisma.download.update({
                    where: { id: download.id },
                    data: {
                        durationSeconds,
                        estimatedBytes: initialEstimatedBytes,
                    },
                });
            }

            await mkdir(dirname(download.tempPath), { recursive: true });

            let progressUpdate = Promise.resolve();
            let lastProgressUpdate = 0;
            let processedSeconds = 0;

            const result = await this.ffmpegDownloader.download(source, {
                outputPath: download.tempPath,
                signal,
                onProgress: (progress) => {
                    processedSeconds = Math.max(
                        processedSeconds,
                        progress.outTimeSeconds,
                    );

                    this.logger.debug(
                        `Download ${download.id}: ${progress.outputBytes} bytes`,
                    );

                    const now = Date.now();
                    if (now - lastProgressUpdate >= 3_000) {
                        lastProgressUpdate = now;
                        const currentProcessedSeconds = processedSeconds;
                        const estimatedBytes = this.estimateTotalBytes(
                            durationSeconds,
                            currentProcessedSeconds,
                            progress.outputBytes,
                        );

                        progressUpdate = progressUpdate
                            .then(async () => {
                                await this.prisma.download.update({
                                    where: { id: download.id },
                                    data: {
                                        downloadedBytes: progress.outputBytes,
                                        processedSeconds:
                                            currentProcessedSeconds,
                                        speed: progress.speed ?? null,
                                        estimatedBytes,
                                    },
                                });
                            })
                            .catch((error: unknown) => {
                                this.logger.warn(
                                    `Could not save progress for Download ID '${downloadId}': ${String(error)}`,
                                );
                            });
                    }
                },
            });

            await progressUpdate;
            signal.throwIfAborted();

            await mkdir(dirname(download.outputPath), { recursive: true });
            await rename(result.outputPath, download.outputPath);
            await this.removeTempDir(download.id, download.tempPath);

            await this.prisma.download.update({
                where: { id: download.id },
                data: {
                    status: DownloadStatus.COMPLETED,
                    outputPath: download.outputPath,
                    totalBytes: result.totalBytes,
                    estimatedBytes: null,
                    downloadedBytes: result.totalBytes,
                    processedSeconds: durationSeconds ?? processedSeconds,
                    speed: null,
                    completedAt: new Date(),
                    error: null,
                },
            });

            isCompleted = true;
        } catch (error) {
            const message =
                error instanceof Error ? error.message : String(error);

            if (signal.aborted) {
                this.logger.log(`Download with ID '${downloadId}' cancelled.`);
            } else {
                this.logger.error(
                    `Download with ID '${downloadId}' failed: ${message}`,
                    error instanceof Error ? error.stack : undefined,
                );
            }

            if (tempPath) {
                await this.removeTempDir(downloadId, tempPath);
            }

            // A cancelled download's row is deleted by whoever cancelled it.
            if (claimedDownloadId && !signal.aborted) {
                try {
                    await this.prisma.download.update({
                        where: { id: claimedDownloadId },
                        data: {
                            status: DownloadStatus.FAILED,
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
        } finally {
            this.controllers.delete(downloadId);
        }

        this.eventEmitter.emit(
            isCompleted
                ? DownloadEvent.COMPLETED
                : signal.aborted
                  ? DownloadEvent.CANCELLED
                  : DownloadEvent.FAILED,
            { downloadId },
        );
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
                downloadedBytes: 0n,
                estimatedBytes: null,
                durationSeconds: null,
                processedSeconds: 0,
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

    private estimateTotalBytes(
        durationSeconds: number | undefined,
        processedSeconds: number,
        downloadedBytes: bigint,
    ): bigint | undefined {
        if (
            durationSeconds === undefined ||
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
