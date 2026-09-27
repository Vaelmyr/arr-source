import { Module } from '@nestjs/common';
import { SabnzbdController } from './sabnzbd.controller.js';
import { SabnzbdService } from './sabnzbd.service.js';
import { PrismaService } from '../prisma.service.js';
import { SabnzbdMapper } from './sabnzbd.mapper.js';
import { DownloadModule } from '../download/download.module.js';
import { ProvidersModule } from '../providers/providers.module.js';
import { SabnzbdQueryPipe } from './sabnzbd-query.pipe.js';

@Module({
    imports: [DownloadModule, ProvidersModule],
    controllers: [SabnzbdController],
    providers: [PrismaService, SabnzbdService, SabnzbdMapper, SabnzbdQueryPipe],
})
export class SabnzbdModule {}
