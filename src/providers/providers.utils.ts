/**
 * Build the `SxxEyy` tag, `Sxx` when the episode is missing,
 * or `undefined` when the season is missing.
 */
export function buildEpisodeTag(
    seasonNumber?: number,
    episodeNumber?: string | number,
): string | undefined {
    if (seasonNumber === undefined) {
        return undefined;
    }

    const season = `S${String(seasonNumber).padStart(2, '0')}`;

    if (episodeNumber === undefined || episodeNumber === '') {
        return season;
    }

    return `${season}E${String(episodeNumber).padStart(2, '0')}`;
}
