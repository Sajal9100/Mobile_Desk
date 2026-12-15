import { Module } from '@nestjs/common';
import { CoreModule } from './core.module.js';
import { HealthModule } from './modules/health/health.module.js';
import { RealtimeGatewayModule } from './modules/realtime/realtime-gateway.module.js';

/**
 * The Socket.IO process: the gateway plus /health and /ready. No other HTTP route belongs here
 * (this port has no global AuthGuard), which a test pins.
 */
@Module({ imports: [CoreModule, HealthModule, RealtimeGatewayModule] })
export class RealtimeModule {}
