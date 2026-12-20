import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HlsHttpClient } from './hls-http.client.js';
import { HlsDownloadSession } from './hls-download.session.js';
import type {
    HlsDownloadOptions,
    HlsLocalTrack,
    HlsSource,
} from './hls.types.js';

/**
 * Downloads the segments of HLS media playlists into a temporary directory,
 * resuming a previous attempt (see `HlsDownloadSession` for the layout).
 */
@Injectable()
export class HlsSegmentDownloader {
    private readonly logger = new Logger(HlsSegmentDownloader.name);

    private readonly concurrency: number;
    private readonly refreshLimit: number;

    constructor(
        private readonly http: HlsHttpClient,
        config: ConfigService,
    ) {
        this.concurrency = config.getOrThrow<number>(
            'DOWNLOAD_SEGMENT_CONCURRENCY',
        );
        this.refreshLimit = config.getOrThrow<number>(
            'DOWNLOAD_SOURCE_REFRESH_LIMIT',
        );
    }

    /**
     * Download all the segments of `source` that are not on disk yet.
     *
     * @returns The local media playlists, one per track, to be muxed.
     */
    public async download(
        source: HlsSource,
        options: HlsDownloadOptions,
    ): Promise<HlsLocalTrack[]> {
        const session = new HlsDownloadSession(
            source,
            options,
            this.http,
            this.logger,
            this.concurrency,
            this.refreshLimit,
        );

        return session.run();
    }
}
