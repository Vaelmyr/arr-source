import { Module } from '@nestjs/common';
import { DownloadScheduler } from './download.scheduler.js';
import { DownloadWorker } from './download.worker.js';
import { ProvidersModule } from '../providers/providers.module.js';
import { FfmpegMuxer } from './hls/ffmpeg.muxer.js';
import { HlsHostLimiter } from './hls/hls-host-limiter.js';
import { HlsHttpClient } from './hls/hls-http.client.js';
import { HlsPlaylistLoader } from './hls/hls-playlist.loader.js';
import { HlsSegmentDownloader } from './hls/hls-segment.downloader.js';

@Module({
    imports: [ProvidersModule],
    providers: [
        DownloadScheduler,
        DownloadWorker,
        HlsHostLimiter,
        HlsHttpClient,
        HlsPlaylistLoader,
        HlsSegmentDownloader,
        FfmpegMuxer,
    ],
    exports: [DownloadScheduler],
})
export class DownloadModule {}
