import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { create } from 'xmlbuilder2';
import {
    type SabnzbdAddFileQueryDto,
    type SabnzbdAddUrlQueryDto,
    type SabnzbdAddQueryDto,
    type SabnzbdVersionResponseDto,
    type SabnzbdUploadedFileXmlObject,
    type SabnzbdGetConfigResponseDto,
    type SabnzbdGetCatsResponseDto,
    type SabnzbdServerStatsResponseDto,
    type SabnzbdAddFileResponseDto,
    type SabnzbdQueueResponseDto,
    type SabnzbdQueueDeleteQueryDto,
    type SabnzbdQueueDeleteResponseDto,
    type SabnzbdHistoryDeleteQueryDto,
    type SabnzbdHistoryDeleteResponseDto,
    type SabnzbdPauseResponseDto,
    type SabnzbdQueuePauseQueryDto,
    type SabnzbdQueuePauseResponseDto,
    type SabnzbdQueuePriorityQueryDto,
    type SabnzbdQueuePriorityResponseDto,
    SabnzbdQueueSlotDto,
    SabnzbdHistoryResponseDto,
    SabnzbdHistorySlotDto,
    SabnzbdDownloadRefDto,
} from './sabnzbd.types.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { DownloadStatus } from '../generated/prisma/enums.js';
import type { Mapper } from '@automapper/core';
import { InjectMapper } from '@automapper/nestjs';
import { DownloadScheduler } from '../download/download.scheduler.js';
import { InputJsonObject } from '@prisma/client/runtime/client';
import path from 'path';
import { rm } from 'node:fs/promises';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { ProvidersRegistry } from '../providers/providers.registry.js';
import type { BaseProvider } from '../providers/base.provider.js';
import { DownloadDto } from '../download/download.types.js';
import {
    compareByRunOrder,
    DownloadPriority,
} from '../download/download.priority.js';
import { findAncestorDir, isPathInside } from '../common/path.utils.js';
import { ConfigService } from '@nestjs/config';

@Injectable()
export class SabnzbdService {
    private readonly logger = new Logger(SabnzbdService.name);

    private readonly SABNZBD_VERSION = '5.1.0';
    private readonly downloadsDir: string;

    constructor(
        @InjectMapper() readonly mapper: Mapper,
        private readonly prisma: PrismaService,
        private readonly downloadScheduler: DownloadScheduler,
        private readonly providersRegistry: ProvidersRegistry,
        private readonly config: ConfigService,
    ) {
        this.downloadsDir = this.config.getOrThrow<string>(
            'SABNZBD_INTERNAL_DOWNLOAD_DIR',
        );
    }

    /**
     * Get version of running SABnzbd
     */
    async version(): Promise<SabnzbdVersionResponseDto> {
        return {
            version: this.SABNZBD_VERSION,
        };
    }

    /**
     * Get value of configuration item
     * @see https://sabnzbd.org/wiki/configuration/5.1/api#get_config
     */
    //TODO: Implement a proper configuration management system to handle the SABnzbd configuration.
    async getConfig(): Promise<SabnzbdGetConfigResponseDto> {
        return {
            config: {
                misc: {
                    complete_dir: this.config.getOrThrow<string>(
                        'SABNZBD_EXTERNAL_DOWNLOAD_DIR',
                    ),
                    pre_check: false,

                    enable_tv_sorting: false,
                    tv_categories: '',

                    enable_movie_sorting: false,
                    movie_categories: '',

                    enable_date_sorting: false,
                    date_categories: '',

                    history_retention: '',
                    history_retention_option: 'all',
                    history_retention_number: 0,
                },

                categories: this.config
                    .getOrThrow<string[]>('SABNZBD_CATEGORIES')
                    .map((category) => ({
                        name: category,
                        dir: category,
                    })),

                sorters: [],
            },
        };
    }

    /**
     * List the categories: `*` (the default one) and the configured ones.
     * @see https://sabnzbd.org/wiki/configuration/5.1/api
     */
    getCats(): SabnzbdGetCatsResponseDto {
        return {
            categories: [
                '*',
                ...this.config.getOrThrow<string[]>('SABNZBD_CATEGORIES'),
            ],
        };
    }

