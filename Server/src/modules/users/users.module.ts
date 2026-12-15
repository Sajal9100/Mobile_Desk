import { Module } from '@nestjs/common';
import { UserStatusModule } from './user-status.module.js';
import { UsersController } from './users.controller.js';
import { UsersService } from './users.service.js';

@Module({
  imports: [UserStatusModule],
  controllers: [UsersController],
  providers: [UsersService],
  exports: [UsersService, UserStatusModule],
})
export class UsersModule {}
