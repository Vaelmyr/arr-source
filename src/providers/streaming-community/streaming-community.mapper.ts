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
import {
    StreamingCommunityMediaDto,
    StreamingCommunityReleaseDto,
} from './streaming-community.types.js';
import { ProviderMediaDto, ProviderReleaseDto } from '../providers.types.js';
import { normalizeLanguageCode } from '../providers.utils.js';

@Injectable()
export class StreamingCommunityMapper extends AutomapperProfile {
    constructor(@InjectMapper() readonly mapper: Mapper) {
        super(mapper);
    }

    override get profile(): MappingProfile {
        return (mapper) => {
            // StreamingCommunityBaseMediaDto -> ProviderBaseMediaDto
            // `tmdbId`, `imdbId` and the original name (alias) are only in the title page.
            //TODO: Add support for `tvdbId` if possible
            createMap(
                mapper,
                StreamingCommunityMediaDto,
                ProviderMediaDto,
                forMember(
                    (d) => d.type,
                    mapFrom((s) => s.type),
                ),
                forMember(
                    (d) => d.id,
                    mapFrom((s) => `${s.id}-${s.slug}`),
                ),
                forMember(
                    (d) => d.canonicalTitle,
                    mapFrom((s) => s.name),
                ),
                forMember(
                    (d) => d.aliases,
                    mapFrom((s) =>
                        s.original_name && s.original_name !== s.name
                            ? [s.original_name]
                            : [],
                    ),
                ),
                forMember(
                    (d) => d.tmdbId,
                    mapFrom((s) => (s.tmdb_id ? Number(s.tmdb_id) : undefined)),
                ),
                forMember((d) => d.tvdbId, fromValue(undefined)),
                forMember(
                    (d) => d.imdbId,
                    mapFrom((s) => s.imdb_id ?? undefined),
                ),
            );

            // StreamingCommunityReleaseDto -> ProviderReleaseDto
            //TODO: Handle `downloadRef` mapping for other types of releases (e.g. movies)
            createMap(
                mapper,
                StreamingCommunityReleaseDto,
                ProviderReleaseDto,
                forMember(
                    (d) => d.providerId,
                    fromValue('streaming-community'),
                ),
                forMember(
                    (d) => d.id,
                    mapFrom((s) => `${s.id}:${s.quality}`),
                ),
                forMember(
                    (d) => d.title,
                    mapFrom((s) => s.mediaTitle),
                ),
                forMember(
                    (d) => d.episodeTitle,
                    mapFrom((s) => s.episodeTitle),
                ),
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
                    mapFrom((s) =>
                        this.getLanguageCodes(
                            s.audioTracks?.length
                                ? s.audioTracks
                                : [{ language: s.muxedAudioLanguage }],
                        ),
                    ),
                ),
                forMember(
                    (d) => d.subtitleLanguages,
                    mapFrom((s) => this.getLanguageCodes(s.subtitleTracks)),
                ),
                forMember(
                    (d) => d.downloadRef,
                    mapFrom((s) => ({
                        providerId: 'streaming-community',
                        itemId: `${s.id}:${s.quality}`,

                        data: {
                            type: 'episode',
                            titleId: s.titleId,
                            episodeId: s.episodeId,
                            quality: s.quality,
                        },
                    })),
                ),
            );
        };
    }

    /**
     * ISO 639-2 codes of the given tracks, without duplicates.
     */
    private getLanguageCodes(
        tracks: Array<{ language?: string }> | undefined,
    ): string[] {
        const codes = (tracks ?? [])
            .map((track) => normalizeLanguageCode(track.language))
            .filter((code): code is string => code !== undefined);

        return [...new Set(codes)];
    }
}
