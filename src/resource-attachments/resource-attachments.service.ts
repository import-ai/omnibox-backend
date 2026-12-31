import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { I18nService } from 'nestjs-i18n';
import { ResourceAttachment } from 'omniboxd/attachments/entities/resource-attachment.entity';
import { AppException } from 'omniboxd/common/exceptions/app.exception';
import { Resource } from 'omniboxd/resources/entities/resource.entity';
import { S3Service } from 'omniboxd/s3/s3.service';
import { StorageType } from 'omniboxd/storage-usages/entities/storage-usage.entity';
import { StorageUsagesService } from 'omniboxd/storage-usages/storage-usages.service';
import {
  bigintStringToNumber,
  nullableBigintStringToNumber,
  numberToBigintString,
} from 'omniboxd/utils/bigint-utils';
import { Transaction, transaction } from 'omniboxd/utils/transaction-utils';
import {
  DataSource,
  EntityManager,
  In,
  IsNull,
  Not,
  Raw,
  Repository,
} from 'typeorm';

@Injectable()
export class ResourceAttachmentsService {
  private readonly logger = new Logger(ResourceAttachmentsService.name);

  constructor(
    @InjectRepository(ResourceAttachment)
    private readonly resourceAttachmentRepository: Repository<ResourceAttachment>,
    @InjectRepository(Resource)
    private readonly resourceRepository: Repository<Resource>,
    private readonly i18n: I18nService,
    private readonly storageUsagesService: StorageUsagesService,
    private readonly dataSource: DataSource,
    private readonly s3Service: S3Service,
  ) {}

  async getResourceAttachment(
    namespaceId: string,
    resourceId: string,
    attachmentId: string,
    manager?: EntityManager,
  ) {
    const repository =
      manager?.getRepository(ResourceAttachment) ??
      this.resourceAttachmentRepository;
    return await repository.findOne({
      where: {
        namespaceId,
        resourceId,
        attachmentId,
      },
    });
  }

  async getResourceAttachmentOrFail(
    namespaceId: string,
    resourceId: string,
    attachmentId: string,
    manager?: EntityManager,
  ) {
    let relation = await this.getResourceAttachment(
      namespaceId,
      resourceId,
      attachmentId,
      manager,
    );
    if (!relation && attachmentId && !attachmentId.includes('.')) {
      const repository =
        manager?.getRepository(ResourceAttachment) ??
        this.resourceAttachmentRepository;
      const matches = await repository.find({
        where: {
          namespaceId,
          resourceId,
          attachmentId: Raw(
            (column) => `split_part(${column}, '.', 1) = :attachmentStem`,
            { attachmentStem: attachmentId },
          ),
        },
        take: 2,
      });
      if (matches.length > 1) {
        throw new AppException(
          this.i18n.t('attachment.errors.attachmentIdAmbiguous'),
          'ATTACHMENT_ID_AMBIGUOUS',
          HttpStatus.CONFLICT,
        );
      }
      relation = matches[0] ?? null;
    }
    if (!relation) {
      const message = this.i18n.t('attachment.errors.attachmentNotFound');
      throw new AppException(
        message,
        'ATTACHMENT_NOT_FOUND',
        HttpStatus.NOT_FOUND,
      );
    }
    return relation;
  }

  async addAttachmentToResource(
    namespaceId: string,
    resourceId: string,
    attachmentId: string,
    userId: string,
    size: number,
    tx?: Transaction,
  ) {
    const add = async (tx: Transaction) => {
      const repository = tx.entityManager.getRepository(ResourceAttachment);

      const resourceAttachment = repository.create({
        namespaceId,
        resourceId,
        attachmentId,
        attachmentSize: numberToBigintString(size),
      });
      await repository.save(resourceAttachment);

      // Update storage usage for attachment within the same transaction
      await this.storageUsagesService.updateStorageUsage(
        namespaceId,
        userId,
        StorageType.ATTACHMENT,
        size,
        tx,
      );
    };
    return tx ? await add(tx) : await transaction(this.dataSource.manager, add);
  }

  async removeAttachmentFromResource(
    namespaceId: string,
    resourceId: string,
    attachmentId: string,
    userId: string,
  ) {
    return await transaction(this.dataSource.manager, async (tx) => {
      const repository = tx.entityManager.getRepository(ResourceAttachment);

      const existingAttachment = await repository.findOne({
        where: {
          namespaceId,
          resourceId,
          attachmentId,
        },
      });

      if (!existingAttachment) {
        const message = this.i18n.t('attachment.errors.attachmentNotFound');
        throw new AppException(
          message,
          'ATTACHMENT_NOT_FOUND',
          HttpStatus.NOT_FOUND,
        );
      }

      await repository.softDelete({
        namespaceId,
        resourceId,
        attachmentId,
      });

      // Update storage usage for attachment (decrement) within the same transaction
      if (existingAttachment.attachmentSize !== null) {
        await this.storageUsagesService.updateStorageUsage(
          namespaceId,
          userId,
          StorageType.ATTACHMENT,
          -bigintStringToNumber(existingAttachment.attachmentSize),
          tx,
        );
      }
    });
  }