    /**
     * Get the bytes downloaded today, this week, this month and in total.
     * Each download counts on the day it completed (or was last updated, if
     * not completed); the deleted ones are no longer counted.
     * @see https://sabnzbd.org/wiki/configuration/5.1/api
     */
    async serverStats(): Promise<SabnzbdServerStatsResponseDto> {
        const downloads = await this.prisma.download.findMany({
            select: {
                downloadedBytes: true,
                completedAt: true,
                updatedAt: true,
            },
            where: { downloadedBytes: { gt: 0 } },
        });

        const now = new Date();
        const dayStart = new Date(
            now.getFullYear(),
            now.getMonth(),
            now.getDate(),
        );
        // From Monday.
        const weekStart = new Date(dayStart);
        weekStart.setDate(dayStart.getDate() - ((dayStart.getDay() + 6) % 7));
        const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

        const stats: SabnzbdServerStatsResponseDto = {
            day: 0,
            week: 0,
            month: 0,
            total: 0,
            servers: {},
        };

        for (const download of downloads) {
            const bytes = Number(download.downloadedBytes);
            const at = download.completedAt ?? download.updatedAt;

            stats.total += bytes;

            if (at >= monthStart) {
                stats.month += bytes;
            }

            if (at >= weekStart) {
                stats.week += bytes;
            }

            if (at >= dayStart) {
                stats.day += bytes;
            }
        }

        return stats;
    }

    /**
     * Add NZB by file upload
     * @see https://sabnzbd.org/wiki/configuration/5.1/api#addfile
     */
    async addFile(
        query: SabnzbdAddFileQueryDto,
        file: Express.Multer.File | undefined,
    ): Promise<SabnzbdAddFileResponseDto> {
        if (!file?.buffer) {
            throw new BadRequestException('Missing NZB file');
        }

        let parsedXml: SabnzbdUploadedFileXmlObject;
        try {
            parsedXml = create(file.buffer.toString('utf-8')).end({
                format: 'object',
            }) as unknown as SabnzbdUploadedFileXmlObject;
        } catch {
            throw new BadRequestException('Invalid NZB XML');
        }

        if (
            parsedXml?.nzb?.head?.meta?.['@type'] !==
                'X-Private-Download-Ref' ||
            !parsedXml.nzb.head.meta['#']
        ) {
            throw new BadRequestException(
                'Invalid NZB file: missing X-Private-Download-Ref meta tag',
            );
        }

        return this.addDownload(parsedXml.nzb.head.meta['#'], query);
    }

    /**
     * Add NZB by URL. The URL is always one of our NZB links
     * (`/newznab/api?t=get&id=<download ref>`), and the NZB holds just that
     * download reference: it is read from the URL, which is never fetched.
     * @see https://sabnzbd.org/wiki/configuration/5.1/api#addurl
     */
    async addUrl(
        query: SabnzbdAddUrlQueryDto,
    ): Promise<SabnzbdAddFileResponseDto> {
        let url: URL;

        try {
            url = new URL(query.name);
        } catch {
            throw new BadRequestException('Invalid NZB URL');
        }

        const downloadRef = url.searchParams.get('id');

        if (
            !url.pathname.endsWith('/newznab/api') ||
            url.searchParams.get('t') !== 'get' ||
            !downloadRef
        ) {
            throw new BadRequestException(
                'Unsupported NZB URL: only the NZB links of this indexer can be added',
            );
        }

        return this.addDownload(downloadRef, query);
    }

