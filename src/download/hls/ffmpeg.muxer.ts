import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import type {
    HlsStreamAudioTrackDto,
    HlsStreamDto,
    HlsStreamSubtitleTrackDto,
} from '../../extractors/extractors.types.js';
import { type HlsLocalTrack, HlsTrackKind } from './hls.types.js';

/**
 * Muxes the locally downloaded HLS tracks into a single file with ffmpeg,
 * without re-encoding audio and video.
 */
@Injectable()
export class FfmpegMuxer {
    private readonly logger = new Logger(FfmpegMuxer.name);

    private readonly stallTimeoutMs: number;

    constructor(config: ConfigService) {
        this.stallTimeoutMs =
            config.getOrThrow<number>('DOWNLOAD_MUX_STALL_TIMEOUT_SECONDS') *
            1000;
    }

    /**
     * Mux the given tracks into `outputPath`.
     * The audio and subtitle metadata are taken from `stream`.
     *
     * @returns The size of the output file, in bytes.
     */
    public async mux(
        tracks: HlsLocalTrack[],
        stream: HlsStreamDto,
        outputPath: string,
        signal?: AbortSignal,
    ): Promise<bigint> {
        const args = this.buildArgs(tracks, stream, outputPath);

        this.logger.debug(`Starting ffmpeg: ffmpeg ${args.join(' ')}`);

        await this.execute(args, signal);

        return BigInt((await stat(outputPath)).size);
    }

    /**
     * Spawn ffmpeg with the given arguments.
     * Aborting the `signal` kills the process and rejects with an `AbortError`.
     * If ffmpeg reports no progress for `stallTimeoutMs`, it is killed too.
     */
    private execute(args: string[], signal?: AbortSignal): Promise<void> {
        return new Promise((resolve, reject) => {
            const process = spawn('ffmpeg', args, {
                // stdin: unused, stdout: `-progress` reports, stderr: error messages.
                stdio: ['ignore', 'pipe', 'pipe'],
                signal,
            });

            // `-progress` writes a report every `-stats_period`: no output
            // for too long means ffmpeg is stuck.
            let isStalled = false;
            const stallTimer = setTimeout(() => {
                isStalled = true;
                process.kill('SIGKILL');
            }, this.stallTimeoutMs);

            process.stdout.on('data', () => stallTimer.refresh());

            let stderr = '';

            process.stderr.setEncoding('utf8');
            process.stderr.on('data', (chunk: string) => {
                stderr += chunk;

                if (stderr.length > 64_000) {
                    stderr = stderr.slice(-64_000);
                }
            });

            process.once('error', (error) => {
                clearTimeout(stallTimer);
                reject(error);
            });

            process.once('close', (code, exitSignal) => {
                clearTimeout(stallTimer);

                if (code === 0) {
                    resolve();
                    return;
                }

                if (isStalled) {
                    reject(
                        new Error(
                            `ffmpeg stalled: no progress for ${this.stallTimeoutMs / 1000}s` +
                                (stderr ? `\n${stderr.trim()}` : ''),
                        ),
                    );
                    return;
                }

                reject(
                    new Error(
                        `ffmpeg exited with code ${code}` +
                            (exitSignal ? ` (${exitSignal})` : '') +
                            (stderr ? `\n${stderr.trim()}` : ''),
                    ),
                );
            });
        });
    }

    private buildArgs(
        tracks: HlsLocalTrack[],
        stream: HlsStreamDto,
        outputPath: string,
    ): string[] {
        const video = tracks.find((track) => track.kind === HlsTrackKind.VIDEO);
        const audioTracks = tracks.filter(
            (track) => track.kind === HlsTrackKind.AUDIO,
        );
        const subtitleTracks = tracks.filter(
            (track) => track.kind === HlsTrackKind.SUBTITLE,
        );

        if (!video) {
            throw new Error('Cannot mux a download without a video track');
        }

        const args: string[] = [
            '-hide_banner',
            '-loglevel',
            'warning',
            '-nostdin',
            '-y',
            // Progress report on stdout every second, used to detect a stall.
            '-progress',
            'pipe:1',
            '-stats_period',
            '1',
        ];

        // Input 0: video, then 1..N: audio renditions, then the subtitles.
        for (const track of [video, ...audioTracks, ...subtitleTracks]) {
            args.push('-i', track.playlistPath);
        }

        args.push('-map', '0:v:0');

        if (audioTracks.length > 0) {
            audioTracks.forEach((_track, index) => {
                args.push('-map', `${1 + index}:a:0`);
            });
        } else {
            // Audio muxed in the video playlist.
            args.push('-map', '0:a?');

            if (stream.muxedAudioLanguage) {
                args.push(
                    '-metadata:s:a',
                    `language=${stream.muxedAudioLanguage}`,
                );
            }
        }

        subtitleTracks.forEach((_track, index) => {
            args.push('-map', `${1 + audioTracks.length + index}:s:0?`);
        });

        args.push('-c:v', 'copy', '-c:a', 'copy', '-c:s', 'srt');

        // Local track `audio-<n>` / `subtitle-<n>` is `stream.*Tracks[n]`.
        this.addAudioMetadata(args, stream.audioTracks ?? []);
        this.addSubtitleMetadata(args, stream.subtitleTracks ?? []);

        args.push(outputPath);

        return args;
    }

    private addAudioMetadata(
        args: string[],
        tracks: HlsStreamAudioTrackDto[],
    ): void {
        tracks.forEach((track, index) => {
            if (track.language) {
                args.push(
                    `-metadata:s:a:${index}`,
                    `language=${track.language}`,
                );
            }

            if (track.name) {
                args.push(`-metadata:s:a:${index}`, `title=${track.name}`);
            }

            args.push(
                `-disposition:a:${index}`,
                track.default ? 'default' : '0',
            );
        });
    }

    private addSubtitleMetadata(
        args: string[],
        tracks: HlsStreamSubtitleTrackDto[],
    ): void {
        tracks.forEach((track, index) => {
            if (track.language) {
                args.push(
                    `-metadata:s:s:${index}`,
                    `language=${track.language}`,
                );
            }

            if (track.name) {
                args.push(`-metadata:s:s:${index}`, `title=${track.name}`);
            }

            const dispositions: string[] = [];

            if (track.default) {
                dispositions.push('default');
            }

            if (track.forced) {
                dispositions.push('forced');
            }

            args.push(
                `-disposition:s:${index}`,
                dispositions.length > 0 ? dispositions.join('+') : '0',
            );
        });
    }
}
