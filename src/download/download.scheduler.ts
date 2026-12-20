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
import {
    compareByRunOrder,
    DownloadPriority,
    getEffectivePriority,
} from './download.priority.js';

interface QueueEntry {
    /** See `DownloadPriority`. */
    priority: number;
    order: number;
}

/** Forced downloads run even when the queue is paused or full. */
function isForced(priority: number): boolean {
    return getEffectivePriority(priority) === DownloadPriority.FORCE;
}

@Injectable()
export class DownloadScheduler implements OnApplicationBootstrap {
    private readonly logger = new Logger(DownloadScheduler.name);

    private readonly MAX_CONCURRENT_DOWNLOADS: number;

    /**
     * Downloads waiting for a free slot, by ID: the next one to run is the one
     * with the highest priority and, with the same priority, the first added.
     */
    private pending = new Map<string, QueueEntry>();

    private running = new Map<string, QueueEntry>();

    /**
     * Running downloads being paused or cancelled on their own: once stopped,
     * they don't go back to the pending queue.
     */
    private dropOnStop = new Set<string>();

    /** Whether the whole queue is paused. Not persisted across restarts. */
    private paused = false;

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
                createdAt: true,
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
            this.enqueue(download);
        }
    }

    /**
     * Queue a download, to run when a slot is free: by priority (see
     * `DownloadPriority`) and, with the same priority, by the time it was
     * added, as in the queue listing.
     */
    public enqueue(download: {
        id: string;
        priority: number;
        createdAt: Date;
    }): void {
        this.logger.debug(
            `Enqueuing download with ID=${download.id}, Priority=${download.priority}`,
        );

        const payload: DownloadQueuedEventPayload = {
            downloadId: download.id,
            priority: download.priority,
            order: download.createdAt.getTime(),
        };
        this.eventEmitter.emit(DownloadEvent.QUEUED, payload);
    }

    @OnEvent(DownloadEvent.QUEUED)
    handleQueued({
        downloadId,
        priority,
        order,
    }: DownloadQueuedEventPayload): void {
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

        this.pending.set(downloadId, { priority, order });

        this.schedule();
    }

    /** Whether the whole queue is paused: only forced downloads run. */
    public get isPaused(): boolean {
        return this.paused;
    }

    /**
     * Pause the whole queue: the running downloads, except the forced ones,
     * are interrupted and go back to the pending queue, keeping their files.
     */
    public pauseAll(): void {
        this.logger.log('Pausing the download queue.');
        this.paused = true;

        for (const [downloadId, entry] of this.running) {
            if (!isForced(entry.priority)) {
                this.worker.interrupt(downloadId);
            }
        }
    }

    /** Resume the whole queue. */
    public resumeAll(): void {
        this.logger.log('Resuming the download queue.');
        this.paused = false;
        this.schedule();
    }

    /**
     * Take a download out of the queue, interrupting it if it is running and
     * keeping its files: it runs again only when it is enqueued again.
     * The caller sets its row to `PAUSED`.
     */
    public pause(downloadId: string): void {
        this.pending.delete(downloadId);

        if (this.running.has(downloadId)) {
            this.dropOnStop.add(downloadId);
            this.worker.interrupt(downloadId);
        }
    }

    /**
     * Change the priority of a queued or running download.
     *
     * @param priority See `DownloadPriority`.
     */
    public setPriority(downloadId: string, priority: number): void {
        const pending = this.pending.get(downloadId);
        const running = this.running.get(downloadId);

        if (pending) {
            pending.priority = priority;
        }

        if (running) {
            running.priority = priority;

            // No longer forced while the queue is paused.
            if (this.paused && !isForced(priority)) {
                this.worker.interrupt(downloadId);
            }
        }

        this.schedule();
    }

    /**
     * Remove a download from the pending queue, or abort it if it is running.
     * The running slot is released when the worker emits `DownloadEvent.CANCELLED`.
     */
    public cancel(downloadId: string): void {
        this.pending.delete(downloadId);

        if (this.running.has(downloadId)) {
            this.dropOnStop.add(downloadId);
            this.worker.cancel(downloadId);
        }
    }

    @OnEvent(DownloadEvent.COMPLETED)
    @OnEvent(DownloadEvent.FAILED)
    @OnEvent(DownloadEvent.CANCELLED)
    handleFinished({ downloadId }: DownloadEventPayload): void {
        this.logger.debug(`Download ${downloadId} finished.`);

        this.running.delete(downloadId);
        this.dropOnStop.delete(downloadId);
        this.schedule();
    }

    @OnEvent(DownloadEvent.INTERRUPTED)
    handleInterrupted({ downloadId }: DownloadEventPayload): void {
        this.logger.debug(`Download ${downloadId} interrupted.`);

        const entry = this.running.get(downloadId);
        this.running.delete(downloadId);

        // Interrupted by a pause of the whole queue: back to the pending
        // queue, in its original place.
        if (!this.dropOnStop.delete(downloadId) && entry) {
            this.pending.set(downloadId, entry);
        }

        this.schedule();
    }

    /**
     * Start the next pending downloads while there are free slots and the
     * queue is not paused. Forced downloads start anyway.
     */
    private schedule(): void {
        for (;;) {
            const next = this.getNextPending();

            if (!next) {
                break;
            }

            const [downloadId, entry] = next;

            if (
                !isForced(entry.priority) &&
                (this.paused ||
                    this.running.size >= this.MAX_CONCURRENT_DOWNLOADS)
            ) {
                break;
            }

            this.pending.delete(downloadId);
            this.running.set(downloadId, entry);

            this.logger.debug(
                `Starting download ${downloadId}. Running=${this.running.size}, Pending=${this.pending.size}`,
            );

            void this.worker.run(downloadId);
        }
    }

    /** The pending download to run next. */
    private getNextPending(): [string, QueueEntry] | undefined {
        let next: [string, QueueEntry] | undefined;

        for (const entry of this.pending) {
            if (!next || compareByRunOrder(entry[1], next[1]) < 0) {
                next = entry;
            }
        }

        return next;
    }
}
