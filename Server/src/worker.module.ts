import { Module } from '@nestjs/common';
import { CoreModule } from './core.module.js';
import { AuthMaintenanceModule } from './modules/auth/auth-maintenance.module.js';
import { PushWorkerModule } from './modules/push/push-worker.module.js';

/** The BullMQ worker process: the hourly refresh-token cleanup (Phase 2) and the push sender (Phase 3). */
@Module({ imports: [CoreModule, AuthMaintenanceModule, PushWorkerModule] })
export class WorkerModule {}
