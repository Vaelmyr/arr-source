export class HlsStreamDto {
    url: string;
    userAgent?: string;
    referer?: string;

    width?: number;
    height?: number;
    quality?: string;

    bandwidth?: number;
    codecs?: string[];

    audioTracks?: HlsStreamAudioTrackDto[];
    subtitleTracks?: HlsStreamSubtitleTrackDto[];

    /**
     * ISO 639-2 code of the audio inside the video playlist, for the streams
     * without separate audio tracks (it isn't declared by the playlist).
     */
    muxedAudioLanguage?: string;
}

export class HlsStreamAudioTrackDto {
    url: string;
    name?: string;
    language?: string;

    default: boolean;
    forced?: boolean;
}

export class HlsStreamSubtitleTrackDto {
    url: string;
    name?: string;
    language?: string;

    default: boolean;
    forced?: boolean;
}
