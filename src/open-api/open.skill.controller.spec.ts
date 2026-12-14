import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';

import { OpenSkillController } from './open.skill.controller';

describe('OpenSkillController', () => {
  async function createApp(env: Record<string, string> = {}) {
    const mod = await Test.createTestingModule({
      controllers: [OpenSkillController],
      providers: [{ provide: ConfigService, useValue: new ConfigService(env) }],
    }).compile();
    const app = mod.createNestApplication();
    await app.init();
    return app;
  }

  it('renders install.md with configured OBB_BASE_URL and serves SKILL.md with ETag 304', async () => {
    const app = await createApp({
      OBB_BASE_URL: 'https://test.omnibox.pro/',
    });
    try {
      const client = request(app.getHttpServer());
      const guide = await client.get('/open/api/v1/install.md').expect(200);
      expect(guide.text).toContain('OMNIBOX_OPEN_API_KEY');
      expect(guide.text).toContain(
        'https://test.omnibox.pro/api/v1/agent-session/start',
      );
      expect(guide.text).not.toContain('${OBB_BASE_URL}');

      const skill = await client.get('/open/api/v1/SKILL.md').expect(200);
      expect(skill.headers.etag).toBeTruthy();
      await client
        .get('/open/api/v1/SKILL.md')
        .set('If-None-Match', skill.headers.etag)
        .expect(304);
    } finally {
      await app.close();
    }
  });
});
