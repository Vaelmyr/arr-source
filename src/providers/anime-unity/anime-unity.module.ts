import { HttpModule } from '@nestjs/axios';
import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AnimeUnityClient } from './anime-unity.client.js';
import { AnimeUnityMapper } from './anime-unity.mapper.js';
import { AnimeUnityProvider } from './anime-unity.provider.js';
import { MetadataModule } from '../../metadata/metadata.module.js';
import { VixcloudModule } from '../../extractors/vixcloud/vixcloud.module.js';

@Module({
    imports: [
        HttpModule.registerAsync({
            inject: [ConfigService],
            useFactory: (config: ConfigService) => ({
                baseURL: config.getOrThrow<string>('ANIMEUNITY_URL'),
                timeout: 30_000,
            }),
        }),
        VixcloudModule,
        MetadataModule,
    ],
    providers: [AnimeUnityClient, AnimeUnityProvider, AnimeUnityMapper],
    exports: [AnimeUnityProvider],
})
export class AnimeUnityModule {}
