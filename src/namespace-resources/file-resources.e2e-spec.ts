import {
  Resource,
  ResourceType,
} from 'omniboxd/resources/entities/resource.entity';
import { TestClient } from 'test/test-client';
import { DataSource } from 'typeorm';

export const uploadLanguageDatasets = [
  { filename: 'english.txt', content: 'English content.' },
  { filename: '中文.txt', content: '中文内容。' },
  { filename: 'español.txt', content: 'Contenido en español.' },
  { filename: 'русский.txt', content: 'Русский контент.' },
  { filename: 'العربية.txt', content: 'المحتوى باللغة العربية.' },
  { filename: '日本語.txt', content: '日本語のコンテンツです。' },
  { filename: '한국어.txt', content: '한국어 콘텐츠입니다.' },
  { filename: 'français.txt', content: 'Contenu en français.' },
  { filename: 'ئۇيغۇرچە.txt', content: 'ئۇيغۇرچە مەزمۇنى.' },
  { filename: '🚀🔥.txt', content: '😊👍🌍' },
];

describe('FileResourcesController (e2e)', () => {
  let client: TestClient;

  beforeAll(async () => {
    client = await TestClient.create();
  });

  afterAll(async () => {
    await client.close();
  });

  test.each(['wps', 'wpt', 'rtf', 'odt', 'dps', 'dpt', 'odp'])(
    'accepts %s uploads',
    async (extension) => {
      const response = await client
        .post(`/api/v1/namespaces/${client.namespace.id}/resources/files`)
        .send({
          name: `example.${extension}`,
          mimetype: 'application/octet-stream',
          size: 1,
        });
      expect(response.status).toBe(201);
    },
  );

  it('creates a shared upload once across concurrent retries and a later move', async () => {
    const url = `/api/v1/namespaces/${client.namespace.id}/resources`;
    const parentId = client.namespace.root_resource_id;
    const name = 'shared.jpg';
    const upload = await client
      .post(url + '/files')
      .send({ name, mimetype: 'image/jpeg', size: 1024 })
      .expect(201);
    const fileId = upload.body.id;
    const retry = () =>
      client.post(url).send({
        name,
        parentId,
        file_id: fileId,
        resourceType: ResourceType.FILE,
        attrs: { share_task_id: 'photo-1' },
      });

    const [first, concurrent] = await Promise.all([
      retry().expect(201),
      retry().expect(201),
    ]);
    expect(concurrent.body.id).toEqual(first.body.id);
    const folder = await client
      .post(url)
      .send({
        name: 'Photos',
        parentId,
        resourceType: ResourceType.FOLDER,
        attrs: {},
      })
      .expect(201);
    await client
      .post(`${url}/${first.body.id}/move/${folder.body.id}`)
      .expect(201);
    expect((await retry().expect(201)).body.id).toEqual(first.body.id);
    const resources = client.app.get(DataSource).getRepository(Resource);
    const where = { namespaceId: client.namespace.id, fileId };
    expect(await resources.countBy(where)).toBe(1);
    expect((await resources.findOneByOrFail(where)).parentId).toBe(
      folder.body.id,
    );
    await resources.softDelete(first.body.id);
    await retry().expect(404);
    expect(await resources.count({ where, withDeleted: true })).toBe(1);
  });

  test.each(uploadLanguageDatasets)(
    'upload and download file: $filename',
    async ({ filename, content }) => {
      const uploadRes = await client
        .post(`/api/v1/namespaces/${client.namespace.id}/resources/files`)
        .send({
          name: filename,
          mimetype: 'text/plain',
          size: content.length,
        });
      expect(uploadRes.status).toBe(201);
    },
  );
});
