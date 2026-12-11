import { HttpStatus, Injectable } from '@nestjs/common';
import { I18nService } from 'nestjs-i18n';
import { APIKeyResourceScopeInput } from 'omniboxd/api-key/api-key.entity';
import { AppException } from 'omniboxd/common/exceptions/app.exception';
import { CreateResourceDto } from 'omniboxd/namespace-resources/dto/create-resource.dto';
import { OpenCreateResourceRequestDto } from 'omniboxd/namespace-resources/dto/open-create-resource-request.dto';
import { OpenListResourcesResponseDto } from 'omniboxd/namespace-resources/dto/open-list-resources-response.dto';
import { OpenResourceDto } from 'omniboxd/namespace-resources/dto/open-resource.dto';
import { OpenUpdateResourceRequestDto } from 'omniboxd/namespace-resources/dto/open-update-resource-request.dto';
import { ResourceDto } from 'omniboxd/namespace-resources/dto/resource.dto';
import { UpdateResourceDto } from 'omniboxd/namespace-resources/dto/update-resource.dto';
import { NamespaceResourcesService } from 'omniboxd/namespace-resources/namespace-resources.service';
import { withoutClientOrigin } from 'omniboxd/namespace-resources/resource-attrs';
import { PermissionsService } from 'omniboxd/permissions/permissions.service';
import {
  comparePermission,
  ResourcePermission,
} from 'omniboxd/permissions/resource-permission.enum';
import { ResourceMetaDto } from 'omniboxd/resources/dto/resource-meta.dto';
import { ResourceType } from 'omniboxd/resources/entities/resource.entity';
import { ResourcesService } from 'omniboxd/resources/resources.service';
import { TagService } from 'omniboxd/tag/tag.service';
import { WizardTaskService } from 'omniboxd/tasks/wizard-task.service';
import { isEmpty } from 'omniboxd/utils/is-empty';
import { parseHashtags } from 'omniboxd/utils/parse-hashtags';

import { ResourceSummaryDto } from './dto/resource-summary.dto';

@Injectable()
export class OpenResourcesService {
  constructor(
    private readonly namespaceResourcesService: NamespaceResourcesService,
    private readonly resourcesService: ResourcesService,
    private readonly permissionsService: PermissionsService,
    private readonly tagService: TagService,
    private readonly wizardTaskService: WizardTaskService,
    private readonly i18n: I18nService,
  ) {}

  async listResources(
    namespaceId: string,
    rootResourceId: APIKeyResourceScopeInput,
    userId: string,
    options?: {
      parentId?: string;
      limit?: number;
      offset?: number;
      summary?: boolean;
    },
  ): Promise<OpenListResourcesResponseDto> {
    if (typeof rootResourceId !== 'string' && !options?.parentId) {
      const ids = await this.filterResourceScope(
        namespaceId,
        rootResourceId,
        userId,
        rootResourceId.rootIds,
      );
      const roots = await Promise.all(
        ids.map(async (id) => {
          const resource = await this.resourcesService.getResourceOrFail(
            namespaceId,
            id,
          );
          const children =
            await this.namespaceResourcesService.listChildrenWithTotal(
              namespaceId,
              id,
              userId,
              { limit: 1, offset: 0 },
            );
          const summary = ResourceSummaryDto.fromEntity(
            resource,
            children.total > 0,
          );
          summary.name = this.i18n.t(
            id === rootResourceId.rootIds[0]
              ? 'apikey.personal'
              : 'apikey.team',
          );
          return summary;
        }),
      );
      const offset = Math.max(0, options?.offset ?? 0);
      return {
        resources: roots.slice(
          offset,
          offset + Math.max(1, options?.limit ?? roots.length),
        ),
        total: roots.length,
      };
    }
    const resourceId = await this.resolveResourceId(
      namespaceId,
      rootResourceId,
      options?.parentId,
      userId,
    );
    return await this.namespaceResourcesService.listChildrenWithTotal(
      namespaceId,
      resourceId,
      userId,
      {
        limit: options?.limit,
        offset: options?.offset,
        summary: options?.summary,
      },
    );
  }

