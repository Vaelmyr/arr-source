import {
    createMap,
    forMember,
    mapFrom,
    mapWithArguments,
    type Mapper,
    type MappingProfile,
} from '@automapper/core';
import { AutomapperProfile, InjectMapper } from '@automapper/nestjs';
import { Injectable } from '@nestjs/common';
import {
    SabnzbdHistorySlotDto,
    SabnzbdQueueSlotDto,
    SabnzbdDownloadStatus,
    SabnzbdQueuePriority,
} from './sabnzbd.types.js';
import { DownloadStatus } from '../generated/prisma/client.js';
import { DownloadPriority } from '../download/download.priority.js';
import { DownloadDto } from '../download/download.types.js';
import { ConfigService } from '@nestjs/config';
import path from 'node:path';
import { clamp } from 'es-toolkit/math';

@Injectable()
export class SabnzbdMapper extends AutomapperProfile {
    constructor(
        @InjectMapper() readonly mapper: Mapper,
        private readonly config: ConfigService,
    ) {
        super(mapper);
    }

    /** Category of the downloads added without one. */
    private get defaultCategory(): string {
        return this.config.getOrThrow<string[]>('SABNZBD_CATEGORIES')[0];
    }

    override get profile(): MappingProfile {
        return (mapper) => {
            // DownloadDto -> SabnzbdQueueSlotDto
            createMap(
                mapper,
                DownloadDto,
                SabnzbdQueueSlotDto,
                forMember(
                    (d) => d.nzo_id,
                    mapFrom((s) => s.id),
                ),
                forMember(
                    (d) => d.filename,
                    mapFrom((s) => s.title),
                ),
                forMember(
                    (d) => d.index,
                    mapWithArguments((_s, { index }) => index ?? 0),
                ),
                forMember(
                    (d) => d.status,
                    mapFrom((s) => this.mapSabnzbdStatus(s.status)),
                ),
                forMember(
                    (d) => d.priority,
                    mapFrom((s) => this.mapSabnzbdPriority(s.priority)),
                ),
                forMember(
                    (d) => d.cat,
                    mapFrom((s) => s.category ?? this.defaultCategory),
                ),
                forMember(
                    (d) => d.mb,
                    mapFrom((s) => this.bytesToMb(this.getTotalBytes(s))),
                ),
                forMember(
                    (d) => d.mbleft,
                    mapFrom((s) =>
                        this.bytesToMb(
                            this.getRemainingBytes(
                                this.getTotalBytes(s),
                                s.downloadedBytes,
                            ),
                        ),
                    ),
                ),
                forMember(
                    (d) => d.percentage,
                    mapFrom((s) =>
                        String(
                            this.getPercentage(
                                s.durationSeconds,
                                s.processedSeconds,
                                s.totalBytes,
                                s.downloadedBytes,
                            ),
                        ),
                    ),
                ),
                forMember(
                    (d) => d.timeleft,
                    mapFrom((s) => this.getTimeLeft(s)),
                ),
                forMember(
                    (d) => d.timeelapsed,
                    mapFrom((s) => this.getTimeElapsed(s)),
                ),
            );

            // DownloadDto -> SabnzbdHistorySlotDto
            createMap(
                mapper,
                DownloadDto,
                SabnzbdHistorySlotDto,
                forMember(
                    (d) => d.nzo_id,
                    mapFrom((s) => s.id),
                ),
                forMember(
                    (d) => d.name,
                    mapFrom((s) => s.title),
                ),
                forMember(
                    (d) => d.nzb_name,
                    mapFrom((s) => `${s.title}.nzb`),
                ),
                forMember(
                    (d) => d.cat,
                    mapFrom((s) => s.category ?? this.defaultCategory),
                ),
                forMember(
                    (d) => d.category,
                    mapFrom((s) => s.category ?? this.defaultCategory),
                ),
                forMember(
                    (d) => d.status,
                    mapFrom((s) => this.mapSabnzbdStatus(s.status)),
                ),
                forMember(
                    (d) => d.bytes,
                    mapFrom((s) => Number(s.totalBytes ?? 0n)),
                ),
                forMember(
                    (d) => d.storage,
                    mapFrom((s) => this.getDownloadStorage(s.outputPath)),
                ),
                forMember(
                    (d) => d.fail_message,
                    mapFrom((s) => s.error ?? ''),
                ),
                forMember(
                    (d) => d.download_time,
                    mapFrom((s) => {
                        if (!s.startedAt || !s.completedAt) {
                            return 0;
                        }

                        return Math.floor(
                            (s.completedAt.getTime() - s.startedAt.getTime()) /
                                1000,
                        );
                    }),
                ),
            );
        };
    }

