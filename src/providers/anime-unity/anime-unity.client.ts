import { HttpService } from '@nestjs/axios';
import { Injectable } from '@nestjs/common';
import { firstValueFrom } from 'rxjs';
import { SiteThrottleService } from '../../throttle/site-throttle.service.js';
import { InertiaClient } from '../inertia.client.js';
import {
    AnimeUnityAnimeDto,
    AnimeUnityEpisodesPageDto,
    AnimeUnityLatestVideoDto,
    AnimeUnityLatestEpisodesResponseDto,
    AnimeUnitySearchResponseDto,
    AnimeUnityVideoDownloadsDto,
} from './anime-unity.types.js';

@Injectable()
export class AnimeUnityClient extends InertiaClient {
    constructor(http: HttpService, throttle: SiteThrottleService) {
        super(http);

        throttle.attach(this.http.axiosRef);
    }

    public async search(query: string): Promise<AnimeUnityAnimeDto[]> {
        return (
            await this.getJson<AnimeUnitySearchResponseDto>('/api/search', {
                q: query,
            })
        ).data;
    }

    /**
     * Get a page of the episodes of an anime, from the episode `start`
     * (1-based) up to the end of its page (`tab_size` episodes per page).
     */
    public async getEpisodes(
        animeId: number,
        start: number,
    ): Promise<AnimeUnityEpisodesPageDto> {
        return this.getJson<AnimeUnityEpisodesPageDto>(
            `/api/anime/${animeId}/episodes`,
            { start },
        );
    }

    /**
     * Get the downloadable renditions (quality and size) of the videos
     * of an episode, one per language.
     */
    public async getEpisodeDownloads(
        episodeId: number,
    ): Promise<AnimeUnityVideoDownloadsDto[]> {
        return this.getJson<AnimeUnityVideoDownloadsDto[]>(
            `/api/episodes/${episodeId}/downloads`,
        );
    }

    /**
     * Get the videos of the latest episodes, newest first.
     */
    public async getLatestEpisodes(): Promise<AnimeUnityLatestVideoDto[]> {
        return (
            await this.getJson<AnimeUnityLatestEpisodesResponseDto>(
                '/api/home/latest-episodes',
            )
        ).data;
    }

    private async getJson<T>(
        url: string,
        params?: Record<string, string | number>,
    ): Promise<T> {
        const { data } = await firstValueFrom(
            this.http.get<T>(url, {
                params,
                headers: { Accept: 'application/json' },
            }),
        );

        return data;
    }
}
