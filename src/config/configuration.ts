import { Logger } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import {
    IsNotEmpty,
    IsOptional,
    IsPort,
    IsString,
    IsUrl,
    validateSync,
} from 'class-validator';
import path from 'node:path';

const logger = new Logger('Configuration');

export const configuration = () => ({
    /**
     * This is the internal download directory for SABnzbd,
     * in case the app is not running in a container
     */
    SABNZBD_INTERNAL_DOWNLOAD_DIR: path.resolve(
        process.env.DATA_ROOT ?? '.dev/data',
        'downloads',
    ),

    /**
     * This is the download directory shared to the *arr stack
     */
    SABNZBD_EXTERNAL_DOWNLOAD_DIR:
        process.env.DOWNLOAD_DIR ?? '/data/downloads',
});

export class EnvConfigDto {
    @IsOptional()
    @IsPort()
    PORT?: string;

    @IsOptional()
    @IsUrl({
        protocols: ['http', 'https'],
        require_protocol: true,
        require_tld: false,
    })
    APP_BASE_URL?: string;

    @IsString()
    @IsNotEmpty()
    DATABASE_URL: string;

    @IsString()
    @IsNotEmpty()
    API_KEY: string;

    @IsOptional()
    @IsString()
    @IsNotEmpty()
    DATA_ROOT?: string;

    @IsOptional()
    @IsString()
    @IsNotEmpty()
    DOWNLOAD_DIR?: string;
}

export const validateEnv = (
    config: Record<string, unknown>,
): Record<string, unknown> => {
    const env = plainToInstance(EnvConfigDto, config);

    const errors = validateSync(env);

    if (errors.length > 0) {
        throw new Error(
            `Invalid environment variables: ${errors.map((error) => error.property).join(', ')}`,
        );
    }

    logger.log('Environment variables validated successfully');

    return config;
};
