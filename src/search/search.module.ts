import { Module } from '@nestjs/common';
import { SearchService } from './search.service.js';
import { ProvidersModule } from '../providers/providers.module.js';
import { MetadataModule } from '../metadata/metadata.module.js';

@Module({
    providers: [SearchService],
    exports: [SearchService],
    imports: [ProvidersModule, MetadataModule],
})
export class SearchModule {}
