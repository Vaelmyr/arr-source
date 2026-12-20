import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import {
    DownloadEvent,
    DownloadEventPayload,
    DownloadQueuedEventPayload,
} from './download.types.js';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service.js';
import { DownloadStatus } from '../generated/prisma/enums.js';
import { DownloadWorker } from './download.worker.js';
import { compareByRunOrder } from './download.priority.js';

@Injectable()
export class DownloadScheduler implements OnApplicationBootstrap {
    private readonly logger = new Logger(DownloadScheduler.name);

    private readonly MAX_CONCURRENT_DOWNLOADS: number;

    /**
     * Downloads waiting for a free slot, by ID: the next one to run is the one
     * with the highest priority and, with the same priority, the first added.
     */
    private pending = new Map<string, { priority: number; order: number }>();
    private nextOrder = 0;

    private running = new Set<string>();

    constructor(
        private readonly config: ConfigService,
        private readonly prisma: PrismaService,
        private readonly eventEmitter: EventEmitter2,
        private readonly worker: DownloadWorker,
    ) {
        this.MAX_CONCURRENT_DOWNLOADS = this.config.getOrThrow<number>(
            'MAX_CONCURRENT_DOWNLOADS',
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
                priority: true,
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
            this.enqueue(download.id, download.priority);
        }
    }

    /**
     * Queue a download, to run when a slot is free according to its priority.
     *
     * @param priority See `DownloadPriority`.
     */
    public enqueue(downloadId: string, priority: number): void {
        this.logger.debug(
            `Enqueuing download with ID=${downloadId}, Priority=${priority}`,
        );

        const payload: DownloadQueuedEventPayload = { downloadId, priority };
        this.eventEmitter.emit(DownloadEvent.QUEUED, payload);
    }

    @OnEvent(DownloadEvent.QUEUED)
    handleQueued({ downloadId, priority }: DownloadQueuedEventPayload): void {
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

        this.pending.set(downloadId, {
            priority,
            order: this.nextOrder++,
        });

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
    async handleResumed({ downloadId }: DownloadEventPayload): Promise<void> {
        this.logger.debug(`Download ${downloadId} resumed.`);

        const download = await this.prisma.download.findUnique({
            select: { priority: true },
            where: { id: downloadId },
        });

        if (download) {
            this.enqueue(downloadId, download.priority);
        }
    }

    private schedule(): void {
        while (
            this.running.size < this.MAX_CONCURRENT_DOWNLOADS &&
            this.pending.size > 0
        ) {
            const downloadId = this.getNextPending();

            if (!downloadId) {
                break;
            }

            this.pending.delete(downloadId);
            this.running.add(downloadId);

            this.logger.debug(
                `Starting download ${downloadId}. Running=${this.running.size}, Pending=${this.pending.size}`,
            );

            void this.worker.run(downloadId);
        }
    }

    /** The pending download to run next. */
    private getNextPending(): string | undefined {
        let next: [string, { priority: number; order: number }] | undefined;

        for (const entry of this.pending) {
            if (!next || compareByRunOrder(entry[1], next[1]) < 0) {
                next = entry;
            }
        }

        return next?.[0];
    }
}
