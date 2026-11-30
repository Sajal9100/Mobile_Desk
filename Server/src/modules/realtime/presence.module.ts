import { Module } from '@nestjs/common';
import { PresenceService } from './presence.service.js';

/** Who is online. Imported by the API (device list) and by the realtime process (the writer). */
@Module({ providers: [PresenceService], exports: [PresenceService] })
export class PresenceModule {}
