import { Controller, HttpCode, Inject, Post } from '@nestjs/common';
import { CurrentActor, type Actor } from '../../common/guards/actor.js';
import { DevPushService } from './dev-push.service.js';

/** Protected by the global AuthGuard like every route. Only exists outside production. */
@Controller('api/dev')
export class DevPushController {
  constructor(@Inject(DevPushService) private readonly dev: DevPushService) {}

  @Post('push-test')
  @HttpCode(204)
  pushTest(@CurrentActor() actor: Actor): Promise<void> {
    return this.dev.sendTestPush(actor);
  }
}
