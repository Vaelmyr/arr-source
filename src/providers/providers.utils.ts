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

/**
 * Release title tags recognized by Sonarr/Radarr for each audio language,
 * by ISO 639-2 code (both the bibliographic and terminology forms).
 * Languages without a known tag are left out of the title.
 */
const LANGUAGE_TAGS: Record<string, string> = {
    ita: 'ITA',
    eng: 'ENG',
    ger: 'GER',
    deu: 'GER',
    fre: 'FRE',
    fra: 'FRE',
    spa: 'SPA',
    jpn: 'JPN',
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
