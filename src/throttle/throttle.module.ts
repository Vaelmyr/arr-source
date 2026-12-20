import { Global, Module } from '@nestjs/common';
import { SiteThrottleService } from './site-throttle.service.js';

@Global()
@Module({
    providers: [SiteThrottleService],
    exports: [SiteThrottleService],
})
export class ThrottleModule {}