    /**
     * Queue a download from its download reference (base64-encoded JSON),
     * as found in the NZB files and links of this indexer.
     */
    private async addDownload(
        downloadRef: string,
        query: SabnzbdAddQueryDto,
    ): Promise<SabnzbdAddFileResponseDto> {
        let parsedDownloadRef: unknown;

        try {
            parsedDownloadRef = JSON.parse(
                Buffer.from(downloadRef, 'base64').toString('utf-8'),
            );
        } catch {
            throw new BadRequestException(
                'Invalid NZB download reference: not a valid base64-encoded JSON string',
            );
        }

        if (
            !parsedDownloadRef ||
            typeof parsedDownloadRef !== 'object' ||
            Array.isArray(parsedDownloadRef)
        ) {
            throw new BadRequestException('Invalid NZB download reference');
        }

        const validatedDownloadRef = plainToInstance(
            SabnzbdDownloadRefDto,
            parsedDownloadRef,
        );

        if (
            validateSync(validatedDownloadRef, { whitelist: true }).length > 0
        ) {
            throw new BadRequestException('Invalid NZB download reference');
        }

        const { providerId, itemId, title, data } = validatedDownloadRef;

        let provider: BaseProvider;
        try {
            provider = this.providersRegistry.get(providerId);
        } catch {
            throw new BadRequestException('Unknown download provider');
        }

        if (!provider.validateDownloadRef(data)) {
            throw new BadRequestException(
                'Invalid provider download reference',
            );
        }

        const downloadsDir = this.downloadsDir;
        const downloadId = `SABnzbd_nzo_${crypto.randomUUID()}`;
        const fileName = this.getSafeFileName(title);

        const tempPath = path.join(
            downloadsDir,
            '.partial',
            downloadId,
            fileName,
        );

        const outputPath = path.join(
            downloadsDir,
            query.cat === 'tv' ? 'tv' : '',
            downloadId,
            path.parse(fileName).name,
            fileName,
        );

        // The `Paused` priority adds the download paused, with the default
        // priority once resumed.
        const isPaused = query.priority === DownloadPriority.PAUSED;

        const download = await this.prisma.download.create({
            data: {
                id: downloadId,
                providerId,
                itemId,
                title,
                tempPath,
                outputPath,
                downloadRef: data as InputJsonObject,
                category: query.cat,
                priority: isPaused ? DownloadPriority.DEFAULT : query.priority,
                status: isPaused
                    ? DownloadStatus.PAUSED
                    : DownloadStatus.QUEUED,
            },
        });

        if (!isPaused) {
            this.downloadScheduler.enqueue(download);
        }

        this.logger.debug(
            `Created download entry with ID '${download.id}' for provider '${providerId}' and item '${title}'`,
        );

        return {
            status: true,
            nzo_ids: [download.id],
        };
    }

    /**
     * Get the current queue of downloads
     * in run order: the running ones first, then the waiting ones by priority.
     * @see https://sabnzbd.org/wiki/configuration/5.1/api#queue
     */
    async queue(): Promise<SabnzbdQueueResponseDto> {
        const downloads = await this.getQueueDownloads();

        const slots = downloads.map((download, index) =>
            this.mapper.map(download, DownloadDto, SabnzbdQueueSlotDto, {
                extraArgs: () => ({ index }),
            }),
        );

        this.logger.debug(
            `Returning ${slots.length} slots in the queue response for SABnzbd`,
            JSON.stringify(slots, undefined, 2),
        );

        return {
            queue: {
                paused: this.downloadScheduler.isPaused,
                slots,
            },
        };
    }

    /**
     * The downloads of the queue in run order: the running ones first,
     * then the waiting and paused ones by priority.
     */
    private async getQueueDownloads() {
        const downloads = await this.prisma.download.findMany({
            where: {
                status: {
                    in: [
                        DownloadStatus.QUEUED,
                        DownloadStatus.DOWNLOADING,
                        DownloadStatus.PAUSED,
                    ],
                },
            },
            orderBy: {
                createdAt: 'asc',
            },
        });

        return downloads.sort(
            (a, b) =>
                Number(b.status === DownloadStatus.DOWNLOADING) -
                    Number(a.status === DownloadStatus.DOWNLOADING) ||
                compareByRunOrder(
                    { priority: a.priority, order: a.createdAt.getTime() },
                    { priority: b.priority, order: b.createdAt.getTime() },
                ),
        );
    }

    /**
     * Pause the whole queue: only forced downloads keep running.
     * @see https://sabnzbd.org/wiki/configuration/5.1/api
     */
    pauseAll(): SabnzbdPauseResponseDto {
        this.downloadScheduler.pauseAll();
        return { status: true };
    }

    /**
     * Resume the whole queue.
     * @see https://sabnzbd.org/wiki/configuration/5.1/api
     */
    resumeAll(): SabnzbdPauseResponseDto {
        this.downloadScheduler.resumeAll();
        return { status: true };
    }

    /**
     * Pause items of the queue, interrupting them if they are running:
     * their files are kept, so they resume where they stopped.
     * @see https://sabnzbd.org/wiki/configuration/5.1/api
     */
    async pauseQueue(
        query: SabnzbdQueuePauseQueryDto,
    ): Promise<SabnzbdQueuePauseResponseDto> {
        return {
            status: true,
            nzo_ids: await this.pauseDownloads(
                this.parseNzoIds(query.value, 'Invalid queue item ID'),
            ),
        };
    }

