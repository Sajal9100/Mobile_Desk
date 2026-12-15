import { Module } from '@nestjs/common';
import { PushModule } from '../push/push.module.js';
import { DevPushController } from './dev-push.controller.js';
import { DevPushService } from './dev-push.service.js';

/**
 * Development-only helpers (`POST /api/dev/push-test`). AppModule imports this module only when
 * NODE_ENV is not `production`; the service checks the validated configuration again.
 */
@Module({
  imports: [PushModule],
  controllers: [DevPushController],
  providers: [DevPushService],
})
export class DevModule {}
