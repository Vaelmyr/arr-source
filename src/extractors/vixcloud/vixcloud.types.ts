export class VixcloudWindowPropertiesDto {
    video?: {
        id: string;
        filename: string;
    };

    streams?: Array<{
        name: string;
        active: boolean;
        url: string;
    }>;

    masterPlaylist?: {
        params: {
            token: string;
            expires: string;
            asn: string;
        };
        url: string;
    };

    canPlayFHD?: boolean;
    thumbnailsUrl?: string;
    downloadUrl?: string;
}

export class VixcloudExtractOptionsDto {
    /** URL of the page embedding the player, required by VixCloud. */
    referer?: string;
    /** Language of the player (e.g. `it`, `en`), sent with the playlist request. */
    language?: string;
    signal?: AbortSignal;
}
