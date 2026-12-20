import { Module } from '@nestjs/common';
import { DownloadScheduler } from './download.scheduler.js';
import { PrismaService } from '../prisma.service.js';
import { DownloadWorker } from './download.worker.js';
import { ProvidersModule } from '../providers/providers.module.js';
import { FfmpegMuxer } from './hls/ffmpeg.muxer.js';
import { HlsHttpClient } from './hls/hls-http.client.js';
import { HlsPlaylistLoader } from './hls/hls-playlist.loader.js';
import { HlsSegmentDownloader } from './hls/hls-segment.downloader.js';

@Module({
    imports: [ProvidersModule],
    providers: [
        PrismaService,
        DownloadScheduler,
        DownloadWorker,
        HlsHttpClient,
        HlsPlaylistLoader,
        HlsSegmentDownloader,
        FfmpegMuxer,
    ],
    exports: [DownloadScheduler],
})
export class DownloadModule {}