  async createResource(
    namespaceId: string,
    rootResourceId: APIKeyResourceScopeInput,
    userId: string,
    data: OpenCreateResourceRequestDto,
    allowContentTags = false,
  ): Promise<{ id: string; name: string }> {
    const resourceType = data.resourceType ?? ResourceType.DOC;

    if (resourceType === ResourceType.DOC && !data.content) {
      const message = this.i18n.t('resource.errors.contentRequired');
      throw new AppException(
        message,
        'CONTENT_REQUIRED',
        HttpStatus.BAD_REQUEST,
      );
    }

    if (resourceType === ResourceType.FOLDER && !data.name?.trim()) {
      const message = this.i18n.t('resource.errors.nameRequired');
      throw new AppException(message, 'NAME_REQUIRED', HttpStatus.BAD_REQUEST);
    }

    if (resourceType === ResourceType.FOLDER && data.content !== undefined) {
      const message = this.i18n.t('resource.errors.contentNotAllowedForFolder');
      throw new AppException(
        message,
        'CONTENT_NOT_ALLOWED_FOR_FOLDER',
        HttpStatus.BAD_REQUEST,
      );
    }

    const parentId = await this.resolveResourceId(
      namespaceId,
      rootResourceId,
      data.parentId,
      userId,
    );

    const parseContentTags =
      resourceType === ResourceType.DOC &&
      allowContentTags &&
      !data.skipParsingTagsFromContent;
    let tagIds = await this.resolveTagNames(namespaceId, data.tagNames);
    if (parseContentTags) {
      const hashtagNames = parseHashtags(data.content || '');
      if (hashtagNames.length > 0) {
        const hashtagIds = await this.tagService.getOrCreateTagsByNames(
          namespaceId,
          hashtagNames,
        );
        tagIds = Array.from(new Set([...(tagIds || []), ...hashtagIds]));
      }
    }

    const createResourceDto = {
      name: data.name || '',
      content: data.content,
      tag_ids: tagIds,
      attrs: withoutClientOrigin(data.attrs || {}),
      resourceType,
      parentId,
    } as CreateResourceDto;

    const newResource = await this.namespaceResourcesService.create(
      userId,
      namespaceId,
      createResourceDto,
    );

    if (
      resourceType === ResourceType.DOC &&
      !isEmpty(newResource.content?.trim())
    ) {
      if (isEmpty(newResource.name?.trim())) {
        await this.wizardTaskService.emitGenerateTitleTask(
          userId,
          namespaceId,
          { resource_id: newResource.id },
          { content: data.content || '' },
        );
      }
      if (parseContentTags && isEmpty(newResource.tagIds)) {
        await this.wizardTaskService.emitExtractTagsTask(
          userId,
          newResource.id,
          namespaceId,
          newResource.content,
        );
      }
    }

    return { id: newResource.id, name: newResource.name };
  }

  async uploadFile(
    namespaceId: string,
    rootResourceId: APIKeyResourceScopeInput,
    userId: string,
    file: Express.Multer.File | undefined,
    parsedContent?: string,
    parentId?: string,
  ): Promise<{ id: string; name: string }> {
    if (!file) {
      const message = this.i18n.t('resource.errors.fileRequired');
      throw new AppException(message, 'FILE_REQUIRED', HttpStatus.BAD_REQUEST);
    }

    const destination = await this.resolveResourceId(
      namespaceId,
      rootResourceId,
      parentId,
      userId,
      ResourcePermission.CAN_EDIT,
    );
    const newResource = await this.namespaceResourcesService.uploadFile(
      userId,
      namespaceId,
      file,
      destination,
      'open_api',
      parsedContent,
    );
    return { id: newResource.id, name: newResource.name };
  }

  async getResource(
    namespaceId: string,
    rootResourceId: APIKeyResourceScopeInput,
    userId: string,
    resourceId: string,
    contentPagination: { offset: number; limit: number },
  ): Promise<OpenResourceDto> {
    await this.resolveResourceId(
      namespaceId,
      rootResourceId,
      resourceId,
      userId,
    );
    const resource = await this.namespaceResourcesService.getResource({
      namespaceId,
      resourceId,
      userId,
    });
    return OpenResourceDto.fromResourceDto(resource, contentPagination);
  }

  async updateResource(
    namespaceId: string,
    rootResourceId: APIKeyResourceScopeInput,
    userId: string,
    resourceId: string,
    data: OpenUpdateResourceRequestDto,
  ): Promise<ResourceDto> {
    await this.resolveResourceId(
      namespaceId,
      rootResourceId,
      resourceId,
      userId,
      ResourcePermission.CAN_EDIT,
    );
    if (data.parentId) {
      await this.resolveResourceId(
        namespaceId,
        rootResourceId,
        data.parentId,
        userId,
        ResourcePermission.CAN_EDIT,
      );
    }

    const updateData: UpdateResourceDto = {
      name: data.name,
      parentId: data.parentId,
      tag_ids: await this.resolveTagNames(namespaceId, data.tagNames),
      content: data.content,
      attrs: data.attrs,
    };

    await this.namespaceResourcesService.update(
      namespaceId,
      userId,
      resourceId,
      updateData,
      { preserveAttrsOrigin: true },
    );
    return await this.namespaceResourcesService.getResource({
      namespaceId,
      resourceId,
      userId,
    });
  }

  async deleteResource(
    namespaceId: string,
    rootResourceId: APIKeyResourceScopeInput,
    userId: string,
    resourceId: string,
  ): Promise<void> {
    await this.resolveResourceId(
      namespaceId,
      rootResourceId,
      resourceId,
      userId,
      ResourcePermission.CAN_EDIT,
    );
    await this.namespaceResourcesService.delete(
      userId,
      namespaceId,
      resourceId,
    );
  }

