import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AutomapperModule } from '@automapper/nestjs';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { classes } from '@automapper/classes';
import { NewznabModule } from './newznab/newznab.module.js';
import { configuration, validateEnv } from './config/configuration.js';
import { SearchModule } from './search/search.module.js';
import { ProvidersModule } from './providers/providers.module.js';
import { SabnzbdModule } from './sabnzbd/sabnzbd.module.js';
import { DownloadModule } from './download/download.module.js';
import { PrismaModule } from './prisma/prisma.module.js';
import { CacheModule } from './cache/cache.module.js';
import { ThrottleModule } from './throttle/throttle.module.js';

@Module({
    imports: [
        ConfigModule.forRoot({
            load: [configuration],
            expandVariables: true,
            validate: validateEnv,
            cache: true,
            isGlobal: true,
        }),
        AutomapperModule.forRoot({
            strategyInitializer: classes(),
        }),
        EventEmitterModule.forRoot(),
        PrismaModule,
        CacheModule,
        ThrottleModule,
        NewznabModule,
        SabnzbdModule,
        SearchModule,
        ProvidersModule,
        DownloadModule,
    ],
    controllers: [],
})
export class AppModule {}