    private mapSabnzbdStatus(status: DownloadStatus): SabnzbdDownloadStatus {
        switch (status) {
            case DownloadStatus.QUEUED:
                return SabnzbdDownloadStatus.QUEUED;
            case DownloadStatus.DOWNLOADING:
                return SabnzbdDownloadStatus.DOWNLOADING;
            case DownloadStatus.PAUSED:
                return SabnzbdDownloadStatus.PAUSED;
            case DownloadStatus.COMPLETED:
                return SabnzbdDownloadStatus.COMPLETED;
            case DownloadStatus.FAILED:
                return SabnzbdDownloadStatus.FAILED;
            default:
                return SabnzbdDownloadStatus.UNKNOWN;
        }
    }

    private mapSabnzbdPriority(priority: number): SabnzbdQueuePriority {
        switch (priority) {
            case DownloadPriority.PAUSED:
                return SabnzbdQueuePriority.PAUSED;
            case DownloadPriority.LOW:
                return SabnzbdQueuePriority.LOW;
            case DownloadPriority.HIGH:
                return SabnzbdQueuePriority.HIGH;
            case DownloadPriority.FORCE:
                return SabnzbdQueuePriority.FORCE;
            case DownloadPriority.DEFAULT:
            case DownloadPriority.NORMAL:
            default:
                return SabnzbdQueuePriority.NORMAL;
        }
    }

    private getDownloadStorage(outputPath?: string | null): string {
        if (!outputPath) {
            return '';
        }

        const downloadDir = this.config.getOrThrow<string>(
            'SABNZBD_INTERNAL_DOWNLOAD_DIR',
        );

        const relativePath = path.relative(
            downloadDir,
            path.resolve(outputPath),
        );

        if (
            relativePath === '..' ||
            relativePath.startsWith(`..${path.sep}`) ||
            path.isAbsolute(relativePath)
        ) {
            return '';
        }

        return path.join(
            this.config.getOrThrow<string>('SABNZBD_EXTERNAL_DOWNLOAD_DIR'),
            path.dirname(relativePath),
        );
    }

    private getTotalBytes(download: DownloadDto): bigint {
        return (
            download.totalBytes ??
            download.estimatedBytes ??
            download.downloadedBytes + 1_048_576n
        );
    }

    private getRemainingBytes(
        totalBytes: bigint,
        downloadedBytes: bigint,
    ): bigint {
        if (downloadedBytes >= totalBytes) {
            return 0n;
        }

        return totalBytes - downloadedBytes;
    }

    private getPercentage(
        durationSeconds: number | null,
        processedSeconds: number,
        totalBytes: bigint | null,
        downloadedBytes: bigint,
    ): number {
        let percentage = 0;

        if (durationSeconds !== null && durationSeconds > 0) {
            percentage = (processedSeconds / durationSeconds) * 100;
        } else if (totalBytes !== null && totalBytes > 0n) {
            percentage = (Number(downloadedBytes) / Number(totalBytes)) * 100;
        }

        return clamp(Math.round(percentage), 0, 100);
    }

    private getTimeLeft(download: DownloadDto): string {
        if (
            download.durationSeconds === null ||
            download.durationSeconds <= 0 ||
            download.speed === null ||
            download.speed <= 0
        ) {
            return '0:00:00';
        }

        const remainingSeconds = Math.max(
            0,
            (download.durationSeconds - download.processedSeconds) /
                download.speed,
        );

        return this.formatDuration(remainingSeconds);
    }

    private getTimeElapsed(download: DownloadDto): string {
        if (!download.startedAt) {
            return '0:00:00';
        }

        const elapsedSeconds =
            (Date.now() - download.startedAt.getTime()) / 1000;

        return this.formatDuration(elapsedSeconds);
    }

    private formatDuration(seconds: number): string {
        const totalSeconds = Math.max(0, Math.ceil(seconds));
        const hours = Math.floor(totalSeconds / 3600);
        const minutes = Math.floor((totalSeconds % 3600) / 60);
        const remainingSeconds = totalSeconds % 60;

        return `${hours}:${String(minutes).padStart(2, '0')}:${String(remainingSeconds).padStart(2, '0')}`;
    }

    private bytesToMb(bytes: bigint): string {
        const mb = Number(bytes) / (1024 * 1024);
        return mb.toFixed(2);
    }
}