  async copyAttachmentsToResource(
    namespaceId: string,
    sourceResourceId: string,
    targetResourceId: string,
    userId: string,
    tx: Transaction,
  ) {
    const repository = tx.entityManager.getRepository(ResourceAttachment);

    const sourceRelations = await repository.find({
      where: {
        namespaceId,
        resourceId: sourceResourceId,
      },
    });

    const newRelations = sourceRelations.map((relation) =>
      repository.create({
        namespaceId,
        resourceId: targetResourceId,
        attachmentId: relation.attachmentId,
        attachmentSize: relation.attachmentSize,
      }),
    );

    if (newRelations.length > 0) {
      await repository.save(newRelations);

      // Update storage usage for all copied attachments within the same transaction
      const totalSize = sourceRelations.reduce(
        (sum, relation) =>
          sum + (nullableBigintStringToNumber(relation.attachmentSize) ?? 0),
        0,
      );
      if (totalSize > 0) {
        await this.storageUsagesService.updateStorageUsage(
          namespaceId,
          userId,
          StorageType.ATTACHMENT,
          totalSize,
          tx,
        );
      }
    }

    return newRelations.length;
  }

  async listResourceAttachments(namespaceId: string, resourceId: string) {
    return await this.resourceAttachmentRepository.find({
      where: {
        namespaceId,
        resourceId,
      },
    });
  }

  async listResourceAttachmentsWithTotal(
    namespaceId: string,
    resourceId: string,
    offset: number,
    limit: number,
  ) {
    const [attachments, total] =
      await this.resourceAttachmentRepository.findAndCount({
        where: { namespaceId, resourceId },
        order: { id: 'ASC' },
        skip: offset,
        take: limit,
      });
    return { attachments, total };
  }

  async getFirstAttachments(
    namespaceId: string,
    resourceIds: string[],
  ): Promise<Map<string, string>> {
    const attachments = await this.resourceAttachmentRepository.find({
      where: { namespaceId, resourceId: In(resourceIds) },
      order: { id: 'ASC' },
    });
    const firstAttachments = new Map<string, string>();
    for (const attachment of attachments) {
      if (!firstAttachments.has(attachment.resourceId)) {
        firstAttachments.set(attachment.resourceId, attachment.attachmentId);
      }
    }
    return firstAttachments;
  }

  async recalculateAttachmentSizes(
    namespaceId?: string,
    batchSize: number = 100,
  ): Promise<{
    processed: number;
  }> {
    let processed = 0;
    while (true) {
      const attachments = await this.resourceAttachmentRepository.find({
        where: {
          attachmentSize: IsNull(),
          namespaceId,
        },
        take: batchSize,
      });
      if (attachments.length === 0) {
        break;
      }
      const maxConcurrency = 10;
      for (let i = 0; i < attachments.length; i += maxConcurrency) {
        const chunk = attachments.slice(i, i + maxConcurrency);
        const results = await Promise.allSettled(
          chunk.map(async (attachment) => {
            const meta = await this.s3Service.headObject(
              `attachments/${attachment.attachmentId}`,
            );
            const attachmentSize = meta?.contentLength ?? 0;
            const resource = await this.resourceRepository.findOne({
              where: {
                id: attachment.resourceId,
                namespaceId: attachment.namespaceId,
                userId: Not(IsNull()),
              },
            });
            await transaction(this.dataSource.manager, async (tx) => {
              const attachmentSizeStr = numberToBigintString(attachmentSize);
              const result = await tx.entityManager.update(
                ResourceAttachment,
                { id: attachment.id, attachmentSize: IsNull() },
                { attachmentSize: attachmentSizeStr },
              );
              if (result.affected !== 1) {
                return;
              }
              if (!resource) {
                return;
              }
              await this.storageUsagesService.updateStorageUsage(
                attachment.namespaceId,
                resource.userId!,
                StorageType.ATTACHMENT,
                attachmentSize,
                tx,
              );
            });
          }),
        );
        processed += results.length;
      }
      this.logger.log(`Processed ${processed} attachments`);
    }
    return { processed };
  }
}
