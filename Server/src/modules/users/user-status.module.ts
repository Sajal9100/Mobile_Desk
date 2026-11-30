import { Module } from '@nestjs/common';
import { UserStatusService } from './user-status.service.js';

/**
 * The cached "may this user act?" answer, on its own so the realtime process can use it without
 * mounting the users controller (GET /api/me) on its HTTP port.
 */
@Module({ providers: [UserStatusService], exports: [UserStatusService] })
export class UserStatusModule {}
