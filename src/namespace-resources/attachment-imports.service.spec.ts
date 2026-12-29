import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ResourceAttachment } from 'omniboxd/attachments/entities/resource-attachment.entity';
import { ResourcePermission } from 'omniboxd/permissions/resource-permission.enum';
import { Resource } from 'omniboxd/resources/entities/resource.entity';

import { AttachmentImportsService } from './attachment-imports.service';
import {
  CreateWithImagesRequestDto,
  PrepareAttachmentImportsRequestDto,
} from './dto/prepare-attachment-imports.dto';
import { ResourceDto, SpaceType } from './dto/resource.dto';
import { UpdateResourceDto } from './dto/update-resource.dto';
import { AttachmentImport } from './entities/attachment-import.entity';
import { importedImages } from './imported-images';

const target = { namespaceId: 'team', resourceId: 'dest', userId: 'editor' };
const operationId = '0b9a0df8-fa7f-4fda-a65f-545e3b1b6512';
const source = {
  sourceNamespaceId: 'personal',
  sourceResourceId: 'original',
  attachmentId: 'picture.png',
};

function fixture() {
  const relation = { existsBy: jest.fn().mockResolvedValue(false) };
  const row = {
    ...target,
    id: operationId,
    operationId,
    sourceNamespaceId: 'personal',
    sourceResourceId: 'original',
    sourceAttachmentId: 'picture.png',
    targetAttachmentId: 'copy.png',
    expiresAt: new Date(Date.now() + 60000),
    savedDigest: null as string | null,
  };
  const tickets = {
    findOne: jest.fn(),
    findOneBy: jest.fn(),
    findBy: jest.fn().mockResolvedValue([row]),
    create: jest.fn((data) => data),
    save: jest.fn((data) => ({ ...data, id: operationId })),
    update: jest.fn(),
    find: jest.fn().mockResolvedValue([row]),
    delete: jest.fn().mockResolvedValue({ affected: 1 }),
    existsBy: jest.fn().mockResolvedValue(false),
  };
  const resources = {
    existsBy: jest.fn().mockResolvedValue(true),
    findOneBy: jest
      .fn()
      .mockResolvedValue({ parentId: 'root', resourceType: 'doc' }),
  };
  const manager = {
    query: jest.fn().mockResolvedValue([{ bytes: '0' }]),
    getRepository: jest.fn((type: unknown) =>
      type === ResourceAttachment
        ? relation
        : type === AttachmentImport
          ? tickets
          : type === Resource
            ? resources
            : null,
    ),
    transaction: jest.fn(),
  };
  manager.transaction.mockImplementation((fn: (m: unknown) => unknown) =>
    fn(manager),
  );
  const db = { ...manager, manager };
  const permissions = { userHasPermissionOrFail: jest.fn() };
  const attachments = {
    getResourceAttachmentOrFail: jest
      .fn()
      .mockResolvedValue({ attachmentId: source.attachmentId }),
    addAttachmentToResource: jest.fn(),
  };
  const s3 = {
    headObject: jest
      .fn()
      .mockResolvedValue({ contentLength: 100, contentType: 'image/png' }),
    generateObjectKey: jest.fn().mockResolvedValue({ objectName: 'copy.png' }),
    copyObject: jest.fn(),
    deleteObject: jest.fn(),
  };
  const quota = {
    getNamespaceUsage: jest.fn().mockResolvedValue({
      readonly: false,
      storageQuota: 1000,
      storageUsage: 0,
      fileUploadSizeLimit: 500,
    }),
  };
  const service = new AttachmentImportsService(
    db as never,
    permissions as never,
    attachments as never,
    s3 as never,
    quota as never,
    { t: (k: string) => k } as never,
  );
  const update = jest.fn().mockResolvedValue(target.resourceId);
  const data = {
    attachmentImportIds: [operationId],
    content: '![](attachments/copy.png)',
    expectedContentHash: 'f'.repeat(64),
  };
  return {
    service,
    row,
    relation,
    tickets,
    resources,
    manager,
    permissions,
    attachments,
    s3,
    quota,
    update,
    data,
  };
}
describe('image import', () => {
  it('advertises and enforces the same rollout switch before reading any objects', async () => {
    const { service, s3, data, update } = fixture();
    const original = process.env.OBB_ATTACHMENT_IMPORTS_ENABLED;
    const resource = () =>
      ResourceDto.fromEntity(
        {
          id: 'doc',
          resourceType: 'doc',
          createdAt: new Date(),
          updatedAt: new Date(),
        } as Resource,
        ResourcePermission.CAN_EDIT,
        [],
        SpaceType.PRIVATE,
      );
    try {
      process.env.OBB_ATTACHMENT_IMPORTS_ENABLED = 'false';
      expect(resource().attachmentImportsEnabled).toBe(false);
      await expect(
        service.prepare(target, { operationId, sources: [source] }),
      ).rejects.toMatchObject({ code: 'ATTACHMENT_IMPORT_UNAVAILABLE' });
      await expect(service.save(target, data, update)).rejects.toMatchObject({
        code: 'ATTACHMENT_IMPORT_UNAVAILABLE',
      });
      expect(s3.headObject).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
      process.env.OBB_ATTACHMENT_IMPORTS_ENABLED = 'true';
      expect(resource().attachmentImportsEnabled).toBe(true);
    } finally {
      if (original === undefined)
        delete process.env.OBB_ATTACHMENT_IMPORTS_ENABLED;
      else process.env.OBB_ATTACHMENT_IMPORTS_ENABLED = original;
    }
  });
  it('validates wire keys and rejects path-like IDs', async () => {
    const dto = plainToInstance(PrepareAttachmentImportsRequestDto, {
      operation_id: operationId,
      sources: [
        {
          source_namespace_id: 'personal',
          source_resource_id: 'original',
          attachment_id: 'picture.png',
        },
      ],
    });
    expect(await validate(dto)).toEqual([]);
    expect(dto.sources[0]).toMatchObject(source);
    dto.sources[0].attachmentId = '../other/path';
    expect(await validate(dto)).not.toHaveLength(0);
    const patch = plainToInstance(UpdateResourceDto, {
      attachment_import_ids: [operationId],
    });
    expect(patch.attachmentImportIds).toEqual([operationId]);
  });
  it('does not bind images mentioned only in text, code, other documents or links', () => {
    expect([
      ...importedImages(
        '![](attachments/x.png) [link](attachments/y.png) ' +
          String.fromCharCode(96) +
          '![](attachments/z.png)' +
          String.fromCharCode(96) +
          '\n![](/other/doc/attachments/foo.png)',
      ),
    ]).toEqual(['x.png']);
    expect([
      ...importedImages(
        JSON.stringify({
          type: 'doc',
          content: [{ type: 'image', attrs: { src: 'attachments/x.png' } }],
        }),
      ),
    ]).toEqual(['x.png']);
  });
  it('reuses an object in the same namespace without exposing it before save', async () => {
    const { service, s3, attachments } = fixture();
    const result = await service.prepare(target, {
      operationId,
      sources: [{ ...source, sourceNamespaceId: target.namespaceId }],
    });
    expect(result.items[0].targetAttachmentId).toBe('picture.png');
    expect(s3.copyObject).not.toHaveBeenCalled();
    expect(attachments.addAttachmentToResource).not.toHaveBeenCalled();
  });
  it('checks the exact source, stages a separate object and binds only at save', async () => {
    const { service, permissions, attachments, s3, update, data, manager } =
      fixture();
    s3.headObject
      .mockResolvedValueOnce({ contentType: 'image/png', contentLength: 100 })
      .mockResolvedValueOnce(null);
    await service.prepare(target, { operationId, sources: [source] });
    expect(permissions.userHasPermissionOrFail).toHaveBeenCalledWith(
      'personal',
      'original',
      'editor',
      ResourcePermission.CAN_VIEW,
      manager,
    );
    expect(permissions.userHasPermissionOrFail).toHaveBeenCalledWith(
      'team',
      'dest',
      'editor',
      ResourcePermission.CAN_EDIT,
      manager,
    );
    expect(attachments.getResourceAttachmentOrFail).toHaveBeenCalledWith(
      'personal',
      'original',
      'picture.png',
      manager,
    );
    expect(s3.copyObject).toHaveBeenCalledWith(
      'attachments/picture.png',
      'attachments/copy.png',
    );
    expect(attachments.addAttachmentToResource).not.toHaveBeenCalled();
    await service.save(target, data, update);
    expect(attachments.addAttachmentToResource).toHaveBeenCalledWith(
      'team',
      'dest',
      'copy.png',
      'editor',
      100,
      expect.objectContaining({ entityManager: manager }),
    );
    expect(update.mock.calls[0][0]).toBe(
      attachments.addAttachmentToResource.mock.calls[0][5],
    );
  });
  it('keeps drafts scoped to their folder and creates exactly one resource on retry', async () => {
    const { service, resources, update, tickets, attachments, row } = fixture();
    resources.findOneBy.mockResolvedValue({ resourceType: 'folder' });
    const data = plainToInstance(CreateWithImagesRequestDto, {
      operation_id: operationId,
      attachment_import_ids: [operationId],
      content: '![](attachments/copy.png)',
      name: 'draft',
    });
    expect(await validate(data)).toHaveLength(0);
    await service.prepare(target, { operationId, sources: [source] }, true);
    const draftScope = 'draft:editor:dest:' + operationId;
    expect(tickets.create).toHaveBeenCalledWith(
      expect.objectContaining({ resourceId: draftScope }),
    );
    update.mockResolvedValue('new-document');
    expect(await service.save(target, data, update)).toBe('new-document');
    expect(tickets.findBy).toHaveBeenCalledWith(
      expect.objectContaining({ resourceId: draftScope }),
    );
    expect(attachments.addAttachmentToResource).toHaveBeenCalledWith(
      'team',
      'new-document',
      'copy.png',
      'editor',
      100,
      expect.anything(),
    );
    Object.assign(row, tickets.update.mock.calls[0][1]);
    expect(await service.save(target, data, update)).toBe('new-document');
    expect(update).toHaveBeenCalledTimes(1);
    expect(attachments.addAttachmentToResource).toHaveBeenCalledTimes(1);
  });
  it('does not reserve storage again when a completed draft is retried at quota', async () => {
    const { service, tickets, resources, row, s3, quota, permissions } =
      fixture();
    resources.findOneBy.mockResolvedValue({ resourceType: 'folder' });
    tickets.findOneBy.mockResolvedValue({
      ...row,
      createdResourceId: 'saved',
      savedDigest: 'completed',
    });
    quota.getNamespaceUsage.mockResolvedValue({
      storageQuota: 100,
      storageUsage: 100,
      readonly: false,
      fileUploadSizeLimit: 500,
    });
    const retry = await service.prepare(
      target,
      { operationId, sources: [source] },
      true,
    );
    expect(retry.items[0].importId).toBe(row.id);
    expect(permissions.userHasPermissionOrFail).toHaveBeenCalledTimes(2);
    expect(s3.headObject).toHaveBeenCalledTimes(1);
    expect(s3.copyObject).not.toHaveBeenCalled();
    expect(tickets.save).not.toHaveBeenCalled();
  });
  it('does not accept additional images for a draft that already created a document', async () => {
    const { service, tickets, resources, s3 } = fixture();
    resources.findOneBy.mockResolvedValue({ resourceType: 'folder' });
    tickets.existsBy.mockResolvedValue(true);
    await expect(
      service.prepare(target, { operationId, sources: [source] }, true),
    ).rejects.toMatchObject({ code: 'ATTACHMENT_IMPORT_UNAVAILABLE' });
    expect(s3.copyObject).not.toHaveBeenCalled();
  });
  it('rejects nested source arrays and an invalid draft destination', async () => {
    const dto = plainToInstance(PrepareAttachmentImportsRequestDto, {
      operation_id: operationId,
      sources: [[]],
    });
    expect(await validate(dto)).not.toHaveLength(0);
    const { service, s3 } = fixture();
    await expect(
      service.prepare(target, { operationId, sources: [source] }, true),
    ).rejects.toThrow();
    expect(s3.copyObject).not.toHaveBeenCalled();
  });
  it('includes other outstanding reservations in capacity before copying any bytes', async () => {
    const { service, manager, s3 } = fixture();
    manager.query
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ bytes: '1010' }]);
    await expect(
      service.prepare(target, { operationId, sources: [source] }),
    ).rejects.toMatchObject({ code: 'STORAGE_QUOTA_EXCEEDED' });
    expect(s3.copyObject).not.toHaveBeenCalled();
  });
  it('rejects invalid content types, null ticket lists and stale metadata', async () => {
    const { service, s3, data, update } = fixture();
    const payload = plainToInstance(UpdateResourceDto, {
      attachment_import_ids: null,
    });
    expect(await validate(payload)).not.toHaveLength(0);
    s3.headObject.mockResolvedValueOnce({
      contentLength: 1,
      contentType: 'text/plain',
    });
    await expect(
      service.prepare(target, { operationId, sources: [source] }),
    ).rejects.toThrow();
    s3.headObject
      .mockResolvedValueOnce({ contentLength: 100, contentType: 'image/png' })
      .mockResolvedValueOnce({ contentLength: 19, contentType: 'image/png' });
    await expect(service.save(target, data, update)).rejects.toThrow();
    expect(update).not.toHaveBeenCalled();
  });
  it('never copies without source access', async () => {
    const { service, permissions, s3 } = fixture();
    permissions.userHasPermissionOrFail
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('forbidden'));
    await expect(
      service.prepare(target, { operationId, sources: [source] }),
    ).rejects.toThrow('forbidden');
    expect(s3.headObject).not.toHaveBeenCalled();
  });
  it('does not charge or bind twice on replay', async () => {
    const { service, row, update, attachments, data, tickets } = fixture();
    await service.save(target, data, update);
    row.savedDigest = tickets.update.mock.calls[0][1].savedDigest;
    await service.save(target, data, update);
    expect(update).toHaveBeenCalledTimes(1);
    expect(attachments.addAttachmentToResource).toHaveBeenCalledTimes(1);
    await expect(
      service.save(target, { ...data, name: 'other' }, update),
    ).rejects.toThrow();
  });
  it('does not bind on conflict, foreign ticket, expired ticket, removed image or insufficient space', async () => {
    const { service, row, tickets, update, data, quota, attachments } =
      fixture();
    update.mockRejectedValueOnce(new Error('conflict'));
    await expect(service.save(target, data, update)).rejects.toThrow(
      'conflict',
    );
    tickets.findBy.mockResolvedValueOnce([]);
    await expect(service.save(target, data, update)).rejects.toThrow();
    expect(tickets.findBy).toHaveBeenCalledWith(
      expect.objectContaining(target),
    );
    await expect(
      service.save(target, { ...data, content: 'no image' }, update),
    ).rejects.toThrow();
    quota.getNamespaceUsage.mockResolvedValueOnce({
      storageUsage: 990,
      storageQuota: 1000,
    });
    await expect(service.save(target, data, update)).rejects.toMatchObject({
      code: 'STORAGE_QUOTA_EXCEEDED',
    });
    row.expiresAt = new Date(0);
    await expect(service.save(target, data, update)).rejects.toThrow();
    expect(update).toHaveBeenCalledTimes(1);
    expect(attachments.addAttachmentToResource).not.toHaveBeenCalled();
  });
  it('counts only the net UTF-8 body increase alongside new attachments at the quota limit', async () => {
    const { service, resources, data, quota, update, attachments } = fixture();
    const content = '正文：' + data.content;
    const size = Buffer.byteLength(content, 'utf8');
    const destination = {
      parentId: 'root',
      resourceType: 'doc',
      userId: target.userId,
    };
    quota.getNamespaceUsage.mockResolvedValue({
      storageUsage: 900,
      storageQuota: 1000,
      fileUploadSizeLimit: 100,
    });
    resources.findOneBy.mockResolvedValueOnce({
      ...destination,
      contentSize: String(size - 1),
    });
    await expect(
      service.save(target, { ...data, content }, update),
    ).rejects.toMatchObject({ code: 'STORAGE_QUOTA_EXCEEDED' });
    expect(update).not.toHaveBeenCalled();
    expect(attachments.addAttachmentToResource).not.toHaveBeenCalled();
    resources.findOneBy.mockResolvedValueOnce({
      ...destination,
      contentSize: String(size),
    });
    await service.save(target, { ...data, content }, update);
    expect(update).toHaveBeenCalledTimes(1);
    expect(attachments.addAttachmentToResource).toHaveBeenCalledTimes(1);
  });
  it('keeps linked objects and only removes the last unbound cross-namespace copy', async () => {
    const { service, s3, tickets, relation } = fixture();
    tickets.existsBy.mockResolvedValueOnce(true);
    await service.cleanup();
    relation.existsBy.mockResolvedValueOnce(true);
    await service.cleanup();
    expect(s3.deleteObject).not.toHaveBeenCalled();
    await service.cleanup();
    expect(s3.deleteObject).toHaveBeenCalledWith('attachments/copy.png');
  });
});
