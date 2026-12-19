import {
    CanActivate,
    ExecutionContext,
    Injectable,
    UnauthorizedException,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { Request } from 'express';
import { ConfigService } from '@nestjs/config';
import { SabnzbdApiQuery, SabnzbdApiMode } from './sabnzbd.types.js';
import { isValidApiKey } from '../common/api-key.utils.js';

/**
 * Guard to validate Sabnzbd API requests.
 * It checks for the presence of the `apikey` query parameter for search requests
 * and validates it against the expected API key.
 *
 * If the `apikey` is missing or invalid, it throws an `UnauthorizedException`.
 */
@Injectable()
export class SabnzbdApiGuard implements CanActivate {
    constructor(private readonly config: ConfigService) {}

    canActivate(
        context: ExecutionContext,
    ): boolean | Promise<boolean> | Observable<boolean> {
        const request = context.switchToHttp().getRequest<Request>();
        const query = request.query as SabnzbdApiQuery;

        const requiresApiKey =
            query.mode === SabnzbdApiMode.GET_CONFIG ||
            query.mode === SabnzbdApiMode.QUEUE ||
            query.mode === SabnzbdApiMode.HISTORY ||
            query.mode === SabnzbdApiMode.ADD_FILE;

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
