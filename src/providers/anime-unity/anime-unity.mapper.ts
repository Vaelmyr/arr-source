import {
    createMap,
    forMember,
    fromValue,
    mapFrom,
    type Mapper,
    type MappingProfile,
} from '@automapper/core';
import { AutomapperProfile, InjectMapper } from '@automapper/nestjs';
import { Injectable } from '@nestjs/common';
import { ProviderReleaseDto } from '../providers.types.js';
import {
    AnimeUnityDownloadRefDataDto,
    AnimeUnityReleaseDto,
} from './anime-unity.types.js';

/**
 * ISO 639-2 codes of the languages of the site that differ from it.
 */
const LANGUAGE_CODES: Record<string, string> = {
    chn: 'chi',
};

@Injectable()
export class AnimeUnityMapper extends AutomapperProfile {
    constructor(@InjectMapper() readonly mapper: Mapper) {
        super(mapper);
    }

    override get profile(): MappingProfile {
        return (mapper) => {
            // AnimeUnityReleaseDto -> ProviderReleaseDto
            createMap(
                mapper,
                AnimeUnityReleaseDto,
                ProviderReleaseDto,
                forMember((d) => d.providerId, fromValue('anime-unity')),
                forMember(
                    (d) => d.id,
                    mapFrom((s) => `${s.id}:${s.quality}`),
                ),
                forMember(
                    (d) => d.mediaType,
                    mapFrom((s) => (s.type === 'movie' ? 'movie' : 'tv')),
                ),
                forMember(
                    (d) => d.title,
                    mapFrom((s) => s.mediaTitle),
                ),
                forMember((d) => d.episodeTitle, fromValue(undefined)),
                forMember(
                    (d) => d.year,
                    mapFrom((s) => s.year),
                ),
                forMember(
                    (d) => d.tvdbId,
                    mapFrom((s) => s.tvdbId),
                ),
                forMember(
                    (d) => d.tmdbId,
                    mapFrom((s) => s.tmdbId),
                ),
                forMember((d) => d.imdbId, fromValue(undefined)),
                forMember(
                    (d) => d.seasonNumber,
                    mapFrom((s) => s.seasonNumber),
                ),
                forMember(
                    (d) => d.episodeNumber,
                    mapFrom((s) => s.episodeNumber),
                ),
                forMember(
                    (d) => d.quality,
                    mapFrom((s) => s.quality),
                ),
                forMember(
                    (d) => d.size,
                    mapFrom((s) => s.size),
                ),
                forMember(
                    (d) => d.publishedAt,
                    mapFrom((s) => s.publishedAt),
                ),
                forMember(
                    (d) => d.audioLanguages,
                    mapFrom((s) => [toLanguageCode(s.language)]),
                ),
                // The videos not dubbed in Italian have Italian subtitles,
                // burned into the video.
                forMember(
                    (d) => d.subtitleLanguages,
                    mapFrom((s) =>
                        toLanguageCode(s.language) === 'ita' ? [] : ['ita'],
                    ),
                ),
                forMember(
                    (d) => d.downloadRef,
                    mapFrom((s) => ({
                        providerId: 'anime-unity',
                        itemId: `${s.id}:${s.quality}`,

                        data: {
                            type: s.type,
                            animeId: s.animeId,
                            animeSlug: s.animeSlug,
                            videoId: s.videoId,
                            language: s.language,
                            quality: s.quality,
                        } satisfies AnimeUnityDownloadRefDataDto,
                    })),
                ),
            );
        };
    }
}

/**
 * ISO 639-2 code of a language of the site (`ita`, `jpn`, `chn`).
 */
export function toLanguageCode(language: string): string {
    const code = language.trim().toLowerCase();

    return LANGUAGE_CODES[code] ?? code;
}
