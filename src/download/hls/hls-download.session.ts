import { Logger } from '@nestjs/common';
import { createDecipheriv } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import {
    mkdir,
    readFile,
    readdir,
    rename,
    rm,
    stat,
    writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream } from 'node:stream/web';
import { HlsHttpClient, HlsHttpError } from './hls-http.client.js';
import {
    getTrackDuration,
    type HlsDownloadOptions,
    type HlsDownloadProgress,
    type HlsKey,
    type HlsLocalTrack,
    type HlsResource,
    type HlsSource,
    type HlsTrack,
    HlsTrackKind,
} from './hls.types.js';

const STATE_FILE = 'state.json';
const STATE_VERSION = 1;

/** Window over which the download speed is measured. */
const SPEED_WINDOW_MS = 20_000;

/**
 * A file to download: a segment, or an init segment (`segmentIndex` undefined).
 */
interface DownloadJob {
    trackId: string;
    filePath: string;
    initIndex?: number;
    segmentIndex?: number;
    /** Start time in the track, to download all tracks at the same pace. */
    startTime: number;
}

/**
 * A single run of `HlsSegmentDownloader.download()`: downloads the segments
 * of a source into a temporary directory, one file per segment, so that an
 * interrupted download can be resumed:
 *
 * ```
 * <dir>/state.json           fingerprint of the playlists, checked on resume
 * <dir>/video/00000.ts       a segment, decrypted (written as `.part`, then renamed)
 * <dir>/video/init-0.mp4     an init segment of an fMP4 stream
 * <dir>/video/index.m3u8     local media playlist, written at the end
 * <dir>/audio-0/...
 * ```
 */
export class HlsDownloadSession {
    private source: HlsSource;
    private tracks: Map<string, HlsTrack>;

    /** Incremented on every refresh, to know whether a URL is stale. */
    private generation = 0;
    /** Refreshes since the last downloaded file, reset on every success. */
    private consecutiveRefreshes = 0;
    private refreshing?: Promise<void>;

    private readonly keys = new Map<string, Promise<Buffer>>();

    private downloadedBytes = 0n;
    private completedSeconds = 0;
    private readonly totalSeconds: number;
    private readonly speedSamples: Array<{ time: number; seconds: number }> =
        [];

    constructor(
        source: HlsSource,
        private readonly options: HlsDownloadOptions,
        private readonly http: HlsHttpClient,
        private readonly logger: Logger,
        private readonly concurrency: number,
        private readonly refreshLimit: number,
    ) {
        this.source = source;
        this.tracks = new Map(source.tracks.map((track) => [track.id, track]));

        const video = source.tracks.find(
            (track) => track.kind === HlsTrackKind.VIDEO,
        );
        this.totalSeconds = video ? getTrackDuration(video) : 0;
    }

    public async run(): Promise<HlsLocalTrack[]> {
        await this.prepareDirectory();

        const jobs = await this.collectJobs();
        const total = [...this.tracks.values()].reduce(
            (count, track) =>
                count + track.segments.length + track.initSegments.length,
            0,
        );

        this.logger.debug(
            `Downloading ${jobs.length}/${total} files into ${this.options.dir}`,
        );

        this.reportProgress();
        await this.runPool(jobs);

        return Promise.all(
            [...this.tracks.values()].map((track) =>
                this.writeLocalPlaylist(track),
            ),
        );
    }

    /**
     * Make sure the directory holds segments of the same playlists:
     * if the saved fingerprint differs (or is missing), start from scratch.
     */
    private async prepareDirectory(): Promise<void> {
        const { dir } = this.options;
        const statePath = path.join(dir, STATE_FILE);
        const fingerprint = this.getFingerprint(this.source);

        let savedFingerprint: string | undefined;
        try {
            savedFingerprint = await readFile(statePath, 'utf8');
        } catch {
            // No previous attempt.
        }

        if (savedFingerprint !== fingerprint) {
            if (savedFingerprint !== undefined) {
                this.logger.warn(
                    `Playlists changed since the previous attempt, restarting the download in ${dir}`,
                );
            }

            await mkdir(dir, { recursive: true });
            for (const entry of await readdir(dir)) {
                await rm(path.join(dir, entry), {
                    recursive: true,
                    force: true,
                });
            }

            await writeFile(statePath, fingerprint);
        }

        for (const track of this.tracks.values()) {
            await mkdir(path.join(dir, track.id), { recursive: true });
        }
    }

    /**
     * Identifies the playlists' content, independently of the (signed) URLs.
     */
    private getFingerprint(source: HlsSource): string {
        return JSON.stringify({
            version: STATE_VERSION,
            tracks: source.tracks.map((track) => ({
                id: track.id,
                kind: track.kind,
                extension: track.extension,
                initSegments: track.initSegments.length,
                durations: track.segments.map((segment) => segment.duration),
            })),
        });
    }

