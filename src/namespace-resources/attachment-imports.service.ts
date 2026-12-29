import { createHash } from 'node:crypto';

import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { I18nService } from 'nestjs-i18n';
import { ResourceAttachment } from 'omniboxd/attachments/entities/resource-attachment.entity';
import { AppException } from 'omniboxd/common/exceptions/app.exception';
import { NamespacesQuotaService } from 'omniboxd/namespaces/namespaces-quota.service';
import { PermissionsService } from 'omniboxd/permissions/permissions.service';
import { ResourcePermission } from 'omniboxd/permissions/resource-permission.enum';
import { ResourceAttachmentsService } from 'omniboxd/resource-attachments/resource-attachments.service';
import {
  isContentResourceType,
  Resource,
  ResourceType,
} from 'omniboxd/resources/entities/resource.entity';
import { S3Service } from 'omniboxd/s3/s3.service';
import { Transaction, transaction } from 'omniboxd/utils/transaction-utils';
import {
  DataSource,
  EntityManager,
  In,
  IsNull,
  LessThan,
  MoreThan,
  Not,
} from 'typeorm';

import { attachmentImportsEnabled } from './attachment-imports.config';
import {
  CreateWithImagesRequestDto,
  ImageSourceDto,
  PrepareAttachmentImportsRequestDto,
} from './dto/prepare-attachment-imports.dto';
import { UpdateResourceDto } from './dto/update-resource.dto';
import { AttachmentImport } from './entities/attachment-import.entity';
import { importedImages } from './imported-images';

interface Target {
  namespaceId: string;
  resourceId: string;
  userId: string;
}
const ttl = 24 * 60 * 60 * 1000;
const pathFor = (id: string) => 'attachments/' + id;

@Injectable()
export class AttachmentImportsService {
  private readonly logger = new Logger(AttachmentImportsService.name);

  constructor(
    private readonly db: DataSource,
    private readonly permissions: PermissionsService,
    private readonly attachments: ResourceAttachmentsService,
    private readonly s3: S3Service,
    private readonly quota: NamespacesQuotaService,
    private readonly i18n: I18nService,
  ) {}

  private invalid(): never {
    throw new AppException(
      this.i18n.t('attachment.errors.importUnavailable'),
      'ATTACHMENT_IMPORT_UNAVAILABLE',
      HttpStatus.CONFLICT,
    );
  }

  private async target(manager: EntityManager, target: Target, create = false) {
    const { namespaceId, resourceId, userId } = target;
    await this.permissions.userHasPermissionOrFail(
      namespaceId,
      resourceId,
      userId,
      ResourcePermission.CAN_EDIT,
      manager,
    );
    const resource = await manager
      .getRepository(Resource)
      .findOneBy({ namespaceId, id: resourceId });
    if (
      !resource ||
      (create
        ? resource.resourceType !== ResourceType.FOLDER
        : !resource.parentId || !isContentResourceType(resource.resourceType))
    )
      this.invalid();
    return resource;
  }

  private async source(
    manager: EntityManager,
    target: Target,
    source: ImageSourceDto,
  ) {
    const {
      sourceNamespaceId: namespaceId,
      sourceResourceId: resourceId,
      attachmentId,
    } = source;
    await this.permissions.userHasPermissionOrFail(
      namespaceId,
      resourceId,
      target.userId,
      ResourcePermission.CAN_VIEW,
      manager,
    );
    const resource = await manager
      .getRepository(Resource)
      .existsBy({ namespaceId, id: resourceId });
    if (!resource) this.invalid();
    const relation = await this.attachments.getResourceAttachmentOrFail(
      namespaceId,
      resourceId,
      attachmentId,
      manager,
    );
    const meta = await this.s3.headObject(pathFor(relation.attachmentId));
    if (
      !meta?.contentLength ||
      !Number.isSafeInteger(meta.contentLength) ||
      meta.contentLength < 0 ||
      !meta.contentType?.toLowerCase().startsWith('image/')
    )
      this.invalid();
    return {
      sourceNamespaceId: namespaceId,
      sourceResourceId: resourceId,
      sourceAttachmentId: relation.attachmentId,
      size: meta.contentLength,
    };
  }

