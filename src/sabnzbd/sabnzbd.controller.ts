import {
    Controller,
    Get,
    Logger,
    Post,
    Query,
    UploadedFile,
    UseGuards,
    UseInterceptors,
    UsePipes,
} from '@nestjs/common';
import {
    SabnzbdAddFileResponseDto,
    SabnzbdApiMode,
    SabnzbdGetConfigResponseDto,
    SabnzbdGetCatsResponseDto,
    SabnzbdServerStatsResponseDto,
    SabnzbdHistoryResponseDto,
    SabnzbdHistoryDeleteResponseDto,
    SabnzbdQueueResponseDto,
    SabnzbdQueueDeleteResponseDto,
    SabnzbdQueuePauseResponseDto,
    SabnzbdQueuePriorityResponseDto,
    SabnzbdPauseResponseDto,
    SabnzbdVersionResponseDto,
    type SabnzbdApiQuery,
} from './sabnzbd.types.js';
import { SabnzbdService } from './sabnzbd.service.js';
import { FileInterceptor } from '@nestjs/platform-express';
import { SabnzbdApiGuard } from './sabnzbd-api.guard.js';
import { SabnzbdQueryPipe } from './sabnzbd-query.pipe.js';
import { omit } from 'es-toolkit/object';

@Controller('sabnzbd')
@UseGuards(SabnzbdApiGuard)
@UsePipes(SabnzbdQueryPipe)
export class SabnzbdController {
    private readonly logger = new Logger(SabnzbdController.name);

    constructor(private readonly sabnzbdService: SabnzbdService) {}

    /**
     * SABnzbd Usenet Download API
     * @see https://sabnzbd.org/wiki/configuration/5.1/api
     */
    @Get('api')
    async handleGetApi(
        @Query() query: SabnzbdApiQuery,
    ): Promise<
        | SabnzbdVersionResponseDto
        | SabnzbdGetConfigResponseDto
        | SabnzbdGetCatsResponseDto
        | SabnzbdServerStatsResponseDto
        | SabnzbdAddFileResponseDto
        | SabnzbdQueueResponseDto
        | SabnzbdQueueDeleteResponseDto
        | SabnzbdQueuePauseResponseDto
        | SabnzbdQueuePriorityResponseDto
        | SabnzbdPauseResponseDto
        | SabnzbdHistoryResponseDto
        | SabnzbdHistoryDeleteResponseDto
    > {
        this.logger.debug(
            `Received GET API request: ${this.formatQuery(query)}`,
        );

        // Raw `name` action: the typed DTOs only model the supported ones,
        // but SABnzbd clients may send others (e.g. `pause`, `resume`).
        const action: unknown = query.name;

        switch (query.mode) {
            case SabnzbdApiMode.VERSION:
                return this.sabnzbdService.version();
            case SabnzbdApiMode.GET_CONFIG:
                return this.sabnzbdService.getConfig();
            case SabnzbdApiMode.GET_CATS:
                return this.sabnzbdService.getCats();
            case SabnzbdApiMode.SERVER_STATS:
                return this.sabnzbdService.serverStats();
            case SabnzbdApiMode.ADD_URL:
                return this.sabnzbdService.addUrl(query);
            case SabnzbdApiMode.PAUSE:
                return this.sabnzbdService.pauseAll();
            case SabnzbdApiMode.RESUME:
                return this.sabnzbdService.resumeAll();
            case SabnzbdApiMode.QUEUE:
                if (query.name === 'delete') {
                    return this.sabnzbdService.deleteQueue(query);
                } else if (query.name === 'pause') {
                    return this.sabnzbdService.pauseQueue(query);
                } else if (query.name === 'resume') {
                    return this.sabnzbdService.resumeQueue(query);
                } else if (query.name === 'priority') {
                    return this.sabnzbdService.setPriority(query);
                } else if (action) {
                    this.logger.warn(
                        `Unsupported queue action: ${String(action)}. Returning empty response.`,
                    );
                    return {} as any;
                }

                return this.sabnzbdService.queue();
            case SabnzbdApiMode.HISTORY:
                if (query.name === 'delete') {
                    return this.sabnzbdService.deleteHistory(query);
                } else if (action) {
                    this.logger.warn(
                        `Unsupported history action: ${String(action)}. Returning empty response.`,
                    );
                    return {} as any;
                }

                return this.sabnzbdService.history();
            default:
                this.logger.warn(
                    `Unsupported SABnzbd API mode: ${query.mode}. Returning empty response.`,
                );
                // throw new Error(`Unsupported SABnzbd API mode: ${query.mode}`);
                return {} as any;
        }
    }

    /**
     * SABnzbd Usenet Download API
     * @see https://sabnzbd.org/wiki/configuration/5.1/api
     */
    @Post('api')
    @UseInterceptors(
        FileInterceptor('name', { limits: { fileSize: 1_048_576 } }),
    )
    async handlePostApi(
        @Query() query: SabnzbdApiQuery,
        @UploadedFile() file?: Express.Multer.File,
    ): Promise<SabnzbdAddFileResponseDto> {
        this.logger.debug(
            `Received POST API request: ${this.formatQuery(query)}`,
            file,
        );

        switch (query.mode) {
            case SabnzbdApiMode.ADD_FILE:
                return this.sabnzbdService.addFile(query, file);
            default:
                throw new Error(`Unsupported SABnzbd API mode: ${query.mode}`);
        }
    }

    /**
     * The query, for the logs, without the API key: neither its own nor the
     * ones inside URL values (e.g. the NZB URL of `addurl`).
     */
    private formatQuery(query: SabnzbdApiQuery): string {
        return JSON.stringify(omit(query, ['apikey'])).replace(
            /(apikey=)[^&"]*/gi,
            '$1***',
        );
    }
}
