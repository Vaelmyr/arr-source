import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { create } from 'xmlbuilder2';
import {
    type SabnzbdAddFileQueryDto,
    type SabnzbdVersionResponseDto,
    type SabnzbdUploadedFileXmlObject,
    type SabnzbdGetConfigResponseDto,
    type SabnzbdAddFileResponseDto,
    type SabnzbdQueueResponseDto,
    type SabnzbdHistoryQueryDto,
    type SabnzbdHistoryDeleteResponseDto,
    SabnzbdQueueSlotDto,
    SabnzbdHistoryResponseDto,
    SabnzbdHistorySlotDto,
    SabnzbdDownloadRefDto,
} from './sabnzbd.types.js';
import { PrismaService } from '../prisma.service.js';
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
import { DownloadDto } from '../download/download.types.js';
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

                categories: [
                    {
                        name: 'tv',
                        dir: 'tv',
                    },
                ],

                sorters: [],
            },
        };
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

        const downloadRef = parsedXml.nzb.head.meta['#'];
        let parsedDownloadRef: unknown;

        try {
            parsedDownloadRef = JSON.parse(
                Buffer.from(downloadRef, 'base64').toString('utf-8'),
            );
        } catch {
            throw new BadRequestException(
                'Invalid NZB file: X-Private-Download-Ref meta tag is not a valid base64-encoded JSON string',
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

        let provider;
        try {
            provider = this.providersRegistry.get(providerId);
        } catch {
            throw new BadRequestException('Unknown download provider');
        }

        if (!provider?.validateDownloadRef(data)) {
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
                priority: query.priority,
                status: DownloadStatus.QUEUED,
            },
        });

        this.downloadScheduler.enqueue(download.id);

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
     * @see https://sabnzbd.org/wiki/configuration/5.1/api#queue
     */
    async queue(): Promise<SabnzbdQueueResponseDto> {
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
                paused: false,
                slots,
            },
        };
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

    async deleteHistory(
        query: SabnzbdHistoryQueryDto,
    ): Promise<SabnzbdHistoryDeleteResponseDto> {
        if (typeof query.value !== 'string') {
            throw new BadRequestException('Invalid history item ID');
        }

        const ids = query.value
            .split(',')
            .map((id) => id.trim())
            .filter(Boolean);

        if (!ids?.length || ids.some((id) => !id.startsWith('SABnzbd_nzo_'))) {
            throw new BadRequestException('Invalid history item ID');
        }

        const downloads = await this.prisma.download.findMany({
            where: {
                id: { in: ids },
                status: {
                    in: [DownloadStatus.COMPLETED, DownloadStatus.FAILED],
                },
            },
        });

        if (query.del_files === '1') {
            for (const download of downloads) {
                for (const filePath of [
                    download.outputPath,
                    download.tempPath,
                ]) {
                    if (!filePath) {
                        continue;
                    }

                    const relativePath = path.relative(
                        this.downloadsDir,
                        path.resolve(filePath),
                    );

                    if (
                        relativePath === '..' ||
                        relativePath.startsWith(`..${path.sep}`) ||
                        path.isAbsolute(relativePath)
                    ) {
                        throw new BadRequestException(
                            'History item has an invalid file path',
                        );
                    }

                    await rm(filePath, { force: true });
                }
            }
        }

        await this.prisma.download.deleteMany({
            where: {
                id: { in: ids },
                status: {
                    in: [DownloadStatus.COMPLETED, DownloadStatus.FAILED],
                },
            },
        });

        return { status: true };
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
