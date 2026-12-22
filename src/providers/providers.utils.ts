/**
 * Build the `SxxEyy` tag, `Sxx` when the episode is missing, `Eyy` when
 * the season is (an absolute anime episode, as Sonarr reads it),
 * or `undefined` when both are.
 */
export function buildEpisodeTag(
    seasonNumber?: number,
    episodeNumber?: string | number,
): string | undefined {
    const hasEpisode = episodeNumber !== undefined && episodeNumber !== '';

    if (seasonNumber === undefined) {
        // At least 3 digits: Sonarr reads `E89` as S01E89, `E089` as absolute.
        return hasEpisode
            ? `E${String(episodeNumber).padStart(3, '0')}`
            : undefined;
    }

    const season = `S${String(seasonNumber).padStart(2, '0')}`;

    return hasEpisode
        ? `${season}E${String(episodeNumber).padStart(2, '0')}`
        : season;
}

/**
 * Release title tags recognized by Sonarr/Radarr for each audio language,
 * by ISO 639-2 code (both the bibliographic and terminology forms).
 * Languages without a known tag are left out of the title.
 * Sonarr reads `GER`, `FRE` and `JPN` as unknown: the full names instead.
 */
const LANGUAGE_TAGS: Record<string, string> = {
    ita: 'ITA',
    eng: 'ENG',
    ger: 'GERMAN',
    deu: 'GERMAN',
    fre: 'FRENCH',
    fra: 'FRENCH',
    spa: 'SPA',
    jpn: 'JAPANESE',
};

const languageNames = new Intl.DisplayNames(['en'], { type: 'language' });

/**
 * Normalize a language code from a playlist: lowercase, without the
 * `forced-` prefix that some sites use for forced subtitles (`forced-ita`).
 */
export function normalizeLanguageCode(code?: string): string | undefined {
    const normalized = code
        ?.trim()
        .toLowerCase()
        .replace(/^forced-/, '');

    return normalized || undefined;
}

/**
 * Build the language tags of a release title from its audio languages,
 * e.g. `['ita', 'eng']` -> `['ITA', 'ENG']`.
 * Only audio: Sonarr would count a subtitle tag (`SUB.ITA`) as audio.
 */
export function buildLanguageTags(languageCodes: string[]): string[] {
    const tags = languageCodes
        .map((code) => LANGUAGE_TAGS[code])
        .filter((tag): tag is string => tag !== undefined);

    return [...new Set(tags)];
}

/**
 * Get the English name of a language from its code, e.g. `ita` -> `Italian`.
 */
export function getLanguageName(languageCode: string): string {
    try {
        return languageNames.of(languageCode) ?? languageCode;
    } catch {
        return languageCode;
    }
}
