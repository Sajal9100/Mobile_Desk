import { Module } from '@nestjs/common';
import { PushService } from './push.service.js';

/** The producer side of push: queue a message. API process. The worker sends it. */
@Module({ providers: [PushService], exports: [PushService] })
export class PushModule {}
