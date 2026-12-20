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
 * It requires the `apikey` query parameter for every mode but `version`,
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

        // Only the version is public, as in SABnzbd: any other mode,
        // including the ones added later, requires the API key.
        const requiresApiKey = query.mode !== SabnzbdApiMode.VERSION;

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
