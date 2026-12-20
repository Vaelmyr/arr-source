import { Injectable } from '@nestjs/common';
import { Parser as M3U8Parser, type Segment } from 'm3u8-parser';
import path from 'node:path';
import type { HlsStreamDto } from '../../extractors/extractors.types.js';
import { HlsHttpClient } from './hls-http.client.js';
import {
    type HlsKey,
    type HlsResource,
    type HlsSegment,
    type HlsSource,
    type HlsTrack,
    HlsTrackKind,
} from './hls.types.js';

/**
 * Segment extensions accepted by the ffmpeg HLS demuxer, which by default
 * refuses files whose extension doesn't match their content (`extension_picky`).
 */
const SEGMENT_EXTENSIONS = new Set([
    'ts',
    'aac',
    'ac3',
    'ec3',
    'mp3',
    'm4s',
    'mp4',
    'm4a',
    'm4v',
    'vtt',
    'webvtt',
]);

/**
 * Load the media playlists of a stream (video, audio and subtitle renditions)
 * and turn them into the list of segments to download.
 */
@Injectable()
export class HlsPlaylistLoader {
    constructor(private readonly http: HlsHttpClient) {}

    public async load(
        stream: HlsStreamDto,
        signal: AbortSignal,
    ): Promise<HlsSource> {
        const playlists = [
            {
                id: 'video',
                kind: HlsTrackKind.VIDEO,
                url: stream.url,
            },
            ...(stream.audioTracks ?? []).map((track, index) => ({
                id: `audio-${index}`,
                kind: HlsTrackKind.AUDIO,
                url: track.url,
            })),
            ...(stream.subtitleTracks ?? []).map((track, index) => ({
                id: `subtitle-${index}`,
                kind: HlsTrackKind.SUBTITLE,
                url: track.url,
            })),
        ];

        const tracks = await Promise.all(
            playlists.map(async ({ id, kind, url }) => {
                const source = await this.http.getText(url, stream, signal);
                return this.parseTrack(id, kind, source, url);
            }),
        );

        return { stream, tracks };
    }

    private parseTrack(
        id: string,
        kind: HlsTrackKind,
        source: string,
        playlistUrl: string,
    ): HlsTrack {
        const parser = new M3U8Parser();
        parser.push(source);
        parser.end();

        const { manifest } = parser;

        if (manifest.playlists?.length) {
            throw new Error(
                `Playlist of track '${id}' is a master playlist, expected a media playlist`,
            );
        }

        if (!manifest.endList) {
            throw new Error(
                `Playlist of track '${id}' is a live stream, which is not supported`,
            );
        }

        if (!manifest.segments.length) {
            throw new Error(`Playlist of track '${id}' has no segments`);
        }

        const initSegments: HlsResource[] = [];
        const mediaSequence = manifest.mediaSequence ?? 0;

        const segments = manifest.segments.map(
            (segment, index): HlsSegment => ({
                index,
                url: new URL(segment.uri, playlistUrl).toString(),
                byteRange: segment.byterange,
                duration: segment.duration,
                sequence: mediaSequence + index,
                discontinuity: segment.discontinuity === true,
                key: this.parseKey(segment, playlistUrl, id),
                initIndex: segment.map
                    ? this.addInitSegment(initSegments, {
                          url: new URL(segment.map.uri, playlistUrl).toString(),
                          byteRange: segment.map.byterange,
                      })
                    : undefined,
            }),
        );

        return {
            id,
            kind,
            extension: this.getExtension(kind, segments, initSegments),
            initSegments,
            segments,
        };
    }

    private parseKey(
        segment: Segment,
        playlistUrl: string,
        trackId: string,
    ): HlsKey | undefined {
        const method = segment.key?.method;

        if (!segment.key || !method || method === 'NONE') {
            return undefined;
        }

        if (method !== 'AES-128') {
            throw new Error(
                `Playlist of track '${trackId}' uses unsupported encryption '${method}'`,
            );
        }

        let iv: Buffer | undefined;

        if (segment.key.iv) {
            // The parser stores the IV as four big-endian 32-bit words.
            iv = Buffer.alloc(16);
            segment.key.iv.forEach((word, index) =>
                iv!.writeUInt32BE(word >>> 0, index * 4),
            );
        }

        return {
            url: new URL(segment.key.uri, playlistUrl).toString(),
            iv,
        };
    }

    /**
     * Add an init segment if not already present, returning its index.
     */
    private addInitSegment(
        initSegments: HlsResource[],
        initSegment: HlsResource,
    ): number {
        const index = initSegments.findIndex(
            (existing) =>
                existing.url === initSegment.url &&
                existing.byteRange?.offset === initSegment.byteRange?.offset &&
                existing.byteRange?.length === initSegment.byteRange?.length,
        );

        if (index !== -1) {
            return index;
        }

        initSegments.push(initSegment);
        return initSegments.length - 1;
    }

    private getExtension(
        kind: HlsTrackKind,
        segments: HlsSegment[],
        initSegments: HlsResource[],
    ): string {
        const extension = path
            .extname(new URL(segments[0].url).pathname)
            .slice(1)
            .toLowerCase();

        if (SEGMENT_EXTENSIONS.has(extension)) {
            return extension;
        }

        if (kind === HlsTrackKind.SUBTITLE) {
            return 'vtt';
        }

        return initSegments.length > 0 ? 'm4s' : 'ts';
    }
}