    /**
     * List the files still to download, counting the ones already on disk.
     */
    private async collectJobs(): Promise<DownloadJob[]> {
        const jobs: DownloadJob[] = [];

        for (const track of this.tracks.values()) {
            for (const [initIndex] of track.initSegments.entries()) {
                const filePath = this.getInitPath(track, initIndex);

                if (!(await this.addExisting(filePath))) {
                    jobs.push({
                        trackId: track.id,
                        filePath,
                        initIndex,
                        startTime: -1,
                    });
                }
            }

            let startTime = 0;
            for (const segment of track.segments) {
                const filePath = this.getSegmentPath(track, segment.index);

                if (await this.addExisting(filePath)) {
                    if (track.kind === HlsTrackKind.VIDEO) {
                        this.completedSeconds += segment.duration;
                    }
                } else {
                    jobs.push({
                        trackId: track.id,
                        filePath,
                        segmentIndex: segment.index,
                        startTime,
                    });
                }

                startTime += segment.duration;
            }
        }

        return jobs.sort((a, b) => a.startTime - b.startTime);
    }

    private async addExisting(filePath: string): Promise<boolean> {
        try {
            const { size } = await stat(filePath);
            this.downloadedBytes += BigInt(size);
            return true;
        } catch {
            return false;
        }
    }

    /**
     * Run the jobs with at most `concurrency` downloads at a time,
     * stopping all of them at the first failure.
     */
    private async runPool(jobs: DownloadJob[]): Promise<void> {
        const failure = new AbortController();
        const signal = AbortSignal.any([this.options.signal, failure.signal]);

        let next = 0;
        let firstError: unknown;

        const worker = async () => {
            while (next < jobs.length && !signal.aborted) {
                const job = jobs[next++];

                try {
                    await this.downloadJob(job, signal);
                } catch (error) {
                    if (!signal.aborted) {
                        firstError = error;
                        failure.abort(error);
                    }
                    return;
                }
            }
        };

        await Promise.all(
            Array.from(
                { length: Math.min(this.concurrency, jobs.length) },
                worker,
            ),
        );

        this.options.signal.throwIfAborted();

        if (firstError !== undefined) {
            throw firstError;
        }
    }

    /**
     * Download a job, resolving the source again when its URL has expired.
     */
    private async downloadJob(
        job: DownloadJob,
        signal: AbortSignal,
    ): Promise<void> {
        for (;;) {
            const generation = this.generation;

            try {
                await this.http.withRetries(
                    () => this.fetchToFile(job, signal),
                    signal,
                );
                return;
            } catch (error) {
                if (!(error instanceof HlsHttpError) || !error.isExpired) {
                    throw error;
                }

                await this.refresh(generation, error);
            }
        }
    }

    private async fetchToFile(
        job: DownloadJob,
        signal: AbortSignal,
    ): Promise<void> {
        const track = this.getTrack(job.trackId);
        const segment =
            job.segmentIndex !== undefined
                ? track.segments[job.segmentIndex]
                : undefined;
        const resource: HlsResource =
            segment ?? track.initSegments[job.initIndex!];

        const decipher = segment?.key
            ? createDecipheriv(
                  'aes-128-cbc',
                  await this.getKey(segment.key, signal),
                  segment.key.iv ?? this.sequenceToIv(segment.sequence),
              )
            : undefined;

        const partPath = `${job.filePath}.part`;

        await this.http.request(
            resource,
            this.source.stream,
            signal,
            async (response) => {
                if (!response.body) {
                    throw new Error(`Empty response for ${job.filePath}`);
                }

                const body = Readable.fromWeb(response.body as ReadableStream);
                const output = createWriteStream(partPath);

                if (decipher) {
                    await pipeline(body, decipher, output, { signal });
                } else {
                    await pipeline(body, output, { signal });
                }
            },
        );

        const { size } = await stat(partPath);
        await rename(partPath, job.filePath);

        this.consecutiveRefreshes = 0;
        this.downloadedBytes += BigInt(size);
        if (segment && track.kind === HlsTrackKind.VIDEO) {
            this.completedSeconds += segment.duration;
        }

        this.reportProgress();
    }

    /**
     * Get an `AES-128` key, downloading it once per URL.
     */
    private getKey(key: HlsKey, signal: AbortSignal): Promise<Buffer> {
        let promise = this.keys.get(key.url);

        if (!promise) {
            promise = (async () => {
                const buffer = await this.http.request(
                    { url: key.url },
                    this.source.stream,
                    signal,
                    async (response) =>
                        Buffer.from(await response.arrayBuffer()),
                );

                if (buffer.length !== 16) {
                    throw new Error(
                        `Invalid AES-128 key: expected 16 bytes, got ${buffer.length}`,
                    );
                }

                return buffer;
            })();

            this.keys.set(key.url, promise);
            // Don't cache failures, so a retry downloads the key again.
            promise.catch(() => this.keys.delete(key.url));
        }

        return promise;
    }

