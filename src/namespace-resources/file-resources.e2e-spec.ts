import { randomUUID } from 'node:crypto';

import { BehaviorService } from 'omniboxd/behavior/behavior.service';
import { AppException } from 'omniboxd/common/exceptions/app.exception';
import { File as ResourceFile } from 'omniboxd/files/entities/file.entity';
import { NamespacesQuotaService } from 'omniboxd/namespaces/namespaces-quota.service';
import { ResourcePermission } from 'omniboxd/permissions/resource-permission.enum';
import {
  Resource,
  ResourceType,
} from 'omniboxd/resources/entities/resource.entity';
import {
  StorageType,
  StorageUsage,
} from 'omniboxd/storage-usages/entities/storage-usage.entity';
import { Task } from 'omniboxd/tasks/tasks.entity';
import { WizardTaskService } from 'omniboxd/tasks/wizard-task.service';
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

  describe('upload receipts', () => {
    let url: string;
    let root: string;
    let db: DataSource;

    beforeAll(() => {
      url = `/api/v1/namespaces/${client.namespace.id}/resources`;
      root = client.namespace.root_resource_id;
      db = client.app.get(DataSource);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    async function upload(name: string, owner = client): Promise<string> {
      const result = await owner
        .post(url + '/files')
        .send({ name, mimetype: 'image/jpeg', size: 1024 })
        .expect(201);
      return result.body.id;
    }

    function photo(fileId: string, parentId = root) {
      return {
        name: 'shared.jpg',
        parentId,
        file_id: fileId,
        resourceType: ResourceType.FILE,
        create_once: true,
      };
    }

    async function uploadUsage() {
      const row = await db.manager.findOneBy(StorageUsage, {
        namespaceId: client.namespace.id,
        userId: client.user.id,
        storageType: StorageType.UPLOAD,
      });
      return Number(row?.amount ?? 0);
    }

    it('charges and queues once even after a move, parent removal and quota exhaustion', async () => {
      const fileId = await upload('shared.jpg');
      const receipt = `${url}/files/${fileId}/receipt`;
      const folder = await client
        .post(url)
        .send({
          name: 'Original',
          parentId: root,
          resourceType: ResourceType.FOLDER,
        })
        .expect(201);
      const retry = () => client.post(url).send(photo(fileId, folder.body.id));
      await client
        .get(receipt)
        .expect('Cache-Control', 'no-store')
        .expect(200, { resource_id: null });
      const before = await uploadUsage();
      const [first, concurrent] = await Promise.all([
        retry().expect(201),
        retry().expect(201),
      ]);
      const id = first.body.id;
      expect(concurrent.body.id).toEqual(id);
      await client.post(`${url}/${id}/move/${root}`).expect(201);
      await db.manager.softDelete(Resource, folder.body.id);
      const otherFile = await upload('new.jpg');
      const readonly = jest
        .spyOn(client.app.get(NamespacesQuotaService), 'isNamespaceReadonly')
        .mockResolvedValue(true);
      await client.get(receipt).expect(200, { resource_id: id });
      expect((await retry().expect(201)).body.id).toEqual(id);
      expect(readonly).not.toHaveBeenCalled();
      await client.post(url).send(photo(otherFile)).expect(403);
      await client
        .post(url)
        .send({
          name: 'blocked',
          parentId: root,
          resourceType: ResourceType.DOC,
        })
        .expect(403);
      await client
        .get(`${url}/files/${otherFile}/receipt`)
        .expect(200, { resource_id: null });
      expect(await uploadUsage()).toBe(before + 1024);
      expect(
        await db.manager.countBy(Task, {
          resourceId: id,
          function: 'file_reader_image',
        }),
      ).toBe(1);
      const where = { namespaceId: client.namespace.id, fileId };
      expect((await db.manager.findOneByOrFail(Resource, where)).parentId).toBe(
        root,
      );
      await db.manager.softDelete(Resource, id);
      await client.get(receipt).expect(404);
      await retry().expect(404);
      expect(
        await db.manager.count(Resource, { where, withDeleted: true }),
      ).toBe(1);
    });

    it('does not block on or expose an uncommitted receipt', async () => {
      const fileId = await upload('inflight.jpg');
      const receipt = `${url}/files/${fileId}/receipt`;
      const writer = db.createQueryRunner();
      await writer.startTransaction();
      try {
        await writer.manager.update(ResourceFile, fileId, {
          shareResourceId: root,
        });
        await client
          .get(receipt)
          .timeout(3000)
          .expect(200, { resource_id: null });
      } finally {
        await writer.rollbackTransaction();
        await writer.release();
      }
      expect(await db.manager.countBy(Resource, { fileId })).toBe(0);
      const saved = await client.post(url).send(photo(fileId)).expect(201);
      await client.get(receipt).expect(200, { resource_id: saved.body.id });
    });

    it('rolls back the task, usage and receipt together on failure', async () => {
      const fileId = await upload('interrupted.jpg');
      const tasks = client.app.get(WizardTaskService);
      const emit = tasks.emitFileReaderTask.bind(tasks);
      const before = await uploadUsage();
      let rolledBackId: string | undefined;
      jest
        .spyOn(tasks, 'emitFileReaderTask')
        .mockImplementationOnce(async (...args) => {
          rolledBackId = args[1].id;
          await emit(...args);
          throw new AppException('interrupted', 'INTERRUPTED');
        });
      await client.post(url).send(photo(fileId)).expect(400);
      expect(rolledBackId).toBeDefined();
      expect(await db.manager.countBy(Task, { resourceId: rolledBackId })).toBe(
        0,
      );
      expect(await db.manager.countBy(Resource, { fileId })).toBe(0);
      expect(await uploadUsage()).toBe(before);
      await client
        .get(`${url}/files/${fileId}/receipt`)
        .expect(200, { resource_id: null });
      await client.post(url).send(photo(fileId)).expect(201);
      expect(await uploadUsage()).toBe(before + 1024);
    });

    it('keeps normal creates, independent uploads and explicit copies separate', async () => {
      const fileId = await upload('shared.jpg');
      const request = photo(fileId);
      const first = await client.post(url).send(request).expect(201);
      const another = await client
        .post(url)
        .send(photo(await upload('shared.jpg')))
        .expect(201);
      expect(another.body.id).not.toBe(first.body.id);
      const ordinary = await client
        .post(url)
        .send({
          name: 'copy.jpg',
          file_id: fileId,
          resourceType: ResourceType.FILE,
          parentId: root,
          attrs: { share_task_id: 'copied' },
        })
        .expect(201);
      expect(ordinary.body.id).not.toBe(first.body.id);
      const duplicate = await client
        .post(`${url}/${first.body.id}/duplicate`)
        .expect(201);
      expect(duplicate.body.id).not.toBe(first.body.id);
      await client
        .get(`${url}/files/${fileId}/receipt`)
        .expect(200, { resource_id: first.body.id });
    });

    it('requires a boolean opt-in on file requests with a file ID', async () => {
      await client
        .post(url)
        .send({ ...photo('file'), create_once: 'true' })
        .expect(400);
      await client
        .post(url)
        .send({ ...photo('file'), file_id: undefined })
        .expect(400);
      await client
        .post(url)
        .send({
          parentId: root,
          resourceType: ResourceType.FOLDER,
          create_once: true,
          name: 'folder',
        })
        .expect(422);
    });

    it('checks membership, ownership and current visibility without requiring edit access on replay', async () => {
      const member = new TestClient(client.app);
      await member.signUp();
      const foreign = await upload('other.jpg');
      await member.get(`${url}/files/${foreign}/receipt`).expect(403);
      const invite = await client
        .post(`/api/v1/namespaces/${client.namespace.id}/invitations`)
        .send({
          namespaceRole: 'member',
          rootPermission: ResourcePermission.CAN_EDIT,
        })
        .expect(201);
      await member
        .post(
          `/api/v1/namespaces/${client.namespace.id}/invitations/${invite.body.id}/accept`,
        )
        .expect(201);
      await member.get(`${url}/files/${foreign}/receipt`).expect(404);
      await member.post(url).send(photo(foreign)).expect(404);
      const parent = await client
        .post(url)
        .send({
          name: 'Member uploads',
          parentId: root,
          resourceType: ResourceType.FOLDER,
        })
        .expect(201);
      const fileId = await upload('member.jpg', member);
      const receipt = `${url}/files/${fileId}/receipt`;
      const retry = () => member.post(url).send(photo(fileId, parent.body.id));
      const first = await retry().expect(201);
      const permissions = (id: string, permission: ResourcePermission) =>
        client
          .patch(`${url}/${id}/permissions/users/${member.user.id}`)
          .send({ permission })
          .expect(200);
      await permissions(parent.body.id, ResourcePermission.CAN_VIEW);
      expect((await retry().expect(201)).body.id).toEqual(first.body.id);
      await member.get(receipt).expect(200, { resource_id: first.body.id });
      await member
        .post(url)
        .send(photo(await upload('blocked.jpg', member), parent.body.id))
        .expect(403);
      await permissions(first.body.id, ResourcePermission.NO_ACCESS);
      await member.get(receipt).expect(404);
      await retry().expect(404);
      expect(await db.manager.countBy(Resource, { fileId })).toBe(1);
    });

    it('does not turn receipt replays into parse results', async () => {
      const behavior = client.app.get(BehaviorService);
      jest.spyOn(behavior, 'enabled').mockReturnValue(true);
      const begin = jest.spyOn(behavior, 'begin').mockResolvedValue(true);
      jest.spyOn(behavior, 'bind').mockResolvedValue(undefined);
      const result = jest
        .spyOn(behavior, 'result')
        .mockResolvedValue(undefined);
      const fileId = await upload('tracked.jpg');
      const headers = {
        'x-omnibox-action-id': randomUUID(),
        'x-omnibox-action-started-at': new Date().toISOString(),
        'x-client-platform': 'ios',
      };
      const retry = () => client.post(url).set(headers).send(photo(fileId));
      const first = await retry().expect(201);
      await retry().expect(201);
      await db.manager.softDelete(Resource, first.body.id);
      await retry().expect(404);
      expect(begin).toHaveBeenCalledTimes(3);
      expect(result).not.toHaveBeenCalled();
    });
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
