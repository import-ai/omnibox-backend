import { HttpStatus, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { I18nService } from 'nestjs-i18n';
import { behaviorContext } from 'omniboxd/behavior/behavior-context';
import { AppException } from 'omniboxd/common/exceptions/app.exception';
import { File } from 'omniboxd/files/entities/file.entity';
import { FilesService } from 'omniboxd/files/files.service';
import { StorageType } from 'omniboxd/storage-usages/entities/storage-usage.entity';
import { StorageUsagesService } from 'omniboxd/storage-usages/storage-usages.service';
import { TagDto } from 'omniboxd/tag/dto/tag.dto';
import { TagService } from 'omniboxd/tag/tag.service';
import { Task } from 'omniboxd/tasks/tasks.entity';
import { TasksService } from 'omniboxd/tasks/tasks.service';
import { WizardTaskService } from 'omniboxd/tasks/wizard-task.service';
import {
  bigintStringToNumber,
  numberToBigintString,
} from 'omniboxd/utils/bigint-utils';
import { isOptional } from 'omniboxd/utils/is-empty';
import {
  generateUniqueResourceName,
  sanitizeResourceName,
  UniqueResourceNameExhaustedError,
} from 'omniboxd/utils/sanitize-resource-name';
import { Transaction, transaction } from 'omniboxd/utils/transaction-utils';
import {
  DataSource,
  EntityManager,
  In,
  IsNull,
  Not,
  Repository,
} from 'typeorm';

import { ResourceMetaDto } from './dto/resource-meta.dto';
import {
  isContentResourceType,
  isReadOnlyResourceType,
  isStorageExemptResourceType,
  READ_ONLY_RESOURCE_TYPES,
  Resource,
  ResourceType,
} from './entities/resource.entity';
import { sameStringSet } from './resource-contributors';
import { ResourceContributorsService } from './resource-contributors.service';
import { ResourceRevisionService } from './resource-revision.service';

const TASK_PRIORITY = 5;

type ResourceUpdateProps = {
  name?: string;
  parentId?: string;
  tagIds?: string[];
  content?: string;
  attrs?: Record<string, any>;
  manualSortIndex?: string | null;
};

function isNameContentOnlyUpdate(props: ResourceUpdateProps): boolean {
  const hasNameOrContent =
    props.name !== undefined || props.content !== undefined;
  return (
    hasNameOrContent &&
    props.parentId === undefined &&
    props.tagIds === undefined &&
    props.attrs === undefined &&
    props.manualSortIndex === undefined
  );
}

@Injectable()
export class ResourcesService {
  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(Resource)
    private readonly resourceRepository: Repository<Resource>,
    private readonly wizardTaskService: WizardTaskService,
    private readonly tasksService: TasksService,
    private readonly i18n: I18nService,
    private readonly filesService: FilesService,
    private readonly storageUsagesService: StorageUsagesService,
    private readonly tagService: TagService,
    private readonly resourceRevisionService: ResourceRevisionService,
    private readonly resourceContributorsService: ResourceContributorsService,
  ) {}

  private validateResourceName(
    name: string | undefined,
    autoRenameOnConflict?: boolean,
  ): string | undefined {
    if (!name) {
      return name;
    }
    if (name.includes('/')) {
      if (autoRenameOnConflict) {
        // Sanitize by replacing '/' with '_'
        return sanitizeResourceName(name);
      }
      const message = this.i18n.t('resource.errors.resourceNameContainsSlash');
      throw new AppException(
        message,
        'RESOURCE_NAME_CONTAINS_SLASH',
        HttpStatus.BAD_REQUEST,
      );
    }
    return name;
  }

  private async checkNameConflict(
    namespaceId: string,
    parentId: string | null,
    name: string | undefined,
    excludeId?: string,
    entityManager?: EntityManager,
  ): Promise<void> {
    if (!name) {
      return;
    }
    const repo = entityManager
      ? entityManager.getRepository(Resource)
      : this.resourceRepository;
    const qb = repo
      .createQueryBuilder('resource')
      .where('resource.namespace_id = :namespaceId', { namespaceId })
      .andWhere('resource.parent_id IS NOT DISTINCT FROM :parentId', {
        parentId,
      })
      .andWhere('LOWER(resource.name) = LOWER(:name)', { name })
      .andWhere('resource.deleted_at IS NULL');
    if (excludeId) {
      qb.andWhere('resource.id != :excludeId', { excludeId });
    }
    const count = await qb.getCount();
    if (count > 0) {
      const message = this.i18n.t('resource.errors.resourceNameConflict');
      throw new AppException(
        message,
        'RESOURCE_NAME_CONFLICT',
        HttpStatus.CONFLICT,
      );
    }
  }

  /**
   * Containment rules of the resource tree. An rss folder holds exactly its
   * polled items and nothing else, an item exists nowhere but inside one and
   * is itself a leaf; smart folders are virtual and hold nothing at all.
   */
  private assertContainment(
    parent: ResourceMetaDto | null,
    childResourceType: ResourceType,
  ): void {
    if (parent?.resourceType === ResourceType.SMART_FOLDER) {
      const message = this.i18n.t('resource.errors.smartFolderCannotBeParent');
      throw new AppException(
        message,
        'SMART_FOLDER_CANNOT_BE_PARENT',
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }
    if (parent?.resourceType === ResourceType.RSS_ITEM) {
      const message = this.i18n.t('resource.errors.rssItemCannotBeParent');
      throw new AppException(
        message,
        'RSS_ITEM_CANNOT_BE_PARENT',
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }
    if (
      parent?.resourceType === ResourceType.RSS_FOLDER &&
      childResourceType !== ResourceType.RSS_ITEM
    ) {
      const message = this.i18n.t(
        'resource.errors.rssFolderChildMustBeRssItem',
      );
      throw new AppException(
        message,
        'RSS_FOLDER_CHILD_MUST_BE_RSS_ITEM',
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }
    if (
      childResourceType === ResourceType.RSS_ITEM &&
      parent?.resourceType !== ResourceType.RSS_FOLDER
    ) {
      const message = this.i18n.t(
        'resource.errors.rssItemParentMustBeRssFolder',
      );
      throw new AppException(
        message,
        'RSS_ITEM_PARENT_MUST_BE_RSS_FOLDER',
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }
  }

  /**
   * Rejects user-facing writes to resources the product owns rather than the
   * user. Poller-owned rss items are the only read-only type today; the poller
   * writes them through the internal option on create/update.
   */
  assertNotReadOnly(resourceType: ResourceType): void {
    if (!isReadOnlyResourceType(resourceType)) {
      return;
    }
    const message = this.i18n.t('resource.errors.readOnly');
    throw new AppException(message, 'RESOURCE_READ_ONLY', HttpStatus.FORBIDDEN);
  }

  private async assertCanUseAsParentResource(
    namespaceId: string,
    parentId: string | null | undefined,
    childResourceType: ResourceType,
    entityManager?: EntityManager,
  ): Promise<ResourceMetaDto | null> {
    const parent = parentId
      ? await this.getResourceMetaOrFail(namespaceId, parentId, entityManager)
      : null;
    this.assertContainment(parent, childResourceType);
    return parent;
  }

  private async isNameExists(
    namespaceId: string,
    parentId: string | null,
    name: string,
    excludeId?: string,
    entityManager?: EntityManager,
  ): Promise<boolean> {
    const repo = entityManager
      ? entityManager.getRepository(Resource)
      : this.resourceRepository;
    const qb = repo
      .createQueryBuilder('resource')
      .where('resource.namespace_id = :namespaceId', { namespaceId })
      .andWhere('resource.parent_id IS NOT DISTINCT FROM :parentId', {
        parentId,
      })
      .andWhere('LOWER(resource.name) = LOWER(:name)', { name })
      .andWhere('resource.deleted_at IS NULL');
    if (excludeId) {
      qb.andWhere('resource.id != :excludeId', { excludeId });
    }
    const count = await qb.getCount();
    return count > 0;
  }

  private async resolveUniqueName(
    namespaceId: string,
    parentId: string | null,
    name: string | undefined,
    autoRenameOnConflict: boolean,
    excludeId?: string,
    entityManager?: EntityManager,
  ): Promise<string | undefined> {
    if (!name) {
      return name;
    }

    if (!autoRenameOnConflict) {
      // Just check for conflict, throw if exists
      await this.checkNameConflict(
        namespaceId,
        parentId,
        name,
        excludeId,
        entityManager,
      );
      return name;
    }

    // Auto-rename on conflict
    const isNameExists = async (candidateName: string): Promise<boolean> => {
      return this.isNameExists(
        namespaceId,
        parentId,
        candidateName,
        excludeId,
        entityManager,
      );
    };

    try {
      return await generateUniqueResourceName(name, isNameExists);
    } catch (error) {
      if (error instanceof UniqueResourceNameExhaustedError) {
        const message = this.i18n.t('resource.errors.resourceNameConflict');
        throw new AppException(
          message,
          'RESOURCE_NAME_CONFLICT',
          HttpStatus.CONFLICT,
        );
      }
      throw error;
    }
  }

  async getParentResourcesOrFail(
    namespaceId: string,
    resourceId: string | null,
    entityManager?: EntityManager,
  ): Promise<ResourceMetaDto[]> {
    if (!resourceId) {
      return [];
    }
    const resources = await this.getParentResources(
      namespaceId,
      resourceId,
      entityManager,
    );
    if (resources.length === 0) {
      const message = this.i18n.t('resource.errors.resourceNotFound');
      throw new AppException(
        message,
        'RESOURCE_NOT_FOUND',
        HttpStatus.NOT_FOUND,
      );
    }
    return resources;
  }

  async getResourceMeta(
    namespaceId: string,
    resourceId: string,
    entityManager?: EntityManager,
  ): Promise<ResourceMetaDto | null> {
    const resourceRepository = entityManager
      ? entityManager.getRepository(Resource)
      : this.resourceRepository;
    const resource = await resourceRepository.findOne({
      select: [
        'id',
        'name',
        'parentId',
        'resourceType',
        'globalPermission',
        'attrs',
        'fileId',
        'createdAt',
        'updatedAt',
        'manualSortInitializedAt',
      ],
      where: { namespaceId, id: resourceId },
    });
    if (!resource) {
      return null;
    }
    return ResourceMetaDto.fromEntity(resource);
  }

  async batchGetResourceMeta(
    namespaceId: string,
    resourceIds: string[],
    entityManager?: EntityManager,
    includeDeleted: boolean = false,
  ): Promise<Map<string, ResourceMetaDto>> {
    if (resourceIds.length === 0) {
      return new Map();
    }

    resourceIds = [...new Set(resourceIds)];

    const resourceRepository = entityManager
      ? entityManager.getRepository(Resource)
      : this.resourceRepository;
    const resources = await resourceRepository.find({
      select: [
        'id',
        'name',
        'parentId',
        'resourceType',
        'globalPermission',
        'attrs',
        'fileId',
        'createdAt',
        'updatedAt',
        'manualSortInitializedAt',
      ],
      ...(includeDeleted ? { withDeleted: true } : {}),
      where: { namespaceId, id: In(resourceIds) },
    });

    const resourceMap = new Map<string, ResourceMetaDto>();
    for (const resource of resources) {
      resourceMap.set(resource.id, ResourceMetaDto.fromEntity(resource));
    }
    return resourceMap;
  }

  async getResourceMetaOrFail(
    namespaceId: string,
    resourceId: string,
    entityManager?: EntityManager,
  ): Promise<ResourceMetaDto> {
    const resource = await this.getResourceMeta(
      namespaceId,
      resourceId,
      entityManager,
    );
    if (!resource) {
      const message = this.i18n.t('resource.errors.resourceNotFound');
      throw new AppException(
        message,
        'RESOURCE_NOT_FOUND',
        HttpStatus.NOT_FOUND,
      );
    }
    return resource;
  }

  async batchGetParentResources(
    namespaceId: string,
    resourceIds: string[],
    entityManager?: EntityManager,
    includeDeleted: boolean = false,
  ): Promise<Map<string, ResourceMetaDto>> {
    const resourceMap: Map<string, ResourceMetaDto> = new Map();
    while (resourceIds.length > 0) {
      const resources = await this.batchGetResourceMeta(
        namespaceId,
        resourceIds,
        entityManager,
        includeDeleted,
      );

      for (const resource of resources.values()) {
        resourceMap.set(resource.id, resource);
      }

      resourceIds = [];
      for (const resource of resources.values()) {
        if (!resource.parentId) {
          continue;
        }
        if (resourceMap.has(resource.parentId)) {
          continue;
        }
        resourceIds.push(resource.parentId);
      }
    }
    return resourceMap;
  }

  /**
   * Return the parents of a resource, including the resource itself.
   */
  async getParentResources(
    namespaceId: string,
    resourceId: string | null,
    entityManager?: EntityManager,
  ): Promise<ResourceMetaDto[]> {
    const resources: ResourceMetaDto[] = [];
    while (resourceId) {
      const resource = await this.getResourceMeta(
        namespaceId,
        resourceId,
        entityManager,
      );
      if (!resource) {
        return [];
      }
      if (resources.find((r) => r.id === resource.id)) {
        const message = this.i18n.t('resource.errors.cycleDetected');
        throw new AppException(
          message,
          'CYCLE_DETECTED',
          HttpStatus.UNPROCESSABLE_ENTITY,
        );
      }
      resources.push(resource);
      resourceId = resource.parentId;
    }
    return resources;
  }

  /**
   * Get children resources with configurable fields
   * @param summary - if true, includes content/timestamps for folder view
   */
  async getChildren(
    namespaceId: string,
    parentIds: string[],
    options?: {
      summary?: boolean;
      limit?: number;
      offset?: number;
    },
    entityManager?: EntityManager,
  ): Promise<Resource[]> {
    const baseFields: (keyof Resource)[] = [
      'id',
      'name',
      'parentId',
      'resourceType',
      'globalPermission',
      'attrs',
      'createdAt',
      'updatedAt',
      'manualSortIndex',
      'manualSortUnspecifiedAt',
    ];
    const summaryFields: (keyof Resource)[] = ['content'];
    const select = options?.summary
      ? [...baseFields, ...summaryFields]
      : baseFields;

    const repo = entityManager
      ? entityManager.getRepository(Resource)
      : this.resourceRepository;

    return await repo.find({
      select,
      where: {
        namespaceId,
        parentId: In(parentIds),
      },
      order: { updatedAt: 'DESC' },
      ...(options?.limit !== undefined && { take: options.limit }),
      ...(options?.offset !== undefined && { skip: options.offset }),
    });
  }

  /**
   * Read just the `content` column for a known set of resources.
   *
   * A folder listing needs every child's metadata to sort and permission-filter
   * before it knows which rows the page holds, but it only ever shows a content
   * prefix for the rows it returns. Selecting `content` alongside the metadata
   * would drag the whole folder's article bodies out of the toast table — tens
   * of megabytes for an rss folder holding a few thousand items — to render ten
   * hundred-character previews. Fetching content separately, keyed by the ids
   * actually on the page, keeps that read proportional to the page.
   */
  async getContents(
    namespaceId: string,
    resourceIds: string[],
    entityManager?: EntityManager,
  ): Promise<Map<string, string>> {
    if (resourceIds.length === 0) {
      return new Map();
    }
    const repo = entityManager
      ? entityManager.getRepository(Resource)
      : this.resourceRepository;
    const rows = await repo.find({
      select: ['id', 'content'],
      where: {
        namespaceId,
        id: In(resourceIds),
      },
    });
    return new Map(rows.map((row) => [row.id, row.content]));
  }

  async getAllSubResources(
    namespaceId: string,
    parentIds: string[],
  ): Promise<ResourceMetaDto[]> {
    const resourcesMap: Map<string, ResourceMetaDto> = new Map();
    while (parentIds.length > 0) {
      const children = await this.getChildren(namespaceId, parentIds);
      const resources = children.map((r) => ResourceMetaDto.fromEntity(r));
      for (const resource of resources) {
        if (resourcesMap.has(resource.id)) {
          const message = this.i18n.t('resource.errors.cycleDetected');
          throw new AppException(
            message,
            'CYCLE_DETECTED',
            HttpStatus.UNPROCESSABLE_ENTITY,
          );
        }
        resourcesMap.set(resource.id, resource);
      }
      parentIds = resources.map((r) => r.id);
    }
    return [...resourcesMap.values()];
  }

  async getAllResources(namespaceId: string): Promise<ResourceMetaDto[]> {
    const dbResources = await this.resourceRepository.find({
      select: [
        'id',
        'name',
        'parentId',
        'resourceType',
        'globalPermission',
        'createdAt',
        'updatedAt',
        'attrs',
        'tagIds',
      ],
      where: {
        namespaceId,
      },
    });

    const resources = dbResources.map((r) => ResourceMetaDto.fromEntity(r));
    const resourcesMap: Map<string, ResourceMetaDto> = new Map();
    for (const resource of resources) {
      resourcesMap.set(resource.id, resource);
    }

    // Filter deleted resources.
    // Every resource should be reachable from a root, otherwise it's considered deleted.
    const reachableMap: Map<string, boolean> = new Map();
    const isReachable = (resourceId: string): boolean => {
      const reachable = reachableMap.get(resourceId);
      if (reachable !== undefined) {
        return reachable;
      }
      reachableMap.set(resourceId, false);
      const resource = resourcesMap.get(resourceId);
      if (!resource) {
        return false;
      }
      // If it's a root, or its parent is reachable
      if (!resource.parentId || isReachable(resource.parentId)) {
        reachableMap.set(resourceId, true);
        return true;
      }
      return false;
    };
    return resources.filter((r) => isReachable(r.id));
  }

  async getResource(
    namespaceId: string,
    resourceId: string,
  ): Promise<Resource | null> {
    return await this.resourceRepository.findOne({
      where: { namespaceId, id: resourceId },
    });
  }

  async resourceFilter(
    namespaceId: string,
    resourceIds: string[],
    options?: {
      createdAtBefore?: Date;
      createdAtAfter?: Date;
      updatedAtBefore?: Date;
      updatedAtAfter?: Date;
      tagIds?: string[];
      namePattern?: string;
      contentPattern?: string;
      urlPattern?: string;
      userId?: string;
      parentId?: string;
      resourceTypes?: ResourceType[];
      offset?: number;
      limit?: number;
    },
  ): Promise<{ resources: Resource[]; total: number }> {
    if (!resourceIds || resourceIds.length === 0) {
      throw new AppException(
        'Invalid resourceIds',
        'INVALID_RESOURCE_IDS',
        HttpStatus.BAD_REQUEST,
      );
    }

    const fields = [
      'createdAtBefore',
      'createdAtAfter',
      'updatedAtBefore',
      'updatedAtAfter',
      'tagIds',
      'namePattern',
      'contentPattern',
      'urlPattern',
      'userId',
      'parentId',
      'resourceTypes',
      'offset',
      'limit',
    ];
    if (
      !options ||
      !Object.entries(options).some(
        ([k, v]) => fields.includes(k) && !isOptional(v),
      )
    ) {
      throw new AppException(
        'At least one filter parameter is required',
        'FILTER_REQUIRED',
        HttpStatus.BAD_REQUEST,
      );
    }
    const queryBuilder = this.resourceRepository
      .createQueryBuilder('resource')
      .where('resource.namespace_id = :namespaceId', { namespaceId })
      .andWhere('resource.id IN (:...resourceIds)', { resourceIds });

    if (!isOptional(options.createdAtBefore)) {
      queryBuilder.andWhere('resource.created_at < :createdAtBefore', {
        createdAtBefore: options.createdAtBefore,
      });
    }
    if (!isOptional(options.createdAtAfter)) {
      queryBuilder.andWhere('resource.created_at > :createdAtAfter', {
        createdAtAfter: options.createdAtAfter,
      });
    }
    if (!isOptional(options.updatedAtBefore)) {
      queryBuilder.andWhere('resource.updated_at < :updatedAtBefore', {
        updatedAtBefore: options.updatedAtBefore,
      });
    }
    if (!isOptional(options.updatedAtAfter)) {
      queryBuilder.andWhere('resource.updated_at > :updatedAtAfter', {
        updatedAtAfter: options.updatedAtAfter,
      });
    }
    if (!isOptional(options.tagIds)) {
      queryBuilder.andWhere('resource.tag_ids && :tagIds', {
        tagIds: options.tagIds,
      });
    }
    if (!isOptional(options.namePattern)) {
      queryBuilder.andWhere('resource.name ~* :namePattern', {
        namePattern: options.namePattern,
      });
    }
    if (!isOptional(options.contentPattern)) {
      queryBuilder.andWhere('resource.content ~* :contentPattern', {
        contentPattern: options.contentPattern,
      });
    }
    if (!isOptional(options.urlPattern)) {
      queryBuilder.andWhere("resource.attrs->>'url' ~* :urlPattern", {
        urlPattern: options.urlPattern,
      });
    }
    if (!isOptional(options.userId)) {
      queryBuilder.andWhere('resource.user_id = :userId', {
        userId: options.userId,
      });
    }
    if (!isOptional(options.parentId)) {
      queryBuilder.andWhere('resource.parent_id = :parentId', {
        parentId: options.parentId,
      });
    }
    if (!isOptional(options.resourceTypes)) {
      queryBuilder.andWhere('resource.resource_type IN (:...resourceTypes)', {
        resourceTypes: options.resourceTypes,
      });
    }
    queryBuilder
      .orderBy('resource.created_at', 'DESC')
      .addOrderBy('resource.id', 'ASC');
    if (!isOptional(options.offset)) {
      queryBuilder.skip(options.offset);
    }
    if (!isOptional(options.limit)) {
      queryBuilder.take(options.limit);
    }
    const [resources, total] = await queryBuilder.getManyAndCount();
    return { resources, total };
  }

  async batchGetResources(
    namespaceId: string,
    resourceIds: string[],
  ): Promise<Resource[]> {
    if (resourceIds.length === 0) {
      return [];
    }
    const queryBuilder = this.resourceRepository
      .createQueryBuilder('resource')
      .where('resource.namespace_id = :namespaceId', { namespaceId })
      .andWhere('resource.id IN (:...resourceIds)', {
        resourceIds,
      });
    return await queryBuilder.getMany();
  }

  async getResourceOrFail(
    namespaceId: string,
    resourceId: string,
  ): Promise<Resource> {
    const resource = await this.getResource(namespaceId, resourceId);
    if (!resource) {
      const message = this.i18n.t('resource.errors.resourceNotFound');
      throw new AppException(
        message,
        'RESOURCE_NOT_FOUND',
        HttpStatus.NOT_FOUND,
      );
    }
    return resource;
  }

  async updateResource(
    namespaceId: string,
    resourceId: string,
    userId: string,
    props: ResourceUpdateProps,
    tx?: Transaction,
    autoRenameOnConflict: boolean = false,
    options?: {
      internal?: boolean;
      forceRevision?: boolean;
      historyLimit?: number;
      /**
       * Leave the write out of the collaborator record. Background jobs still
       * change the content they own, but they are not collaboration: only a
       * person editing the resource should show up as a collaborator.
       */
      skipAttribution?: boolean;
      parseErrorTaskId?: string;
      clearOnlyIfContent?: string;
      preserveUpdatedAt?: boolean;
    },
  ): Promise<void> {
    if (
      (props.name !== undefined ||
        props.content !== undefined ||
        props.parentId !== undefined ||
        options?.forceRevision) &&
      options?.historyLimit === undefined
    ) {
      options = {
        ...options,
        historyLimit: await this.resourceRevisionService.historyLimit(
          namespaceId,
          resourceId,
        ),
      };
    }
    if (!tx) {
      return await transaction(this.dataSource.manager, (tx) =>
        this.updateResource(
          namespaceId,
          resourceId,
          userId,
          props,
          tx,
          autoRenameOnConflict,
          options,
        ),
      );
    }

    const entityManager = tx.entityManager;

    const repo = entityManager.getRepository(Resource);

    const oldResource = await repo.findOne({
      where: {
        namespaceId,
        id: resourceId,
      },
      lock: { mode: 'pessimistic_write' },
    });
    if (!oldResource) {
      const message = this.i18n.t('resource.errors.resourceNotFound');
      throw new AppException(
        message,
        'RESOURCE_NOT_FOUND',
        HttpStatus.NOT_FOUND,
      );
    }
    const behavior = behaviorContext.getStore();
    // Recheck under the row lock. A user may edit while a retry is being
    // prepared or before the worker reports its failure.
    if (
      options?.clearOnlyIfContent !== undefined &&
      oldResource.content !== options.clearOnlyIfContent
    )
      return;
    if (
      options?.parseErrorTaskId &&
      oldResource.content &&
      !oldResource.attrs?.parse_error_task_id
    )
      return;

    if (behavior?.action_type === 'resource_edit') {
      behavior.changed =
        (props.name !== undefined && props.name !== oldResource.name) ||
        (props.content !== undefined && props.content !== oldResource.content);
    }

    if (!options?.internal) {
      this.assertNotReadOnly(oldResource.resourceType);
    }

    if (
      oldResource.resourceType === ResourceType.FOLDER &&
      props.content !== undefined
    ) {
      const message = this.i18n.t('resource.errors.contentNotAllowedForFolder');
      throw new AppException(
        message,
        'CONTENT_NOT_ALLOWED_FOR_FOLDER',
        HttpStatus.BAD_REQUEST,
      );
    }

    if (props.parentId) {
      await this.assertCanUseAsParentResource(
        namespaceId,
        props.parentId,
        oldResource.resourceType,
        entityManager,
      );
      const parents = await this.getParentResourcesOrFail(
        namespaceId,
        props.parentId,
        entityManager,
      );
      if (parents.find((resource) => resource.id === resourceId)) {
        const message = this.i18n.t(
          'resource.errors.cannotSetParentToSubResource',
        );
        throw new AppException(
          message,
          'CANNOT_SET_PARENT_TO_SUB_RESOURCE',
          HttpStatus.UNPROCESSABLE_ENTITY,
        );
      }
    }

    // Validate and sanitize resource name. Item names are feed titles: they are
    // neither unique nor slash-free, and nothing addresses an item by name.
    const skipNameResolution =
      oldResource.resourceType === ResourceType.RSS_ITEM;
    let resolvedName = props.name;
    if (resolvedName !== undefined && !skipNameResolution) {
      resolvedName = this.validateResourceName(
        resolvedName,
        autoRenameOnConflict,
      );
    }

    // Resolve unique name on rename
    if (resolvedName !== undefined && !skipNameResolution && !props.parentId) {
      resolvedName = await this.resolveUniqueName(
        namespaceId,
        oldResource.parentId,
        resolvedName,
        autoRenameOnConflict,
        resourceId,
        entityManager,
      );
    }
    // Resolve unique name on move (or move + rename)
    if (props.parentId && !skipNameResolution) {
      const effectiveName = resolvedName ?? oldResource.name;
      resolvedName = await this.resolveUniqueName(
        namespaceId,
        props.parentId,
        effectiveName,
        autoRenameOnConflict,
        resourceId,
        entityManager,
      );
    }

    // Update props with resolved name
    const updatedProps = {
      ...props,
      name: resolvedName,
      ...(props.parentId !== undefined &&
        props.manualSortIndex === undefined && {
          manualSortIndex: null,
          manualSortUnspecifiedAt: new Date(),
        }),
    };

    const contentChanged =
      props.content !== undefined && props.content !== oldResource.content;
    const marker = 'parse_error_task_id';
    if (
      options?.parseErrorTaskId ||
      oldResource.attrs?.[marker] ||
      props.attrs?.[marker]
    ) {
      const attrs = {
        ...(props.attrs === undefined ? oldResource.attrs : props.attrs),
      };
      const source =
        options?.parseErrorTaskId ??
        (contentChanged ? undefined : oldResource.attrs?.[marker]);
      if (source) attrs[marker] = source;
      else delete attrs[marker];
      updatedProps.attrs = attrs;
    }
    const explicitNameChanged =
      props.name !== undefined &&
      props.name !== oldResource.name &&
      resolvedName !== oldResource.name;
    const tagsChanged = !sameStringSet(props.tagIds, oldResource.tagIds ?? []);
    const nameChanged =
      resolvedName !== undefined && resolvedName !== oldResource.name;
    const trackRevision =
      isContentResourceType(oldResource.resourceType) &&
      (contentChanged || nameChanged || options?.forceRevision);
    if (
      !options?.parseErrorTaskId &&
      isNameContentOnlyUpdate(props) &&
      !options?.forceRevision &&
      !contentChanged &&
      !nameChanged
    ) {
      return;
    }
    if (trackRevision) {
      await this.resourceRevisionService.archive(
        oldResource,
        options!.historyLimit!,
        entityManager,
      );
    }

    const contentSize =
      updatedProps.content !== undefined
        ? Buffer.byteLength(updatedProps.content, 'utf8')
        : undefined;

    await repo.update(
      { namespaceId, id: resourceId },
      {
        ...updatedProps,
        // Let PostgreSQL retain the locked row's exact timestamp (including
        // sub-millisecond precision), never a snapshot taken before a user edit.
        ...(options?.preserveUpdatedAt && { updatedAt: () => '"updated_at"' }),
        ...(trackRevision && {
          version: oldResource.version + 1,
          revisionCreatedAt: () => 'clock_timestamp()',
          revisionAuthorId: userId,
        }),
        ...(contentSize !== undefined && {
          contentSize: numberToBigintString(contentSize),
        }),
      },
    );

    const resource = await repo.findOneOrFail({
      where: {
        namespaceId,
        id: resourceId,
      },
    });

    // Update storage usage if content changed and userId is present. A
    // storage-exempt type keeps its content_size up to date above but is never
    // charged, so the parse fan-out that replaces a seeded feed snippet with the
    // parsed markdown costs its owner nothing.
    if (
      props.content !== undefined &&
      resource.userId &&
      !isStorageExemptResourceType(resource.resourceType)
    ) {
      const contentSizeDiff =
        bigintStringToNumber(resource.contentSize) -
        bigintStringToNumber(oldResource.contentSize);
      if (contentSizeDiff !== 0) {
        await this.storageUsagesService.updateStorageUsage(
          namespaceId,
          resource.userId,
          StorageType.CONTENT,
          contentSizeDiff,
          tx,
        );
      }
    }

    // If it's not a root resource, create index task
    if (resource.parentId) {
      await this.wizardTaskService.emitUpsertIndexTask(
        TASK_PRIORITY,
        userId,
        resource,
        tx,
      );
    }

    if (!options?.skipAttribution) {
      await this.resourceContributorsService.recordEdit(entityManager, {
        namespaceId,
        resourceId,
        resourceType: oldResource.resourceType,
        creatorUserId: oldResource.userId,
        actorUserId: userId,
        parentId: resource.parentId,
        explicitNameChanged,
        contentChanged,
        tagsChanged,
      });
    }
  }

  async createResource(
    props: {
      namespaceId: string;
      parentId: string | null;
      userId: string | null;
      resourceType: ResourceType;
      name?: string;
      tagIds?: string[];
      content?: string;
      attrs?: Record<string, any>;
      fileId?: string;
      source?: string;
    },
    tx?: Transaction,
    autoRenameOnConflict: boolean = false,
    options?: { internal?: boolean },
  ): Promise<Resource> {
    if (!tx) {
      return await transaction(this.dataSource.manager, (tx) =>
        this.createResource(props, tx, autoRenameOnConflict, options),
      );
    }

    const entityManager = tx.entityManager;

    if (!options?.internal) {
      this.assertNotReadOnly(props.resourceType);
    }

    await this.assertCanUseAsParentResource(
      props.namespaceId,
      props.parentId,
      props.resourceType,
      entityManager,
    );

    // Item names are feed titles, which repeat freely within one feed and may
    // contain slashes. Their identity is the guid, so skip both the slash check
    // and the uniqueness check that would otherwise rename or reject them.
    let resolvedName = props.name;
    if (props.resourceType !== ResourceType.RSS_ITEM) {
      // Validate and sanitize resource name
      resolvedName = this.validateResourceName(
        props.name,
        autoRenameOnConflict,
      );
      // Serialize sibling creation so concurrent asset initializers cannot both
      // pass the name check. The transaction releases the lock after insertion.
      await entityManager.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [JSON.stringify([props.namespaceId, props.parentId ?? null])],
      );
      // Resolve unique name (handles auto-rename on conflict)
      resolvedName = await this.resolveUniqueName(
        props.namespaceId,
        props.parentId,
        resolvedName,
        autoRenameOnConflict,
        undefined,
        entityManager,
      );
    }

    // Create props with resolved name
    const createProps = {
      ...props,
      name: resolvedName ?? '',
      manualSortUnspecifiedAt: new Date(),
    };

    if (createProps.fileId) {
      const file = await this.filesService.getFile(
        createProps.namespaceId,
        createProps.fileId,
      );
      if (!file) {
        const message = this.i18n.t('resource.errors.fileNotFound');
        throw new AppException(
          message,
          'FILE_NOT_FOUND',
          HttpStatus.UNPROCESSABLE_ENTITY,
        );
      }
      if (
        createProps.userId &&
        file.size !== null &&
        !isStorageExemptResourceType(createProps.resourceType)
      ) {
        await this.storageUsagesService.updateStorageUsage(
          createProps.namespaceId,
          createProps.userId,
          StorageType.UPLOAD,
          bigintStringToNumber(file.size),
          tx,
        );
      }
    }

    const contentSize = createProps.content
      ? Buffer.byteLength(createProps.content, 'utf8')
      : 0;

    const repo = entityManager.getRepository(Resource);
    const resource = await repo.save(
      repo.create({
        ...createProps,
        revisionAuthorId: props.userId,
        contentSize: numberToBigintString(contentSize),
      }),
    );

    // content_size is stored for every type; only the quota charge is skipped
    // for a storage-exempt one (the poller's internal create path lands here
    // too).
    if (
      bigintStringToNumber(resource.contentSize) > 0 &&
      resource.userId &&
      !isStorageExemptResourceType(resource.resourceType)
    ) {
      await this.storageUsagesService.updateStorageUsage(
        resource.namespaceId,
        resource.userId,
        StorageType.CONTENT,
        bigintStringToNumber(resource.contentSize),
        tx,
      );
    }

    if (
      resource.resourceType === ResourceType.FILE &&
      !resource.content &&
      resource.userId &&
      resource.fileId
    ) {
      // If it's a user-uploaded file, create file reader task
      await this.wizardTaskService.emitFileReaderTask(
        resource.userId,
        resource,
        createProps.source || 'default',
        tx,
      );
    } else if (
      resource.parentId &&
      resource.resourceType !== ResourceType.SMART_FOLDER &&
      resource.resourceType !== ResourceType.RSS_FOLDER
    ) {
      // If it's not a root resource, create index task
      await this.wizardTaskService.emitUpsertIndexTask(
        TASK_PRIORITY,
        props.userId!,
        resource,
        tx,
      );
    }

    return resource;
  }

  async restoreResource(
    userId: string,
    namespaceId: string,
    resourceId: string,
    tx?: Transaction,
  ): Promise<void> {
    if (!tx) {
      return await transaction(this.dataSource.manager, (tx) =>
        this.restoreResource(userId, namespaceId, resourceId, tx),
      );
    }

    // Check if resource exists and is not permanently deleted
    const resource = await tx.entityManager.findOne(Resource, {
      withDeleted: true,
      where: { namespaceId, id: resourceId },
    });

    if (!resource || !resource.deletedAt) {
      return; // Not in trash
    }

    if (resource.permanentDeletedAt) {
      const message = this.i18n.t('resource.errors.trashItemNotFound');
      throw new AppException(
        message,
        'TRASH_ITEM_NOT_FOUND',
        HttpStatus.NOT_FOUND,
      );
    }

    // A read-only resource is only ever trashed by the product that owns it —
    // an rss item goes with the subscription that stopped carrying it — so
    // bringing it back is not the user's call either.
    this.assertNotReadOnly(resource.resourceType);

    // The caller may have re-parented the resource (e.g. to the user root when
    // its own parent is gone), so re-check containment against where it lands.
    const parent = resource.parentId
      ? await this.getResourceMeta(
          namespaceId,
          resource.parentId,
          tx.entityManager,
        )
      : null;
    this.assertContainment(parent, resource.resourceType);

    const result = await tx.entityManager.restore(Resource, {
      namespaceId,
      id: resourceId,
    });
    if (result.affected !== 1) {
      return;
    }
    await tx.entityManager.update(
      Resource,
      { namespaceId, id: resourceId },
      {
        manualSortIndex: null,
        manualSortUnspecifiedAt: new Date(),
      },
    );
    if (
      bigintStringToNumber(resource.contentSize) > 0 &&
      resource.userId &&
      !isStorageExemptResourceType(resource.resourceType)
    ) {
      await this.storageUsagesService.updateStorageUsage(
        namespaceId,
        resource.userId,
        StorageType.CONTENT,
        bigintStringToNumber(resource.contentSize),
        tx,
      );
    }
    if (
      resource.fileId &&
      resource.userId &&
      !isStorageExemptResourceType(resource.resourceType)
    ) {
      const fileMeta = await this.filesService.headFile(resource.fileId);
      if (fileMeta && fileMeta.contentLength) {
        await this.storageUsagesService.updateStorageUsage(
          namespaceId,
          resource.userId,
          StorageType.UPLOAD,
          fileMeta.contentLength,
          tx,
        );
      }
    }
    const restoredResource = await tx.entityManager.findOneOrFail(Resource, {
      where: { namespaceId, id: resourceId },
    });
    if (restoredResource.parentId) {
      // If it's not a root resource, create index task
      await this.wizardTaskService.emitUpsertIndexTask(
        TASK_PRIORITY,
        userId,
        restoredResource,
        tx,
      );
    }
  }

  private sumByUser(
    resources: Resource[],
    getAmount: (resource: Resource) => number,
  ): Map<string, number> {
    const totals = new Map<string, number>();
    for (const resource of resources) {
      // Nothing was charged for a storage-exempt type, so nothing may be
      // refunded for it either — refunding here would drive the owner's usage
      // negative every time a feed's items are retired.
      if (
        !resource.userId ||
        isStorageExemptResourceType(resource.resourceType)
      ) {
        continue;
      }
      const amount = getAmount(resource);
      if (amount === 0) {
        continue;
      }
      totals.set(resource.userId, (totals.get(resource.userId) ?? 0) + amount);
    }
    return totals;
  }

  private async updateStorageUsageByUser(
    namespaceId: string,
    storageType: StorageType,
    totalsByUser: Map<string, number>,
    tx: Transaction,
  ): Promise<void> {
    for (const [usageUserId, amount] of totalsByUser) {
      await this.storageUsagesService.updateStorageUsage(
        namespaceId,
        usageUserId,
        storageType,
        amount,
        tx,
      );
    }
  }

  private async emitDeleteIndexTasks(
    namespaceId: string,
    userId: string,
    resourceIds: string[],
    tx: Transaction,
  ): Promise<void> {
    if (resourceIds.length === 0) {
      return;
    }
    const repo = tx.entityManager.getRepository(Task);
    await repo.insert(
      resourceIds.map((resourceId) =>
        repo.create(
          this.tasksService.injectTraceHeaders({
            function: 'delete_index',
            input: { resource_id: resourceId },
            namespaceId,
            userId,
            payload: { resource_id: resourceId },
            resourceId,
          }),
        ),
      ),
    );
  }

  private async emitUpsertIndexTasks(
    namespaceId: string,
    userId: string,
    resources: Resource[],
    tx: Transaction,
  ): Promise<void> {
    const indexableResources = resources.filter(
      (resource) =>
        resource.resourceType !== ResourceType.FOLDER && !!resource.content,
    );
    if (indexableResources.length === 0) {
      return;
    }

    const tagIds = [
      ...new Set(
        indexableResources.flatMap((resource) => resource.tagIds ?? []),
      ),
    ];
    const tags = await this.tagService.getTagsByIds(namespaceId, tagIds);
    const tagsById = new Map(tags.map((tag) => [tag.id, tag]));
    const repo = tx.entityManager.getRepository(Task);
    await repo.insert(
      indexableResources.map((resource) => {
        const resourceTags = (resource.tagIds ?? [])
          .map((tagId) => tagsById.get(tagId))
          .filter((tag): tag is TagDto => !!tag);
        return repo.create(
          this.tasksService.injectTraceHeaders({
            function: 'upsert_index',
            priority: numberToBigintString(TASK_PRIORITY),
            input: {
              title: resource.name,
              content: resource.content,
              meta_info: {
                user_id: resource.userId,
                resource_id: resource.id,
                parent_id: resource.parentId,
                resource_tag_ids: resourceTags.map((tag) => tag.id),
                resource_tag_names: resourceTags.map((tag) => tag.name),
              },
            },
            payload: { resource_id: resource.id },
            namespaceId,
            userId,
            resourceId: resource.id,
          }),
        );
      }),
    );
  }

  async batchDeleteResources(
    userId: string,
    namespaceId: string,
    resourceIds: string[],
    tx: Transaction,
    options?: { internal?: boolean },
  ): Promise<string[]> {
    if (resourceIds.length === 0) {
      return [];
    }
    const repo = tx.entityManager.getRepository(Resource);
    const resources = await repo.find({
      where: { namespaceId, id: In(resourceIds), parentId: Not(IsNull()) },
      lock: { mode: 'pessimistic_write' },
    });
    if (!options?.internal) {
      for (const resource of resources) {
        this.assertNotReadOnly(resource.resourceType);
      }
    }
    const deleteIds = resources.map((resource) => resource.id);
    if (deleteIds.length === 0) {
      return [];
    }

    const fileIds = resources
      .map((resource) => resource.fileId)
      .filter((fileId): fileId is string => !!fileId);
    const files =
      fileIds.length > 0
        ? await tx.entityManager.find(File, {
            where: { namespaceId, id: In(fileIds) },
          })
        : [];
    const fileSizeById = new Map(
      files.map((file) => [file.id, bigintStringToNumber(file.size ?? '0')]),
    );

    await repo.softDelete({ namespaceId, id: In(deleteIds) });
    await this.updateStorageUsageByUser(
      namespaceId,
      StorageType.CONTENT,
      this.sumByUser(
        resources,
        (resource) => -1 * bigintStringToNumber(resource.contentSize),
      ),
      tx,
    );
    await this.updateStorageUsageByUser(
      namespaceId,
      StorageType.UPLOAD,
      this.sumByUser(resources, (resource) =>
        resource.fileId ? -1 * (fileSizeById.get(resource.fileId) ?? 0) : 0,
      ),
      tx,
    );
    await this.tasksService.cancelResourceTasks(namespaceId, deleteIds, tx);
    await this.emitDeleteIndexTasks(namespaceId, userId, deleteIds, tx);
    return deleteIds;
  }

  async getBatchMovableResourceIds(
    namespaceId: string,
    resourceIds: string[],
    targetId: string,
    entityManager?: EntityManager,
  ): Promise<string[]> {
    const result = await this.getBatchMoveCandidates(
      namespaceId,
      resourceIds,
      targetId,
      entityManager,
    );
    return result.moveIds;
  }

  async getBatchMoveCandidates(
    namespaceId: string,
    resourceIds: string[],
    targetId: string,
    entityManager?: EntityManager,
  ): Promise<{
    moveIds: string[];
    nameConflictIds: string[];
  }> {
    if (resourceIds.length === 0) {
      return { moveIds: [], nameConflictIds: [] };
    }
    const target = await this.getResourceMetaOrFail(
      namespaceId,
      targetId,
      entityManager,
    );
    // The target must be able to hold ordinary resources: a smart folder is
    // virtual, an rss folder holds only its own (read-only) items and an rss
    // item is a leaf. Read-only resources are never movable, so checking the
    // target against a plain folder covers every legal batch.
    this.assertContainment(target, ResourceType.FOLDER);
    const targetParents = await this.getParentResourcesOrFail(
      namespaceId,
      targetId,
      entityManager,
    );
    const targetParentIds = new Set(targetParents.map((parent) => parent.id));
    const candidates = resourceIds.filter(
      (id) => id !== targetId && !targetParentIds.has(id),
    );
    if (candidates.length === 0) {
      return { moveIds: [], nameConflictIds: [] };
    }

    const resourceMap = await this.batchGetResourceMeta(
      namespaceId,
      candidates,
      entityManager,
    );
    for (const resource of resourceMap.values()) {
      this.assertNotReadOnly(resource.resourceType);
    }
    const targetChildren = await this.getChildren(
      namespaceId,
      [targetId],
      {},
      entityManager,
    );
    const movingIds = new Set(candidates);
    const occupiedNames = new Set(
      targetChildren
        .filter((child) => !movingIds.has(child.id))
        .map((child) => child.name.toLowerCase()),
    );
    const selectedNameCounts = new Map<string, number>();
    for (const id of candidates) {
      const resource = resourceMap.get(id);
      if (!resource) {
        continue;
      }
      const key = resource.name.toLowerCase();
      selectedNameCounts.set(key, (selectedNameCounts.get(key) ?? 0) + 1);
    }
    const moveIds: string[] = [];
    const nameConflictIds: string[] = [];
    for (const id of candidates) {
      const resource = resourceMap.get(id);
      if (!resource) {
        continue;
      }
      const key = resource.name.toLowerCase();
      const hasNameConflict =
        occupiedNames.has(key) || selectedNameCounts.get(key) !== 1;
      if (hasNameConflict) {
        nameConflictIds.push(id);
      } else {
        moveIds.push(id);
      }
    }
    return { moveIds, nameConflictIds };
  }

  async batchMoveResources(
    userId: string,
    namespaceId: string,
    resourceIds: string[],
    targetId: string,
    tx: Transaction,
  ): Promise<{ movedIds: string[]; nameConflictIds: string[] }> {
    const { moveIds, nameConflictIds } = await this.getBatchMoveCandidates(
      namespaceId,
      resourceIds,
      targetId,
      tx.entityManager,
    );
    if (moveIds.length === 0) {
      return { movedIds: [], nameConflictIds };
    }
    const repo = tx.entityManager.getRepository(Resource);
    const targetUnspecifiedResources = await repo.find({
      where: {
        namespaceId,
        parentId: targetId,
        manualSortIndex: IsNull(),
      },
      lock: { mode: 'pessimistic_write' },
    });
    const resources = await repo.find({
      where: { namespaceId, id: In(moveIds) },
      lock: { mode: 'pessimistic_write' },
    });
    const latestUnspecifiedAt = targetUnspecifiedResources.reduce(
      (latest, resource) =>
        Math.max(
          latest,
          (resource.manualSortUnspecifiedAt ?? resource.updatedAt).getTime(),
        ),
      0,
    );
    const firstUnspecifiedAt = new Date(
      Math.max(Date.now(), latestUnspecifiedAt) + 1,
    );
    const unspecifiedAtById = new Map(
      moveIds.map((resourceId, index) => [
        resourceId,
        new Date(firstUnspecifiedAt.getTime() + index),
      ]),
    );
    const parameters: (string | Date | string[])[] = [targetId];
    const timestampCases = moveIds.map((resourceId) => {
      const idParameter = parameters.push(resourceId);
      const timestampParameter = parameters.push(
        unspecifiedAtById.get(resourceId)!,
      );
      return `WHEN resource.id = $${idParameter} THEN $${timestampParameter}`;
    });
    const namespaceParameter = parameters.push(namespaceId);
    const idsParameter = parameters.push(moveIds);
    await tx.entityManager.query(
      `UPDATE resources AS resource
       SET parent_id = $1,
           manual_sort_index = NULL,
           manual_sort_unspecified_at = CASE
             ${timestampCases.join('\n             ')}
             ELSE resource.manual_sort_unspecified_at
           END,
           updated_at = CURRENT_TIMESTAMP
       WHERE resource.namespace_id = $${namespaceParameter}
         AND resource.id = ANY($${idsParameter}::varchar[])`,
      parameters,
    );
    const resourcesInMoveOrder = moveIds
      .map((resourceId) =>
        resources.find((resource) => resource.id === resourceId),
      )
      .filter((resource): resource is Resource => resource !== undefined);
    resourcesInMoveOrder.forEach((resource) => {
      resource.parentId = targetId;
      resource.manualSortIndex = null;
      resource.manualSortUnspecifiedAt = unspecifiedAtById.get(resource.id)!;
    });
    await this.emitUpsertIndexTasks(
      namespaceId,
      userId,
      resourcesInMoveOrder,
      tx,
    );
    return { movedIds: moveIds, nameConflictIds };
  }

  async deleteResource(
    userId: string,
    namespaceId: string,
    resourceId: string,
    tx?: Transaction,
  ): Promise<void> {
    if (!tx) {
      return await transaction(this.dataSource.manager, (tx) =>
        this.deleteResource(userId, namespaceId, resourceId, tx),
      );
    }

    const resource = await tx.entityManager.findOne(Resource, {
      where: { namespaceId, id: resourceId },
      lock: { mode: 'pessimistic_write' },
    });
    if (!resource) {
      const message = this.i18n.t('resource.errors.resourceNotFound');
      throw new AppException(
        message,
        'RESOURCE_NOT_FOUND',
        HttpStatus.NOT_FOUND,
      );
    }

    this.assertNotReadOnly(resource.resourceType);

    await tx.entityManager.softDelete(Resource, {
      namespaceId,
      id: resourceId,
    });

    if (
      bigintStringToNumber(resource.contentSize) > 0 &&
      resource.userId &&
      !isStorageExemptResourceType(resource.resourceType)
    ) {
      await this.storageUsagesService.updateStorageUsage(
        namespaceId,
        resource.userId,
        StorageType.CONTENT,
        -bigintStringToNumber(resource.contentSize),
        tx,
      );
    }

    if (
      resource.fileId &&
      resource.userId &&
      !isStorageExemptResourceType(resource.resourceType)
    ) {
      const fileMeta = await this.filesService.headFile(resource.fileId);
      if (fileMeta && fileMeta.contentLength) {
        await this.storageUsagesService.updateStorageUsage(
          namespaceId,
          resource.userId,
          StorageType.UPLOAD,
          -fileMeta.contentLength,
          tx,
        );
      }
    }

    await this.tasksService.cancelResourceTasks(namespaceId, resourceId, tx);
    await this.wizardTaskService.emitDeleteIndexTask(
      userId,
      namespaceId,
      resourceId,
      tx,
    );
  }

  async getDeletedResources(
    namespaceId: string,
    retentionDays: number,
    options?: {
      search?: string;
      limit?: number;
      offset?: number;
    },
  ): Promise<{ items: Resource[]; total: number }> {
    const search = options?.search;
    // Omit `limit` to read every matching row. A default of 20 here capped
    // the trash listing at the first page while `total` still described the
    // whole retention window, so later pages came back empty.
    const limit = options?.limit;
    const offset = options?.offset ?? 0;

    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - retentionDays);

    const queryBuilder = this.resourceRepository
      .createQueryBuilder('resource')
      .select([
        'resource.id',
        'resource.name',
        'resource.parentId',
        'resource.resourceType',
        'resource.globalPermission',
        'resource.attrs',
        'resource.createdAt',
        'resource.updatedAt',
        'resource.deletedAt',
      ])
      .withDeleted()
      .where('resource.namespace_id = :namespaceId', { namespaceId })
      .andWhere('resource.deleted_at IS NOT NULL')
      .andWhere('resource.deleted_at >= :cutoffDate', { cutoffDate })
      .andWhere('resource.parent_id IS NOT NULL')
      .andWhere('resource.permanent_deleted_at IS NULL')
      // Items retired with their subscription are neither restorable nor
      // individually deletable, so listing them would only bury the user's own
      // deleted documents under hundreds of articles.
      .andWhere('resource.resource_type NOT IN (:...readOnlyTypes)', {
        readOnlyTypes: READ_ONLY_RESOURCE_TYPES,
      });

    if (search) {
      queryBuilder.andWhere('resource.name ILIKE :search', {
        search: `%${search}%`,
      });
    }

    const total = await queryBuilder.getCount();

    const ordered = queryBuilder.orderBy('resource.deleted_at', 'DESC');
    if (limit !== undefined) {
      ordered.skip(offset).take(limit);
    }
    const items = await ordered.getMany();

    return { items, total };
  }

  async hardDeleteResource(
    namespaceId: string,
    resourceId: string,
    tx?: Transaction,
  ): Promise<void> {
    if (!tx) {
      return await transaction(this.dataSource.manager, (tx) =>
        this.hardDeleteResource(namespaceId, resourceId, tx),
      );
    }

    const repo = tx.entityManager.getRepository(Resource);
    const resource = await repo.findOne({
      withDeleted: true,
      where: { namespaceId, id: resourceId },
    });

    if (!resource) {
      const message = this.i18n.t('resource.errors.trashItemNotFound');
      throw new AppException(
        message,
        'TRASH_ITEM_NOT_FOUND',
        HttpStatus.NOT_FOUND,
      );
    }

    if (!resource.deletedAt) {
      const message = this.i18n.t('resource.errors.trashItemNotFound');
      throw new AppException(
        message,
        'TRASH_ITEM_NOT_FOUND',
        HttpStatus.NOT_FOUND,
      );
    }

    if (!resource.parentId) {
      const message = this.i18n.t(
        'resource.errors.cannotPermanentlyDeleteRoot',
      );
      throw new AppException(
        message,
        'CANNOT_PERMANENTLY_DELETE_ROOT',
        HttpStatus.BAD_REQUEST,
      );
    }

    // Retired rss items are never listed in the trash and are not the user's to
    // delete: they are dropped with their subscription, or restored with their
    // folder.
    this.assertNotReadOnly(resource.resourceType);

    // Check if already permanently deleted
    if (resource.permanentDeletedAt) {
      const message = this.i18n.t('resource.errors.trashItemNotFound');
      throw new AppException(
        message,
        'TRASH_ITEM_NOT_FOUND',
        HttpStatus.NOT_FOUND,
      );
    }

    // Set permanent_deleted_at timestamp (children become inaccessible automatically)
    const now = new Date();
    await repo.update({ id: resourceId }, { permanentDeletedAt: now });
  }

  async hardDeleteAllTrash(
    namespaceId: string,
    resourceIds?: string[],
    tx?: Transaction,
  ): Promise<number> {
    if (!tx) {
      return await transaction(this.dataSource.manager, (tx) =>
        this.hardDeleteAllTrash(namespaceId, resourceIds, tx),
      );
    }

    const repo = tx.entityManager.getRepository(Resource);
    const now = new Date();

    // Bulk update all resources with permanent_deleted_at
    const result = await repo.update(
      {
        namespaceId,
        deletedAt: Not(IsNull()),
        parentId: Not(IsNull()),
        permanentDeletedAt: IsNull(),
        ...(resourceIds ? { id: In(resourceIds) } : {}),
      },
      { permanentDeletedAt: now },
    );

    return result.affected ?? 0;
  }

  async getDeletedResourceOrFail(
    namespaceId: string,
    resourceId: string,
  ): Promise<Resource> {
    const resource = await this.resourceRepository.findOne({
      withDeleted: true,
      where: { namespaceId, id: resourceId },
    });

    if (!resource || !resource.deletedAt || resource.permanentDeletedAt) {
      const message = this.i18n.t('resource.errors.trashItemNotFound');
      throw new AppException(
        message,
        'TRASH_ITEM_NOT_FOUND',
        HttpStatus.NOT_FOUND,
      );
    }

    return resource;
  }

  async isParentDeleted(
    namespaceId: string,
    parentId: string | null,
  ): Promise<boolean> {
    if (!parentId) {
      return false;
    }

    const parent = await this.resourceRepository.findOne({
      withDeleted: true,
      where: { namespaceId, id: parentId },
    });

    return !parent || !!parent.deletedAt;
  }

  async recalculateContentSizes(
    namespaceId?: string,
    batchSize: number = 100,
  ): Promise<{
    processed: number;
  }> {
    let processed = 0;
    while (true) {
      const resources = await this.resourceRepository.find({
        where: {
          contentSize: '0',
          content: Not(''),
          userId: Not(IsNull()),
          namespaceId,
        },
        take: batchSize,
      });
      if (resources.length === 0) {
        break;
      }
      for (const resource of resources) {
        const contentSize = Buffer.byteLength(resource.content, 'utf8');
        if (contentSize === 0) {
          return { processed };
        }
        await transaction(this.dataSource.manager, async (tx) => {
          const result = await tx.entityManager.update(
            Resource,
            { id: resource.id, contentSize: '0' },
            { contentSize: numberToBigintString(contentSize) },
          );
          if (result.affected !== 1) {
            return;
          }
          // The backfilled content_size is kept for every type; only the quota
          // charge is skipped for a storage-exempt one.
          if (isStorageExemptResourceType(resource.resourceType)) {
            return;
          }
          await this.storageUsagesService.updateStorageUsage(
            resource.namespaceId,
            resource.userId!,
            StorageType.CONTENT,
            contentSize,
            tx,
          );
        });
        processed++;
      }
    }
    return {
      processed,
    };
  }
}