  private async checkQuota(
    namespaceId: string,
    sizes: number[],
    reservations?: EntityManager,
    contentDelta = 0,
  ) {
    const usage = await this.quota.getNamespaceUsage(namespaceId, true);
    let bytes = sizes.reduce((sum, size) => sum + size, 0);
    // Count distinct pending copies when reserving, without billing them or
    // reserving the same key more than once. A commit checks actual usage.
    if (reservations && usage.storageQuota > 0 && sizes.length) {
      const [row]: { bytes: string }[] = await reservations.query(
        `SELECT COALESCE(SUM(size),0)::text AS bytes FROM (
          SELECT i.target_attachment_id, MAX(i.byte_size) AS size
          FROM attachment_imports i
          WHERE i.namespace_id = $1 AND i.saved_digest IS NULL
            AND i.expires_at > NOW() AND i.deleted_at IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM resource_attachments a
              WHERE a.namespace_id = i.namespace_id AND a.resource_id = i.resource_id
              AND a.attachment_id = i.target_attachment_id AND a.deleted_at IS NULL
            )
          GROUP BY i.resource_id, i.target_attachment_id
        ) pending`,
        [namespaceId],
      );
      bytes = Math.max(bytes, Number(row.bytes));
    }
    if (
      usage.readonly ||
      (usage.storageQuota > 0 &&
        usage.storageUsage + bytes + contentDelta > usage.storageQuota) ||
      (usage.fileUploadSizeLimit > 0 &&
        sizes.some((size) => size > usage.fileUploadSizeLimit))
    ) {
      throw new AppException(
        this.i18n.t('namespace.errors.storageQuotaExceeded'),
        'STORAGE_QUOTA_EXCEEDED',
        HttpStatus.FORBIDDEN,
      );
    }
  }

  // All reservations, commits and cleanup for a destination use the same lock.
  private async lock(manager: EntityManager, namespaceId: string) {
    await manager.query(
      'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
      ['image-import:' + namespaceId],
    );
  }

  async prepare(
    target: Target,
    request: PrepareAttachmentImportsRequestDto,
    create = false,
  ) {
    if (!attachmentImportsEnabled()) this.invalid();
    const { userId, namespaceId } = target;
    await this.target(this.db.manager, target, create);
    const resourceId = create
      ? this.draftKey(target, request.operationId)
      : target.resourceId;
    const images: Awaited<ReturnType<AttachmentImportsService['source']>>[] =
      [];
    for (const source of request.sources) {
      images.push(await this.source(this.db.manager, target, source));
    }
    const rows = await this.db.transaction(async (manager) => {
      await this.lock(manager, namespaceId);
      const repo = manager.getRepository(AttachmentImport);
      const attachments = manager.getRepository(ResourceAttachment);
      const result: AttachmentImport[] = [];
      const sizes = new Map<string, number>();
      for (const image of images) {
        const { size, ...source } = image;
        const scope = { namespaceId, resourceId, ...source };
        const key = { ...scope, userId, operationId: request.operationId };
        const current = await repo.findOneBy(key);
        // A lost create response can cause the client to prepare the same
        // draft again. Its attachments already belong to the created resource,
        // not the synthetic reservation key. Never re-stage or re-charge them.
        if (current?.savedDigest) {
          result.push(current);
          continue;
        }
        if (current && current.expiresAt <= new Date()) {
          // A user-confirmed retry can renew a local draft after all source
          // checks above. A stale PATCH by itself can never extend a ticket.
          current.expiresAt = new Date(Date.now() + ttl);
          current.byteSize = String(size);
          await repo.save(current);
        }
        let row = current;
        if (!row) {
          const committed = await repo.findOne({
            where: { ...scope, savedDigest: Not(IsNull()) },
            order: { createdAt: 'DESC' },
          });
          const existing =
            committed &&
            (await attachments.existsBy({
              namespaceId,
              resourceId,
              attachmentId: committed.targetAttachmentId,
            }));
          const pending = await repo.findOneBy({
            ...scope,
            savedDigest: IsNull(),
            expiresAt: MoreThan(new Date()),
          });
          const targetAttachmentId =
            source.sourceNamespaceId === namespaceId
              ? source.sourceAttachmentId
              : existing
                ? committed.targetAttachmentId
                : (pending?.targetAttachmentId ??
                  (
                    await this.s3.generateObjectKey(
                      'attachments',
                      source.sourceAttachmentId,
                    )
                  ).objectName);
          row = await repo.save(
            repo.create({
              ...key,
              byteSize: String(size),
              targetAttachmentId,
              expiresAt: new Date(Date.now() + ttl),
            }),
          );
        }
        if (
          !(await attachments.existsBy({
            namespaceId,
            resourceId,
            attachmentId: row.targetAttachmentId,
          }))
        ) {
          sizes.set(row.targetAttachmentId, size);
        }
        result.push(row);
      }
      if (result.some((row) => !row.savedDigest)) {
        if (
          create &&
          (await repo.existsBy({
            namespaceId,
            resourceId,
            userId,
            savedDigest: Not(IsNull()),
          }))
        )
          this.invalid();
        await this.checkQuota(namespaceId, [...sizes.values()], manager);
      }
      return result;
    });
    // Reserve the object key durably before writing bytes. A crash or a client
    // cancellation can then leave at most an expiring, unbound reservation.
    const staged = new Set<string>();
    for (const row of rows) {
      if (
        row.savedDigest ||
        namespaceId === row.sourceNamespaceId ||
        staged.has(row.targetAttachmentId)
      )
        continue;
      const dest = pathFor(row.targetAttachmentId);
      if (!(await this.s3.headObject(dest))) {
        await this.s3.copyObject(pathFor(row.sourceAttachmentId), dest);
      }
      staged.add(row.targetAttachmentId);
    }
    return {
      items: rows.map((row, sourceIndex) => ({
        sourceIndex,
        importId: row.id,
        targetAttachmentId: row.targetAttachmentId,
        expiresAt: row.expiresAt,
      })),
    };
  }

