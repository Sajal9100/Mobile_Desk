import { Module } from '@nestjs/common';
import { DeviceStatusService } from './device-status.service.js';

/**
 * The cached "may this device act?" answer, on its own so the guard and the realtime process can
 * use it without pulling in the device endpoints.
 */
@Module({ providers: [DeviceStatusService], exports: [DeviceStatusService] })
export class DeviceStatusModule {}
