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
    type SabnzbdAddQueryDto,
    SabnzbdAddUrlQueryDto,
    SabnzbdApiMode,
    type SabnzbdApiQuery,
} from './sabnzbd.types.js';

/** The query DTOs validated by mode. */
const VALIDATED_QUERIES: Partial<
    Record<SabnzbdApiMode, new () => SabnzbdAddQueryDto>
> = {
    [SabnzbdApiMode.ADD_FILE]: SabnzbdAddFileQueryDto,
    [SabnzbdApiMode.ADD_URL]: SabnzbdAddUrlQueryDto,
};

@Injectable()
export class SabnzbdQueryPipe implements PipeTransform {
    transform(value: unknown, metadata: ArgumentMetadata): unknown {
        if (metadata.type !== 'query') {
            return value;
        }

        const query = value as SabnzbdApiQuery;
        const queryClass = VALIDATED_QUERIES[query.mode];

        if (!queryClass) {
            return query;
        }

        const queryInstance = plainToInstance(queryClass, query);

        if (validateSync(queryInstance).length > 0) {
            throw new BadRequestException(
                'Invalid SABnzbd API query parameters',
            );
        }

        return queryInstance;
    }
}
