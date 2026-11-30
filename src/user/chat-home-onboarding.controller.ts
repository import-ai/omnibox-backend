import { Controller, Get, Header, Query } from '@nestjs/common';
import { UserId } from 'omniboxd/decorators/user-id.decorator';
import { UserService } from 'omniboxd/user/user.service';

@Controller('api/v1/chat')
export class ChatHomeOnboardingController {
  constructor(private readonly users: UserService) {}

  @Get('onboarding-query')
  @Header('Cache-Control', 'private, no-store')
  async getQuery(
    @UserId() userId: string,
    @Query('locale') locale: unknown,
  ): Promise<{ query: string | null }> {
    const isChinese =
      typeof locale === 'string' && /^zh(?:[-_]|$)/i.test(locale);
    const template = (
      isChinese
        ? process.env.OBB_CHAT_HOME_ONBOARDING_TEMPLATE_ZH
        : process.env.OBB_CHAT_HOME_ONBOARDING_TEMPLATE_EN
    )?.trim();
    if (!template) {
      return { query: null };
    }

    const link = process.env.OBB_CHAT_HOME_ONBOARDING_URL?.trim();
    const url = link ? URL.parse(link) : null;
    if (url?.protocol !== 'https:') {
      return { query: null };
    }

    const username = (await this.users.find(userId))?.username?.trim();
    if (!username) {
      return { query: null };
    }

    return {
      query: template.replace(/\{(url|username)\}/g, (_, name: string) =>
        name === 'url' ? url.href : username,
      ),
    };
  }
}
