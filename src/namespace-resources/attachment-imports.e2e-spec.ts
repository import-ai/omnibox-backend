import { randomUUID } from 'node:crypto';

import { HttpStatus } from '@nestjs/common';
import { ResourcePermission } from 'omniboxd/permissions/resource-permission.enum';
import { ResourceType } from 'omniboxd/resources/entities/resource.entity';
import { TestClient } from 'test/test-client';

interface ImageReceipt {
  import_id: string;
  target_attachment_id: string;
  source_index: number;
}

describe('Pasted document images (e2e)', () => {
  let editor: TestClient;
  let reader: TestClient;
  let team: TestClient;
  let sourceId: string;
  let sourceImage: string;
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  );
  const resources = (owner: TestClient) =>
    '/api/v1/namespaces/' + owner.namespace.id + '/resources';
  const createDoc = async (owner: TestClient, name: string) => {
    const res = await owner
      .post(resources(owner))
      .send({
        resourceType: ResourceType.DOC,
        parentId: owner.namespace.root_resource_id,
        content: 'original',
        name,
      })
      .expect(HttpStatus.CREATED);
    expect(res.body.attachment_imports_enabled).toBe(true);
    return res.body as { id: string; content_hash: string };
  };
  const invite = async (member: TestClient, permission: ResourcePermission) => {
    const route = '/api/v1/namespaces/' + team.namespace.id + '/invitations';
    const invitation = await team
      .post(route)
      .send({ namespaceRole: 'member', rootPermission: permission })
      .expect(HttpStatus.CREATED);
    await member
      .post(route + '/' + invitation.body.id + '/accept')
      .expect(HttpStatus.CREATED);
    await team.delete(route + '/' + invitation.body.id).expect(HttpStatus.OK);
  };
  const request = (operationId: string) => ({
    operation_id: operationId,
    sources: [
      {
        source_namespace_id: editor.namespace.id,
        source_resource_id: sourceId,
        attachment_id: sourceImage,
      },
    ],
  });
  const receipt = async (route: string, op: string) => {
    const result = await editor
      .post(route)
      .send(request(op))
      .expect(HttpStatus.CREATED);
    expect(result.body.items).toHaveLength(1);
    return result.body.items[0] as ImageReceipt;
  };

  beforeAll(async () => {
    editor = await TestClient.create();
    team = new TestClient(editor.app);
    reader = new TestClient(editor.app);
    await team.signUp();
    await reader.signUp();
    await invite(editor, ResourcePermission.CAN_EDIT);
    await invite(reader, ResourcePermission.CAN_VIEW);
    sourceId = (await createDoc(editor, 'Source')).id;
    const upload = await editor
      .post(resources(editor) + '/' + sourceId + '/attachments')
      .attach('file[]', png, 'sample.png')
      .expect(HttpStatus.CREATED);
    sourceImage = upload.body.uploaded[0].link;
  });
  afterAll(async () => {
    await editor?.close();
  });

  it('publishes only after authorized commit, and never grants access to the source', async () => {
    const doc = await createDoc(team, 'Destination');
    const path = resources(team) + '/' + doc.id;
    const prepare = path + '/attachment-imports/prepare';
    const original =
      resources(editor) + '/' + sourceId + '/attachments/' + sourceImage;
    await reader.get(original).expect(HttpStatus.FORBIDDEN);
    await reader
      .post(prepare)
      .send(request(randomUUID()))
      .expect(HttpStatus.FORBIDDEN);
    const op = randomUUID();
    const first = await receipt(prepare, op);
    expect(first.source_index).toBe(0);
    expect(first.target_attachment_id).not.toBe(sourceImage);
    expect((await receipt(prepare, op)).import_id).toBe(first.import_id);
    const image = path + '/attachments/' + first.target_attachment_id;
    await reader.get(image).expect(HttpStatus.NOT_FOUND);
    const payload = {
      content:
        '## Title\n\n![](attachments/' +
        first.target_attachment_id +
        ')\n\n*caption*',
      expected_content_hash: doc.content_hash,
      attachment_import_ids: [first.import_id],
    };
    // Even the destination owner cannot consume another user's import token.
    await team.patch(path).send(payload).expect(HttpStatus.CONFLICT);
    await reader.get(image).expect(HttpStatus.NOT_FOUND);
    await editor.patch(path).send(payload).expect(HttpStatus.OK);
    await editor.patch(path).send(payload).expect(HttpStatus.OK);
    expect((await reader.get(path).expect(HttpStatus.OK)).body.content).toBe(
      payload.content,
    );
    expect((await reader.get(image).expect(HttpStatus.OK)).body).toEqual(png);
    await reader.get(original).expect(HttpStatus.FORBIDDEN);
    await reader
      .get(path + '/attachments/' + sourceImage)
      .expect(HttpStatus.NOT_FOUND);
  });

  it('creates an image-bearing draft once, using the selected folder', async () => {
    const op = randomUUID();
    const root =
      resources(team) + '/' + team.namespace.root_resource_id + '/draft-images';
    const entry = await receipt(root + '/prepare', op);
    const payload = {
      operation_id: op,
      attachment_import_ids: [entry.import_id],
      name: 'Draft',
      content: '![](attachments/' + entry.target_attachment_id + ')',
    };
    const created = await editor
      .post(root + '/create')
      .send(payload)
      .expect(HttpStatus.CREATED);
    const retry = await editor
      .post(root + '/create')
      .send(payload)
      .expect(HttpStatus.CREATED);
    expect(retry.body.id).toEqual(created.body.id);
    const url =
      resources(team) +
      '/' +
      created.body.id +
      '/attachments/' +
      entry.target_attachment_id;
    expect((await reader.get(url).expect(HttpStatus.OK)).body).toEqual(png);
  });

  it('reuses bytes but creates a distinct document relation in the same namespace', async () => {
    const item = await createDoc(editor, 'Other file');
    const path = resources(editor) + '/' + item.id;
    const entry = await receipt(
      path + '/attachment-imports/prepare',
      randomUUID(),
    );
    expect(entry.target_attachment_id).toBe(sourceImage);
    await editor
      .patch(path)
      .send({
        expected_content_hash: item.content_hash,
        attachment_import_ids: [entry.import_id],
        content: '![](attachments/' + sourceImage + ')',
      })
      .expect(HttpStatus.OK);
    expect(
      (
        await editor
          .get(path + '/attachments/' + sourceImage)
          .expect(HttpStatus.OK)
      ).body,
    ).toEqual(png);
  });
});
