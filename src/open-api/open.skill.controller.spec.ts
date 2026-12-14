import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';

import { OpenSkillController } from './open.skill.controller';
it('serves setup instructions and revalidates the public skill', async () => {
  const mod = await Test.createTestingModule({
    controllers: [OpenSkillController],
    providers: [ConfigService],
  }).compile();
  const app = mod.createNestApplication();
  await app.init();
  try {
    const client = request(app.getHttpServer());
    const guide = await client.get('/open/api/v1/install.md').expect(200);
    expect(guide.text).toContain('OMNIBOX_OPEN_API_KEY');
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
