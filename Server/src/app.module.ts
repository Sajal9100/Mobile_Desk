import { Module } from '@nestjs/common';
import { CoreModule } from './core.module.js';
import { AuthModule } from './modules/auth/auth.module.js';
import { DevModule } from './modules/dev/dev.module.js';
import { DevicesModule } from './modules/devices/devices.module.js';
import { HealthModule } from './modules/health/health.module.js';
import { IntegrityModule } from './modules/integrity/integrity.module.js';
import { RealtimeTicketsModule } from './modules/realtime/realtime-tickets.module.js';
import { UsersModule } from './modules/users/users.module.js';

/**
 * The REST API process. Domain modules (auth, users, integrity, devices, sessions, ...) join it
 * phase by phase. AuthModule brings the global guard: every route needs a token unless it is
 * marked @Public().
 */
@Module({
  imports: [
    CoreModule,
    HealthModule,
    UsersModule,
    IntegrityModule,
    AuthModule,
    DevicesModule,
    RealtimeTicketsModule,
    // Development helpers do not exist in production (the service also checks the validated
    // config, so a mistake here still ends in a plain 404).
    ...(process.env['NODE_ENV'] === 'production' ? [] : [DevModule]),
  ],
})
export class AppModule {}
