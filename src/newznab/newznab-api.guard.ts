import {
    CanActivate,
    ExecutionContext,
    Injectable,
    UnauthorizedException,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { Request } from 'express';
import { NewznabApiQuery, NewznabApiType } from './newznab.types.js';
import { ConfigService } from '@nestjs/config';
import { isValidApiKey } from '../common/api-key.utils.js';

/**
 * Guard to validate Newznab API requests.
 * It checks for the presence of the `apikey` query parameter for search requests
 * and validates it against the expected API key.
 *
 * If the `apikey` is missing or invalid, it throws an `UnauthorizedException`.
 */
@Injectable()
export class NewznabApiGuard implements CanActivate {
    constructor(private readonly config: ConfigService) {}

    canActivate(
        context: ExecutionContext,
    ): boolean | Promise<boolean> | Observable<boolean> {
        const request = context.switchToHttp().getRequest<Request>();
        const query = request.query as NewznabApiQuery;

        const requiresApiKey =
            query.t === NewznabApiType.SEARCH ||
            query.t === NewznabApiType.TV_SEARCH ||
            query.t === NewznabApiType.MOVIE ||
            query.t === NewznabApiType.GET;

        if (requiresApiKey && !query.apikey) {
            throw new UnauthorizedException(
                'Missing required query parameter: apikey',
            );
        }

        if (
            query.apikey &&
            !isValidApiKey(query.apikey, this.config.get<string>('API_KEY'))
        ) {
            throw new UnauthorizedException('Invalid API key');
        }

        return true;
    }
}