    /**
     * IV of a segment without an explicit one: its media sequence number,
     * as a 128-bit big-endian integer.
     */
    private sequenceToIv(sequence: number): Buffer {
        const iv = Buffer.alloc(16);
        iv.writeBigUInt64BE(BigInt(sequence), 8);
        return iv;
    }

    /**
     * Resolve the source again and replace the stale URLs. Concurrent jobs
     * share a single refresh, and jobs that failed with URLs older than the
     * current ones just retry.
     *
     * @throws If the source is still expired after `refreshLimit` consecutive
     * refreshes, or if the playlists have changed.
     */
    private async refresh(
        generation: number,
        cause: HlsHttpError,
    ): Promise<void> {
        if (generation !== this.generation) {
            return;
        }

        this.refreshing ??= (async () => {
            if (this.consecutiveRefreshes >= this.refreshLimit) {
                throw new Error(
                    `Source still unavailable after ${this.consecutiveRefreshes} consecutive refresh(es): ${cause.message}`,
                    { cause },
                );
            }

            this.consecutiveRefreshes++;
            this.logger.log(
                `Source expired (${cause.message}), resolving it again (${this.consecutiveRefreshes}/${this.refreshLimit})`,
            );

            const source = await this.options.refresh();

            if (
                this.getFingerprint(source) !== this.getFingerprint(this.source)
            ) {
                throw new Error(
                    'The playlists changed while downloading, the download must be restarted',
                );
            }

            this.source = source;
            this.tracks = new Map(
                source.tracks.map((track) => [track.id, track]),
            );
            this.keys.clear();
            this.generation++;
        })().finally(() => {
            this.refreshing = undefined;
        });

        await this.refreshing;
    }

    private reportProgress(): void {
        const now = Date.now();

        this.speedSamples.push({ time: now, seconds: this.completedSeconds });
        while (
            this.speedSamples.length > 2 &&
            now - this.speedSamples[0].time > SPEED_WINDOW_MS
        ) {
            this.speedSamples.shift();
        }

        const first = this.speedSamples[0];
        const elapsedSeconds = (now - first.time) / 1000;

        const progress: HlsDownloadProgress = {
            downloadedBytes: this.downloadedBytes,
            completedSeconds: this.completedSeconds,
            totalSeconds: this.totalSeconds,
            speed:
                elapsedSeconds >= 2
                    ? (this.completedSeconds - first.seconds) / elapsedSeconds
                    : undefined,
        };

        this.options.onProgress?.(progress);
    }

    /**
     * Write the media playlist of a downloaded track, pointing to the local files.
     */
    private async writeLocalPlaylist(track: HlsTrack): Promise<HlsLocalTrack> {
        const targetDuration = Math.ceil(
            Math.max(...track.segments.map((segment) => segment.duration)),
        );

        const lines = [
            '#EXTM3U',
            '#EXT-X-VERSION:7',
            `#EXT-X-TARGETDURATION:${targetDuration}`,
            '#EXT-X-MEDIA-SEQUENCE:0',
            '#EXT-X-PLAYLIST-TYPE:VOD',
        ];

        let currentInitIndex: number | undefined;

        for (const segment of track.segments) {
            if (segment.discontinuity) {
                lines.push('#EXT-X-DISCONTINUITY');
            }

            if (
                segment.initIndex !== undefined &&
                segment.initIndex !== currentInitIndex
            ) {
                currentInitIndex = segment.initIndex;
                lines.push(
                    `#EXT-X-MAP:URI="${path.basename(this.getInitPath(track, segment.initIndex))}"`,
                );
            }

            lines.push(
                `#EXTINF:${segment.duration},`,
                path.basename(this.getSegmentPath(track, segment.index)),
            );
        }

        lines.push('#EXT-X-ENDLIST', '');

        const playlistPath = path.join(
            this.options.dir,
            track.id,
            'index.m3u8',
        );
        await writeFile(playlistPath, lines.join('\n'));

        return { id: track.id, kind: track.kind, playlistPath };
    }

    private getTrack(trackId: string): HlsTrack {
        const track = this.tracks.get(trackId);

        if (!track) {
            throw new Error(`Unknown track '${trackId}'`);
        }

        return track;
    }

    private getSegmentPath(track: HlsTrack, index: number): string {
        return path.join(
            this.options.dir,
            track.id,
            `${String(index).padStart(5, '0')}.${track.extension}`,
        );
    }

    private getInitPath(track: HlsTrack, initIndex: number): string {
        return path.join(this.options.dir, track.id, `init-${initIndex}.mp4`);
    }
}
