import { createWelcomeContent } from './welcome-content';

describe('createWelcomeContent', () => {
  const production = createWelcomeContent('https://www.omnibox.pro');
  const qrPath = '/docs/static/wechat-group.png';

  it.each(['test', 'test-1', 'pre'])(
    'changes only the QR origin for %s',
    (env) => {
      const origin = `https://${env}.omnibox.pro`;
      const content = createWelcomeContent(` ${origin}/// `);
      expect(content.zh.content).toContain(`<img src="${origin}${qrPath}"`);
      expect(content.zh.content).toBe(
        production.zh.content.replace(
          `https://www.omnibox.pro${qrPath}`,
          `${origin}${qrPath}`,
        ),
      );
      expect(content.en).toEqual(production.en);
    },
  );

  it.each([
    undefined,
    ' ',
    'https://www.omnibox.pro/',
    'https://private.example.org',
    'https://test.omnibox.pro.example.org',
    'invalid',
  ])('uses the public QR image for %p', (baseUrl) => {
    const content = createWelcomeContent(baseUrl);
    expect(content.zh.content).toContain(
      `<img src="https://www.omnibox.pro${qrPath}"`,
    );
    expect(content.zh.content).not.toContain('${OBB_BASE_URL}');
  });
});
