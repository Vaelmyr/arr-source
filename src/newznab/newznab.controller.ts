import {
    Controller,
    Get,
    Headers,
    Logger,
    Query,
    UseGuards,
    UseInterceptors,
} from '@nestjs/common';
import { NewznabService } from './newznab.service.js';
import type {
    NewznabApiQuery,
    NewznabCapsResponseDto,
    NewznabGetResponseDto,
    NewznabSearchResponseDto,
} from './newznab.types.js';
import { NewznabApiType } from './newznab.types.js';
import { NewznabApiGuard } from './newznab-api.guard.js';
import { NewznabTypeInterceptor } from './newznab-type.interceptor.js';
import { omit } from 'es-toolkit/object';
import type { EpisodeNumbering } from '../search/search.types.js';

@Controller('newznab')
@UseGuards(NewznabApiGuard)
@UseInterceptors(NewznabTypeInterceptor)
export class NewznabController {
    private readonly logger = new Logger(NewznabController.name);

    constructor(private readonly newznabService: NewznabService) {}

    /**
     * NEWZNAB Usenet Searching Web API
     * @see https://newznab.readthedocs.io/en/latest/misc/api.html
     */
    @Get('api')
    async handleApi(
        @Query() query: NewznabApiQuery,
        @Headers('user-agent') userAgent: string | undefined,
    ): Promise<
        | NewznabCapsResponseDto
        | NewznabSearchResponseDto
        | NewznabGetResponseDto
    > {
        const numbering: unknown = query.numbering;
        query = omit(query, ['apikey', 'numbering']) as NewznabApiQuery;

        this.logger.debug(
            `Received API request: ${JSON.stringify(query)}, Numbering=${String(numbering)}, User-Agent=${userAgent}`,
        );

        switch (query.t) {
            case NewznabApiType.CAPS:
                return this.newznabService.caps();
            case NewznabApiType.SEARCH:
            case NewznabApiType.TV_SEARCH:
            case NewznabApiType.MOVIE:
                return this.newznabService.search(
                    query,
                    this.getEpisodeNumbering(numbering, userAgent),
                );
            case NewznabApiType.GET:
                return this.newznabService.get(query);
        }
    }

    /**
     * How the client numbers the seasons and episodes of the anime: as the
     * `numbering` parameter says (`tvdb` or `tmdb`, e.g. in the additional
     * parameters of the indexer), or else from the User-Agent: Sonarr
     * (`Sonarr/<version> (<os>)`) as on TVDB, and Prowlarr too, which
     * forwards the searches of Sonarr with its own; the others (HolyArrs)
     * as on TMDB.
     */
    private getEpisodeNumbering(
        numbering: unknown,
        userAgent: string | undefined,
    ): EpisodeNumbering {
        if (numbering === 'tvdb' || numbering === 'tmdb') {
            return numbering;
        }

        return userAgent?.startsWith('Sonarr/') ||
            userAgent?.startsWith('Prowlarr/')
            ? 'tvdb'
            : 'tmdb';
    }
}
