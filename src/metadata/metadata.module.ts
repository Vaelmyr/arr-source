import { HttpModule } from '@nestjs/axios';
import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TmdbClient } from './tmdb.client.js';

@Module({
    imports: [
        HttpModule.registerAsync({
            inject: [ConfigService],
            useFactory: (config: ConfigService) => ({
                baseURL: config.getOrThrow<string>('TMDB_URL'),
                timeout: 10_000,
            }),
        }),
    ],
    providers: [TmdbClient],
    exports: [TmdbClient],
})
export class MetadataModule {}