    /**
     * Resume paused items of the queue.
     * @see https://sabnzbd.org/wiki/configuration/5.1/api
     */
    async resumeQueue(
        query: SabnzbdQueuePauseQueryDto,
    ): Promise<SabnzbdQueuePauseResponseDto> {
        return {
            status: true,
            nzo_ids: await this.resumeDownloads(
                this.parseNzoIds(query.value, 'Invalid queue item ID'),
            ),
        };
    }

    /**
     * Change the priority of items of the queue. `Paused` pauses them,
     * keeping their priority, and `Force` also resumes them.
     * @see https://sabnzbd.org/wiki/configuration/5.1/api
     */
    async setPriority(
        query: SabnzbdQueuePriorityQueryDto,
    ): Promise<SabnzbdQueuePriorityResponseDto> {
        const ids = this.parseNzoIds(query.value, 'Invalid queue item ID');
        const priority = this.parsePriority(query.value2);

        if (priority === DownloadPriority.PAUSED) {
            await this.pauseDownloads(ids);
        } else {
            const downloads = await this.prisma.download.findMany({
                select: { id: true },
                where: {
                    id: { in: ids },
                    status: {
                        in: [
                            DownloadStatus.QUEUED,
                            DownloadStatus.DOWNLOADING,
                            DownloadStatus.PAUSED,
                        ],
                    },
                },
            });

            await this.prisma.download.updateMany({
                where: { id: { in: downloads.map((download) => download.id) } },
                data: { priority },
            });

            for (const download of downloads) {
                this.downloadScheduler.setPriority(download.id, priority);
            }

            if (priority === DownloadPriority.FORCE) {
                await this.resumeDownloads(ids);
            }
        }

        const queue = await this.getQueueDownloads();

        return {
            position: queue.findIndex((download) => download.id === ids[0]),
        };
    }

    /**
     * Pause the given queued or running downloads, returning their IDs.
     */
    private async pauseDownloads(ids: string[]): Promise<string[]> {
        const status = {
            in: [DownloadStatus.QUEUED, DownloadStatus.DOWNLOADING],
        };

        const downloads = await this.prisma.download.findMany({
            select: { id: true },
            where: { id: { in: ids }, status },
        });

        const pausedIds = downloads.map((download) => download.id);

        // Set before interrupting the running ones, so that the worker
        // doesn't put them back in the queue.
        await this.prisma.download.updateMany({
            where: { id: { in: pausedIds }, status },
            data: { status: DownloadStatus.PAUSED, speed: null },
        });

        for (const id of pausedIds) {
            this.downloadScheduler.pause(id);
        }

        this.logger.debug(
            `Paused ${pausedIds.length} item(s) of the queue: ${pausedIds.join(', ')}`,
        );

        return pausedIds;
    }

    /**
     * Resume the given paused downloads, returning their IDs.
     */
    private async resumeDownloads(ids: string[]): Promise<string[]> {
        const downloads = await this.prisma.download.findMany({
            select: { id: true, priority: true, createdAt: true },
            where: { id: { in: ids }, status: DownloadStatus.PAUSED },
        });

        const resumedIds = downloads.map((download) => download.id);

        await this.prisma.download.updateMany({
            where: { id: { in: resumedIds }, status: DownloadStatus.PAUSED },
            data: { status: DownloadStatus.QUEUED },
        });

        for (const download of downloads) {
            this.downloadScheduler.enqueue(download);
        }

        this.logger.debug(
            `Resumed ${resumedIds.length} item(s) of the queue: ${resumedIds.join(', ')}`,
        );

        return resumedIds;
    }

    /**
     * Parse a priority, as sent in the `value2` parameter (see `DownloadPriority`).
     */
    private parsePriority(value: unknown): DownloadPriority {
        const priority = Number(value);

        if (
            typeof value !== 'string' ||
            value.trim() === '' ||
            !Object.values(DownloadPriority).includes(priority)
        ) {
            throw new BadRequestException('Invalid priority');
        }

        return priority as DownloadPriority;
    }

