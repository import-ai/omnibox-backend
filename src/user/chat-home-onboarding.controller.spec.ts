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
      OBB_CHAT_HOME_ONBOARDING_URL: 'https://example.com/article',
      OBB_CHAT_HOME_ONBOARDING_TEMPLATE_ZH: '帮我收藏 {url} {username}。',
      OBB_CHAT_HOME_ONBOARDING_TEMPLATE_EN:
        'Please save {url}; please call me {username}.',
    });
  });

  afterEach(() => jest.restoreAllMocks());

  it('renders the localized text with the current account name and link', async () => {
    await expect(controller.getQuery('viewer', 'zh-CN')).resolves.toEqual({
      query: '帮我收藏 https://example.com/article A {url} $&。',
    });
    expect(find).toHaveBeenCalledWith('viewer');
    process.env.OBB_CHAT_HOME_ONBOARDING_URL = 'https://example.com/updated';
    const { query } = await controller.getQuery('viewer', 'en-US');
    expect(query).toContain('Please save https://example.com/updated');
    expect(query).toContain('please call me A {url} $&');
  });

  it('reads the latest configured template and skips a missing locale', async () => {
    process.env.OBB_CHAT_HOME_ONBOARDING_TEMPLATE_EN =
      'Updated text: {url}, {username}';
    await expect(controller.getQuery('viewer', 'en')).resolves.toEqual({
      query: 'Updated text: https://example.com/article, A {url} $&',
    });
    delete process.env.OBB_CHAT_HOME_ONBOARDING_TEMPLATE_ZH;
    find.mockClear();
    await expect(controller.getQuery('viewer', 'zh-CN')).resolves.toEqual({
      query: null,
    });
    expect(find).not.toHaveBeenCalled();
  });

  it('renders the normalized HTTPS link', async () => {
    process.env.OBB_CHAT_HOME_ONBOARDING_URL = 'https:example.com/a b';
    const { query } = await controller.getQuery('viewer', 'en');
    expect(query).toContain('https://example.com/a%20b');
  });

  it.each(['', 'http://example.com', 'not a URL'])(
    'suppresses the query for an unusable link (%s)',
    async (link) => {
      process.env.OBB_CHAT_HOME_ONBOARDING_URL = link;
      await expect(controller.getQuery('viewer', 'en')).resolves.toEqual({
        query: null,
      });
      expect(find).not.toHaveBeenCalled();
    },
  );
});