  async resolveResourceId(
    namespaceId: string,
    rootResourceId: APIKeyResourceScopeInput,
    resourceId: string | undefined,
    userId: string,
    requiredPermission: ResourcePermission = ResourcePermission.CAN_VIEW,
  ): Promise<string> {
    const effectiveResourceId =
      resourceId ||
      (typeof rootResourceId === 'string'
        ? rootResourceId
        : rootResourceId.defaultResourceId);
    const resourceMetaMap = await this.resourcesService.batchGetParentResources(
      namespaceId,
      [effectiveResourceId],
    );
    const resource = resourceMetaMap.get(effectiveResourceId);
    if (!resource) {
      const message = this.i18n.t('resource.errors.resourceNotFound');
      throw new AppException(
        message,
        'RESOURCE_NOT_FOUND',
        HttpStatus.NOT_FOUND,
      );
    }

    if (!this.isResourceInScope(resourceMetaMap, rootResourceId, resource)) {
      const message = this.i18n.t('auth.errors.notAuthorized');
      throw new AppException(message, 'NOT_AUTHORIZED', HttpStatus.FORBIDDEN);
    }

    const permissionMap = await this.permissionsService.getCurrentPermissions(
      userId,
      namespaceId,
      [...resourceMetaMap.values()],
    );
    const permission = permissionMap.get(effectiveResourceId);
    if (!permission || comparePermission(permission, requiredPermission) < 0) {
      const message = this.i18n.t('auth.errors.notAuthorized');
      throw new AppException(message, 'NOT_AUTHORIZED', HttpStatus.FORBIDDEN);
    }

    return effectiveResourceId;
  }

  async filterResourceScope(
    namespaceId: string,
    rootResourceId: APIKeyResourceScopeInput,
    userId: string,
    resourceIds: string[],
    requiredPermission: ResourcePermission = ResourcePermission.CAN_VIEW,
  ): Promise<string[]> {
    if (resourceIds.length === 0) {
      return [];
    }

    const uniqueResourceIds = Array.from(new Set(resourceIds));
    const resourceMetaMap = await this.resourcesService.batchGetParentResources(
      namespaceId,
      uniqueResourceIds,
    );

    const resources = [...resourceMetaMap.values()];
    const permissionMap = await this.permissionsService.getCurrentPermissions(
      userId,
      namespaceId,
      resources,
    );

    return uniqueResourceIds.filter((resourceId) => {
      const resource = resourceMetaMap.get(resourceId);
      if (!resource) {
        return false;
      }
      const permission = permissionMap.get(resourceId);
      return (
        this.isResourceInScope(resourceMetaMap, rootResourceId, resource) &&
        !!permission &&
        comparePermission(permission, requiredPermission) >= 0
      );
    });
  }

  async addResourceTag(
    namespaceId: string,
    userId: string,
    rootResourceId: APIKeyResourceScopeInput,
    resourceId: string,
    tagName: string,
  ): Promise<ResourceDto> {
    await this.resolveResourceId(
      namespaceId,
      rootResourceId,
      resourceId,
      userId,
      ResourcePermission.CAN_EDIT,
    );
    const resource = await this.resourcesService.getResourceOrFail(
      namespaceId,
      resourceId,
    );
    const tag = await this.tagService.getOrCreateTagByName(
      namespaceId,
      tagName,
    );
    const nextTagIds = Array.from(
      new Set([...(resource.tagIds ?? []), tag.id]),
    );

    await this.namespaceResourcesService.update(
      namespaceId,
      userId,
      resourceId,
      {
        tag_ids: nextTagIds,
      },
    );
    return await this.namespaceResourcesService.getResource({
      namespaceId,
      resourceId,
      userId,
    });
  }

  async removeResourceTag(
    namespaceId: string,
    userId: string,
    rootResourceId: APIKeyResourceScopeInput,
    resourceId: string,
    tagId: string,
  ): Promise<ResourceDto> {
    await this.resolveResourceId(
      namespaceId,
      rootResourceId,
      resourceId,
      userId,
      ResourcePermission.CAN_EDIT,
    );
    const resource = await this.resourcesService.getResourceOrFail(
      namespaceId,
      resourceId,
    );
    const nextTagIds = (resource.tagIds ?? []).filter((id) => id !== tagId);

    await this.namespaceResourcesService.update(
      namespaceId,
      userId,
      resourceId,
      {
        tag_ids: nextTagIds,
      },
    );
    return await this.namespaceResourcesService.getResource({
      namespaceId,
      resourceId,
      userId,
    });
  }

  private isResourceInScope(
    resourceMetaMap: Map<string, ResourceMetaDto>,
    rootResourceId: APIKeyResourceScopeInput,
    resource: ResourceMetaDto,
  ): boolean {
    const rootIds =
      typeof rootResourceId === 'string'
        ? [rootResourceId]
        : rootResourceId.rootIds;
    let current: ResourceMetaDto | undefined = resource;
    while (current) {
      if (rootIds.includes(current.id)) {
        return true;
      }
      if (!current.parentId) {
        return false;
      }
      current = resourceMetaMap.get(current.parentId);
    }
    return false;
  }

  private async resolveTagNames(
    namespaceId: string,
    tagNames?: string[],
  ): Promise<string[] | undefined> {
    if (tagNames === undefined) {
      return undefined;
    }
    if (tagNames.length === 0) {
      return [];
    }
    return await this.tagService.getOrCreateTagsByNames(namespaceId, tagNames);
  }
}
