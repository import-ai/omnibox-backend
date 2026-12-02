import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { APIKeyModule } from 'omniboxd/api-key/api-key.module';
import { NamespacesModule } from 'omniboxd/namespaces/namespaces.module';
import { NotificationsModule } from 'omniboxd/notifications/notifications.module';

import { ApplicationsController } from './applications.controller';
import { Applications } from './applications.entity';
import { ApplicationsService } from './applications.service';
import { QQBot } from './apps/qq-bot';
import { TelegramBot } from './apps/telegram-bot';
import { WechatBot } from './apps/wechat-bot';
import { WechatClaw } from './apps/wechat-claw';
import { WechatOaBot } from './apps/wechat-oa-bot';
import { InternalApplicationsController } from './internal.applications.controller';
import { InternalTokenGuard } from './internal-token.guard';

@Module({
  providers: [
    ApplicationsService,
    WechatBot,
    QQBot,
    WechatClaw,
    WechatOaBot,
    TelegramBot,
    InternalTokenGuard,
  ],
  controllers: [ApplicationsController, InternalApplicationsController],
  exports: [ApplicationsService],
  imports: [
    TypeOrmModule.forFeature([Applications]),
    APIKeyModule,
    NamespacesModule,
    NotificationsModule,
  ],
})
export class ApplicationsModule {}
