import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CaptchaModule } from 'omniboxd/captcha/captcha.module';
import { CacheService } from 'omniboxd/common/cache.service';
import { MailModule } from 'omniboxd/mail/mail.module';
import { RateLimitModule } from 'omniboxd/rate-limit/rate-limit.module';
import { ResourceContributorsModule } from 'omniboxd/resources/resource-contributors.module';
import { SmsModule } from 'omniboxd/sms/sms.module';
import { ChatHomeOnboardingController } from 'omniboxd/user/chat-home-onboarding.controller';
import { User } from 'omniboxd/user/entities/user.entity';
import { UserBinding } from 'omniboxd/user/entities/user-binding.entity';
import { UserOption } from 'omniboxd/user/entities/user-option.entity';
import { UserController } from 'omniboxd/user/user.controller';
import { UserService } from 'omniboxd/user/user.service';

@Module({
  exports: [UserService],
  providers: [UserService, CacheService],
  controllers: [UserController, ChatHomeOnboardingController],
  imports: [
    TypeOrmModule.forFeature([User, UserOption, UserBinding]),
    MailModule,
    SmsModule,
    CaptchaModule,
    RateLimitModule,
    ResourceContributorsModule,
  ],
})
export class UserModule {}
