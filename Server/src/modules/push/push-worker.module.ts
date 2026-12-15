import { Module } from '@nestjs/common';
import { ConfigService } from '../../common/config/config.service.js';
import { DisabledPushClient, PUSH_CLIENT, type PushClient } from './push-client.js';
import { FcmPushClient } from './fcm-push-client.js';
import { PushProcessor } from './push.processor.js';
import { PushWorker } from './push.worker.js';

/** The consumer side of push: send the queued messages. Worker process only. */
@Module({
  providers: [
    PushProcessor,
    PushWorker,
    {
      provide: PUSH_CLIENT,
      inject: [ConfigService],
      useFactory: (config: ConfigService): PushClient => {
        const account = config.get('FCM_SERVICE_ACCOUNT_JSON');
        // No credentials: push is disabled, jobs are skipped (the config requires them in production).
        return account === undefined ? new DisabledPushClient() : new FcmPushClient(account);
      },
    },
  ],
})
export class PushWorkerModule {}
