import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { DownloadEvent, DownloadEventPayload } from './download.types.js';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service.js';
import { DownloadStatus } from '../generated/prisma/enums.js';
import { DownloadWorker } from './download.worker.js';

//TODO: Implement a PriorityQueue instead of using a Set for pending downloads, to allow prioritization of downloads based on the priority returned by the `addfile`
@Injectable()
export class DownloadScheduler implements OnApplicationBootstrap {
    private readonly logger = new Logger(DownloadScheduler.name);

    private readonly MAX_CONCURRENT_DOWNLOADS: number = 1;

    private pending = new Set<string>();
    private running = new Set<string>();

    constructor(
        private readonly config: ConfigService,
        private readonly prisma: PrismaService,
        private readonly eventEmitter: EventEmitter2,
        private readonly worker: DownloadWorker,
    ) {
        this.MAX_CONCURRENT_DOWNLOADS = this.config.get<number>(
            'MAX_CONCURRENT_DOWNLOADS',
            1,
        );
    }

    async onApplicationBootstrap() {
        // Downloads left in `DOWNLOADING` were interrupted by a shutdown/crash:
        // reset them to `QUEUED` so the worker can claim and resume them
        // from the segments already downloaded.
        const interrupted = await this.prisma.download.updateMany({
            where: { status: DownloadStatus.DOWNLOADING },
            data: { status: DownloadStatus.QUEUED },
        });

        if (interrupted.count > 0) {
            this.logger.warn(
                `Re-queued ${interrupted.count} interrupted download(s).`,
            );
        }

        const downloads = await this.prisma.download.findMany({
            select: {
                id: true,
            },
            where: {
                status: DownloadStatus.QUEUED,
            },
            orderBy: {
                createdAt: 'asc',
            },
        });

        this.logger.debug(`Found ${downloads.length} downloads to reconcile.`);

        for (const download of downloads) {
            this.enqueue(download.id);
        }
    }

    public enqueue(downloadId: string): void {
        this.logger.debug(`Enqueuing download with ID '${downloadId}'`);
        this.eventEmitter.emit(DownloadEvent.QUEUED, { downloadId });
    }

    @OnEvent(DownloadEvent.QUEUED)
    handleQueued({ downloadId }: DownloadEventPayload): void {
        if (this.pending.has(downloadId)) {
            this.logger.warn(
                `Download ${downloadId} is already in the pending queue.`,
            );
            return;
        }

        if (this.running.has(downloadId)) {
            this.logger.warn(`Download ${downloadId} is already running.`);
            return;
        }

        this.logger.debug(
            `Adding download ${downloadId} to the pending queue.`,
        );

        this.pending.add(downloadId);
        this.schedule();
    }

    /**
     * Remove a download from the pending queue, or abort it if it is running.
     * The running slot is released when the worker emits `DownloadEvent.CANCELLED`.
     */
    public cancel(downloadId: string): void {
        this.pending.delete(downloadId);

        if (this.running.has(downloadId)) {
            this.worker.cancel(downloadId);
        }
    }

    @OnEvent(DownloadEvent.COMPLETED)
    @OnEvent(DownloadEvent.FAILED)
    @OnEvent(DownloadEvent.CANCELLED)
    handleFinished({ downloadId }: DownloadEventPayload): void {
        this.logger.debug(`Download ${downloadId} finished.`);

        this.running.delete(downloadId);
        this.schedule();
    }

    @OnEvent(DownloadEvent.PAUSED)
    handlePaused({ downloadId }: DownloadEventPayload): void {
        this.logger.debug(`Download ${downloadId} paused.`);

        this.pending.delete(downloadId);

        if (this.running.has(downloadId)) {
            // await this.worker.pause(downloadId);
            this.running.delete(downloadId);
        }

        this.schedule();
    }

    @OnEvent(DownloadEvent.RESUMED)
    handleResumed({ downloadId }: DownloadEventPayload): void {
        this.logger.debug(`Download ${downloadId} resumed.`);

        this.enqueue(downloadId);
    }

    private schedule(): void {
        while (
            this.running.size < this.MAX_CONCURRENT_DOWNLOADS &&
            this.pending.size > 0
        ) {
            const downloadId = this.pending.values().next().value;

            if (!downloadId) {
                this.logger.error(
                    'Failed to retrieve download ID from pending queue.',
                );

                continue;
            }

            this.pending.delete(downloadId);
            this.running.add(downloadId);

            this.logger.debug(
                `Starting download ${downloadId}. Running=${this.running.size}, Pending=${this.pending.size}`,
            );

            void this.worker.run(downloadId);
        }
    }
}
