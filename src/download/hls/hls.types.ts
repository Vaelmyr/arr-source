import type { HlsStreamDto } from '../../extractors/extractors.types.js';

export enum HlsTrackKind {
    VIDEO = 'video',
    AUDIO = 'audio',
    SUBTITLE = 'subtitle',
}

export interface HlsByteRange {
    offset: number;
    length: number;
}

/**
 * A remote file of a media playlist: a segment or an init segment (`EXT-X-MAP`).
 */
export interface HlsResource {
    url: string;
    byteRange?: HlsByteRange;
}

/**
 * An `AES-128` key (`EXT-X-KEY`).
 */
export interface HlsKey {
    url: string;
    /** Explicit IV; when missing, the segment's media sequence number is used. */
    iv?: Buffer;
}

export interface HlsSegment extends HlsResource {
    /** Position in the playlist, also used as the local file name. */
    index: number;
    duration: number;
    /** Media sequence number, used as IV when the key has none. */
    sequence: number;
    discontinuity: boolean;
    key?: HlsKey;
    /** Index of the init segment in `HlsTrack.initSegments`, for fMP4 streams. */
    initIndex?: number;
}

/**
 * A media playlist of the stream: the video, an audio rendition or a subtitle rendition.
 */
export interface HlsTrack {
    /** Stable ID, also the track's directory name: `video`, `audio-0`, `subtitle-0`... */
    id: string;
    kind: HlsTrackKind;
    /** Extension of the local segment files, as expected by the ffmpeg HLS demuxer. */
    extension: string;
    initSegments: HlsResource[];
    segments: HlsSegment[];
}

/**
 * A resolved source: the stream chosen by the provider and its media playlists.
 */
export interface HlsSource {
    stream: HlsStreamDto;
    tracks: HlsTrack[];
}

/**
 * A track downloaded to disk, described by a local media playlist.
 */
export interface HlsLocalTrack {
    id: string;
    kind: HlsTrackKind;
    playlistPath: string;
}

export interface HlsDownloadProgress {
    /** Bytes on disk, including segments downloaded before a resume. */
    downloadedBytes: bigint;
    /** Duration of the downloaded video segments. */
    completedSeconds: number;
    /** Duration of the whole video track. */
    totalSeconds: number;
    /** Seconds of video downloaded per second, over the last few seconds. */
    speed?: number;
}

export interface HlsDownloadOptions {
    /** The per-download temporary directory (`.partial/<id>/`). */
    dir: string;
    signal: AbortSignal;
    /** Resolve the source again, e.g. when the stream token expires. */
    refresh: () => Promise<HlsSource>;
    onProgress?: (progress: HlsDownloadProgress) => void;
}

/**
 * Duration of a track, in seconds.
 */
export function getTrackDuration(track: HlsTrack): number {
    return track.segments.reduce(
        (total, segment) => total + segment.duration,
        0,
    );
}
