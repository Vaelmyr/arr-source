import {
    BadRequestException,
    Injectable,
    type ArgumentMetadata,
    type PipeTransform,
} from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import {
    SabnzbdAddFileQueryDto,
    SabnzbdApiMode,
    type SabnzbdApiQuery,
} from './sabnzbd.types.js';

@Injectable()
export class SabnzbdQueryPipe implements PipeTransform {
    transform(value: unknown, metadata: ArgumentMetadata): unknown {
        if (metadata.type !== 'query') {
            return value;
        }

        const query = value as SabnzbdApiQuery;

        switch (query.mode) {
            case SabnzbdApiMode.ADD_FILE: {
                const queryInstance = plainToInstance(
                    SabnzbdAddFileQueryDto,
                    query,
                );

                if (validateSync(queryInstance).length > 0) {
                    throw new BadRequestException(
                        'Invalid SABnzbd API query parameters',
                    );
                }

                return queryInstance;
            }
            default:
                return query;
        }
    }
}
