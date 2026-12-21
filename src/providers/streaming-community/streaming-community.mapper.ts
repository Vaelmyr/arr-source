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
                // For TV shows the last air date isn't the year of the show.
                forMember(
                    (d) => d.year,
                    mapFrom((s) =>
                        s.type === 'movie'
                            ? this.getYear(s.release_date ?? s.last_air_date)
                            : undefined,
                    ),
                ),
            );

            // StreamingCommunityReleaseDto -> ProviderReleaseDto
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
                    (d) => d.mediaType,
                    mapFrom((s) => (s.type === 'movie' ? 'movie' : 'tv')),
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
                    (d) => d.year,
                    mapFrom((s) => s.year),
                ),
                forMember(
                    (d) => d.tmdbId,
                    mapFrom((s) => s.tmdbId),
                ),
                forMember(
                    (d) => d.imdbId,
                    mapFrom((s) => s.imdbId),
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
                            type: s.type,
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
     * Year of a date of the site (`2010-07-15`), if valid.
     */
    private getYear(date: string | null | undefined): number | undefined {
        const year = Number(date?.slice(0, 4));

        return Number.isInteger(year) && year > 0 ? year : undefined;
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