  // New drafts have no resource ID yet. Reserve against a non-resource key
  // scoped to the actor, destination folder and stable draft ID.
  private draftKey(target: Target, operationId: string) {
    return ['draft', target.userId, target.resourceId, operationId].join(':');
  }

  async save(
    target: Target,
    data: UpdateResourceDto | CreateWithImagesRequestDto,
    update: (tx: Transaction) => Promise<string>,
  ) {
    if (!attachmentImportsEnabled()) this.invalid();
    const create = data instanceof CreateWithImagesRequestDto;
    const ids = data.attachmentImportIds;
    if (
      !ids?.length ||
      (!create && !data.expectedContentHash) ||
      typeof data.content !== 'string'
    )
      this.invalid();
    const { namespaceId } = target;
    const reservation = create
      ? this.draftKey(target, data.operationId)
      : target.resourceId;
    const content = data.content;
    const references = importedImages(content);
    const digest = createHash('sha256')
      .update(JSON.stringify(data))
      .digest('hex');
    return transaction(this.db.manager, async (tx) => {
      const manager = tx.entityManager;
      await this.lock(manager, namespaceId);
      const destination = await this.target(manager, target, create);
      const repo = manager.getRepository(AttachmentImport);
      const scope = { ...target, resourceId: reservation };
      const rows = await repo.findBy({ ...scope, id: In(ids) });
      if (rows.length !== ids.length) this.invalid();
      if (rows.every((row) => row.savedDigest === digest))
        return rows[0].createdResourceId ?? target.resourceId;
      if (
        create &&
        (await repo.existsBy({ ...scope, savedDigest: Not(IsNull()) }))
      )
        this.invalid();
      const relations = manager.getRepository(ResourceAttachment);
      const sizes = new Map<string, number>();
      for (const row of rows) {
        const id = row.targetAttachmentId;
        if (
          row.savedDigest ||
          row.expiresAt <= new Date() ||
          !references.has(id)
        )
          this.invalid();
        const source = await this.source(manager, target, {
          ...row,
          attachmentId: row.sourceAttachmentId,
        });
        if (row.sourceNamespaceId !== namespaceId) {
          const object = await this.s3.headObject(pathFor(id));
          if (
            object?.contentLength !== source.size ||
            !object.contentType?.toLowerCase().startsWith('image/')
          )
            this.invalid();
        }
        if (
          !(await relations.existsBy({
            namespaceId,
            resourceId: reservation,
            attachmentId: id,
          }))
        )
          sizes.set(id, source.size);
      }
      // Match the resource service's UTF-8 content accounting. The per-file
      // size cap must not be applied to a document's combined byte count.
      const contentBytes = Buffer.byteLength(content, 'utf8');
      const contentDelta = create
        ? contentBytes
        : destination.userId
          ? contentBytes - Number(destination.contentSize)
          : 0;
      await this.checkQuota(
        namespaceId,
        [...sizes.values()],
        undefined,
        contentDelta,
      );
      // The existing update owns the document lock, expected hash, revision
      // history and comment anchors. All writes use this transaction manager.
      const resourceId = await update(tx);
      for (const [id, bytes] of sizes) {
        await this.attachments.addAttachmentToResource(
          namespaceId,
          resourceId,
          id,
          target.userId,
          bytes,
          tx,
        );
      }
      await repo.update(
        { id: In(ids) },
        { savedDigest: digest, createdResourceId: create ? resourceId : null },
      );
      return resourceId;
    });
  }

  @Cron(CronExpression.EVERY_HOUR, { waitForCompletion: true })
  async cleanup() {
    const cutoff = new Date();
    const expired = await this.db.getRepository(AttachmentImport).find({
      where: { expiresAt: LessThan(cutoff), savedDigest: IsNull() },
      take: 100,
      order: { expiresAt: 'ASC' },
    });
    for (const row of expired) {
      try {
        await this.db.transaction(async (manager) => {
          await this.lock(manager, row.namespaceId);
          const repo = manager.getRepository(AttachmentImport);
          const deleted = await repo.delete({
            id: row.id,
            savedDigest: IsNull(),
            expiresAt: LessThan(cutoff),
          });
          if (!deleted.affected || row.namespaceId === row.sourceNamespaceId)
            return;
          const id = row.targetAttachmentId;
          if (
            (await repo.existsBy({ targetAttachmentId: id })) ||
            (await manager
              .getRepository(ResourceAttachment)
              .existsBy({ attachmentId: id }))
          )
            return;
          await this.s3.deleteObject(pathFor(id));
        });
      } catch {
        this.logger.warn('Could not retire a pending image import; will retry');
      }
    }
  }
}
