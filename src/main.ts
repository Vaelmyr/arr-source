import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';

async function bootstrap() {
    const app = await NestFactory.create(AppModule);

    // Run the shutdown hooks on SIGTERM/SIGINT, so running downloads keep their files.
    app.enableShutdownHooks();

    await app.listen(process.env.PORT ?? 3000);
}

await bootstrap();
