import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Put,
} from '@nestjs/common';
import { CurrentActor, type Actor } from '../../common/guards/actor.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import type { components } from '../../generated/openapi.js';
import type { PublicDevice } from './device.mapper.js';
import {
  deviceIdParamSchema,
  pushTokenBodySchema,
  registerDeviceBodySchema,
  renameDeviceBodySchema,
  type PushTokenBody,
  type RegisterDeviceBody,
  type RenameDeviceBody,
} from './devices.schemas.js';
import { DevicesService } from './devices.service.js';

/**
 * Thin on purpose: validate, call the service, return its result. Every route here needs a valid
 * access token (the global AuthGuard); who the caller is comes from that token, never from the
 * request.
 */
@Controller('api/devices')
export class DevicesController {
  constructor(@Inject(DevicesService) private readonly devices: DevicesService) {}

  @Post('register')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  register(
    @CurrentActor() actor: Actor,
    @Body(new ZodValidationPipe(registerDeviceBodySchema)) body: RegisterDeviceBody,
  ): Promise<components['schemas']['RegisterDeviceResponse']> {
    return this.devices.register(actor, body);
  }

  @Get()
  @Header('Cache-Control', 'no-store')
  list(@CurrentActor() actor: Actor): Promise<{ devices: PublicDevice[] }> {
    return this.devices.list(actor);
  }

  @Patch(':id')
  @Header('Cache-Control', 'no-store')
  rename(
    @CurrentActor() actor: Actor,
    @Param('id', new ZodValidationPipe(deviceIdParamSchema)) id: string,
    @Body(new ZodValidationPipe(renameDeviceBodySchema)) body: RenameDeviceBody,
  ): Promise<{ device: PublicDevice }> {
    return this.devices.rename(actor, id, body);
  }

  @Delete(':id')
  @HttpCode(204)
  remove(
    @CurrentActor() actor: Actor,
    @Param('id', new ZodValidationPipe(deviceIdParamSchema)) id: string,
  ): Promise<void> {
    return this.devices.remove(actor, id);
  }

  @Put(':id/push-token')
  @HttpCode(204)
  setPushToken(
    @CurrentActor() actor: Actor,
    @Param('id', new ZodValidationPipe(deviceIdParamSchema)) id: string,
    @Body(new ZodValidationPipe(pushTokenBodySchema)) body: PushTokenBody,
  ): Promise<void> {
    return this.devices.setPushToken(actor, id, body);
  }
}
