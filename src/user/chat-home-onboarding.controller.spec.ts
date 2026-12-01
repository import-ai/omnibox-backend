import { UserService } from 'omniboxd/user/user.service';

import { ChatHomeOnboardingController } from './chat-home-onboarding.controller';

describe('ChatHomeOnboardingController', () => {
  const find = jest.fn();
  const controller = new ChatHomeOnboardingController({
    find,
  } as unknown as UserService);
  beforeEach(() => {
    find.mockReset().mockResolvedValue({ username: ' A {url} $& ' });
    jest.replaceProperty(process, 'env', {
      ...process.env,
      OBB_CHAT_HOME_ONBOARDING_TEMPLATE_ZH:
        '帮我收藏 https://example.com/article {username}。',
      OBB_CHAT_HOME_ONBOARDING_TEMPLATE_EN:
        'Please save https://example.com/english; please call me {username}.',
    });
  });

  afterEach(() => jest.restoreAllMocks());

  it('renders the localized text with the current account name and link', async () => {
    await expect(controller.getQuery('viewer', 'zh-CN')).resolves.toEqual({
      query: '帮我收藏 https://example.com/article A {url} $&。',
    });
    expect(find).toHaveBeenCalledWith('viewer');
    const { query } = await controller.getQuery('viewer', 'en-US');
    expect(query).toContain('Please save https://example.com/english');
    expect(query).toContain('please call me A {url} $&');
  });

  it('reads the latest configured template and skips a missing locale', async () => {
    process.env.OBB_CHAT_HOME_ONBOARDING_TEMPLATE_EN =
      'Updated text: https://example.com/updated, {username}';
    await expect(controller.getQuery('viewer', 'en')).resolves.toEqual({
      query: 'Updated text: https://example.com/updated, A {url} $&',
    });
    delete process.env.OBB_CHAT_HOME_ONBOARDING_TEMPLATE_ZH;
    find.mockClear();
    await expect(controller.getQuery('viewer', 'zh-CN')).resolves.toEqual({
      query: null,
    });
    expect(find).not.toHaveBeenCalled();
  });
});