    /**
     * Get the history of completed and failed downloads
     * @see https://sabnzbd.org/wiki/configuration/5.1/api#history
     */
    async history(): Promise<SabnzbdHistoryResponseDto> {
        const downloads = await this.prisma.download.findMany({
            where: {
                status: {
                    in: [DownloadStatus.COMPLETED, DownloadStatus.FAILED],
                },
            },
            orderBy: {
                completedAt: 'desc',
            },
        });

        return {
            history: {
                slots: this.mapper.mapArray(
                    downloads,
                    DownloadDto,
                    SabnzbdHistorySlotDto,
                ),
            },
        };
    }

    /**
     * Delete items from the queue, aborting them if they are running
     * @see https://sabnzbd.org/wiki/configuration/5.1/api#queue_delete
     */
    async deleteQueue(
        query: SabnzbdQueueDeleteQueryDto,
    ): Promise<SabnzbdQueueDeleteResponseDto> {
        const queryArgs = {
            id: {
                in: this.parseNzoIds(query.value, 'Invalid queue item ID'),
            },
            status: {
                in: [
                    DownloadStatus.QUEUED,
                    DownloadStatus.DOWNLOADING,
                    DownloadStatus.PAUSED,
                ],
            },
        };

        const downloads = await this.prisma.download.findMany({
            where: queryArgs,
        });

        for (const download of downloads) {
            this.downloadScheduler.cancel(download.id);
        }

        await this.prisma.download.deleteMany({
            where: queryArgs,
        });

        if (query.del_files === '1') {
            await this.removeDownloadFiles(downloads);
        }

        this.logger.debug(
            `Deleted ${downloads.length} item(s) from the queue: ${downloads.map((d) => d.id).join(', ')}`,
        );

        return {
            status: true,
            nzo_ids: downloads.map((download) => download.id),
        };
    }

    async deleteHistory(
        query: SabnzbdHistoryDeleteQueryDto,
    ): Promise<SabnzbdHistoryDeleteResponseDto> {
        const queryArgs = {
            id: {
                in: this.parseNzoIds(query.value, 'Invalid history item ID'),
            },
            status: {
                in: [DownloadStatus.COMPLETED, DownloadStatus.FAILED],
            },
        };

        const downloads = await this.prisma.download.findMany({
            where: queryArgs,
        });

        if (query.del_files === '1') {
            await this.removeDownloadFiles(downloads);
        }

        await this.prisma.download.deleteMany({
            where: queryArgs,
        });

        return { status: true };
    }

    /**
     * Parse a comma-separated list of `nzo_id`s, as sent in the `value` parameter.
     */
    private parseNzoIds(value: unknown, errorMessage: string): string[] {
        if (typeof value !== 'string') {
            throw new BadRequestException(errorMessage);
        }

        const ids = value
            .split(',')
            .map((id) => id.trim())
            .filter(Boolean);

        if (!ids.length || ids.some((id) => !id.startsWith('SABnzbd_nzo_'))) {
            throw new BadRequestException(errorMessage);
        }

        return ids;
    }

    /**
     * Remove the output and temporary files of the given downloads, together
     * with their per-download directories (`<id>/`), refusing any path outside
     * of the downloads directory. All paths are validated before deleting anything.
     */
    private async removeDownloadFiles(
        downloads: Array<Pick<DownloadDto, 'id' | 'outputPath' | 'tempPath'>>,
    ): Promise<void> {
        const targets: string[] = [];

        for (const download of downloads) {
            for (const filePath of [download.outputPath, download.tempPath]) {
                if (!filePath) {
                    continue;
                }

                const target =
                    findAncestorDir(filePath, download.id) ?? filePath;

                if (!isPathInside(this.downloadsDir, target)) {
                    throw new BadRequestException(
                        'Download has an invalid file path',
                    );
                }

                targets.push(target);
            }
        }

        for (const target of targets) {
            await rm(target, { recursive: true, force: true });
        }
    }

    private getSafeFileName(title: string, extension: string = 'mkv'): string {
        const safeTitle =
            Array.from(title, (character) =>
                /[<>:"/\\|?*]/.test(character) ||
                character.charCodeAt(0) < 32 ||
                character.charCodeAt(0) === 127
                    ? '.'
                    : character,
            )
                .join('')
                .trim()
                .replace(/^\.+|\.+$/g, '')
                .slice(0, 180) || 'download';

        return `${safeTitle}.${extension}`;
    }
}
