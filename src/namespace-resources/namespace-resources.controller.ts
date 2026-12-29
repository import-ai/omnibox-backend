import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpStatus,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { I18n, I18nContext } from 'nestjs-i18n';
import { AppException } from 'omniboxd/common/exceptions/app.exception';
import { UserId } from 'omniboxd/decorators/user-id.decorator';
import { CreateResourceDto } from 'omniboxd/namespace-resources/dto/create-resource.dto';
import { UpdateResourceDto } from 'omniboxd/namespace-resources/dto/update-resource.dto';
import { NamespaceResourcesService } from 'omniboxd/namespace-resources/namespace-resources.service';
import { withoutClientOrigin } from 'omniboxd/namespace-resources/resource-attrs';
import { ResourceRetryService } from 'omniboxd/namespace-resources/resource-retry.service';
import { ResourceSortingService } from 'omniboxd/namespace-resources/resource-sorting.service';
import { CheckNamespaceReadonly } from 'omniboxd/namespaces/decorators/check-storage-quota.decorator';
import { PermissionsService } from 'omniboxd/permissions/permissions.service';
import { ResourcePermission } from 'omniboxd/permissions/resource-permission.enum';
import { ResourceMetaDto } from 'omniboxd/resources/dto/resource-meta.dto';
import { ResourceSortRequestDto } from 'omniboxd/resources/dto/resource-sort-request.dto';
import { ResourceType } from 'omniboxd/resources/entities/resource.entity';
import { Transaction } from 'omniboxd/utils/transaction-utils';

import { AttachmentImportsService } from './attachment-imports.service';
import {
  BatchCreateFolderDto,
  BatchMoveResourcesDto,
  BatchResourceIdsDto,
} from './dto/batch-resource-actions.dto';
import {
  InitializeManualSortRequestDto,
  UpdateManualSortRequestDto,
} from './dto/manual-resource-sort.dto';
import {
  CreateWithImagesRequestDto,
  PrepareAttachmentImportsRequestDto,
} from './dto/prepare-attachment-imports.dto';
import { ResourceSummaryDto } from './dto/resource-summary.dto';
import { RetryResourceReqDto } from './dto/retry-resource.dto';
import { TrashListResponseDto } from './dto/trash-list-response.dto';

@Controller('api/v1/namespaces/:namespaceId/resources')
export class NamespaceResourcesController {
  constructor(
    private readonly namespaceResourcesService: NamespaceResourcesService,
    private readonly resourceSortingService: ResourceSortingService,
    private readonly permissionsService: PermissionsService,
    private readonly resourceRetryService: ResourceRetryService,
    private readonly imageImports: AttachmentImportsService,
  ) {}

  @Get()
  async findById(
    @UserId() userId: string,
    @Param('namespaceId') namespaceId: string,
    @Query('id') id: string,
  ) {
    if (!id) {
      return [];
    }
    const ids = id.split(',');
    if (ids.length <= 0) {
      return [];
    }
    const resources = await this.namespaceResourcesService.findByIds(
      namespaceId,
      userId,
      ids,
    );
    return Promise.all(
      resources.map((resource) =>
        this.namespaceResourcesService
          .hasChildren(userId, namespaceId, resource.id)
          .then((hasChildren) =>
            Promise.resolve({
              ...resource,
              hasChildren,
            }),
          ),
      ),
    );
  }

  @Post()
  @CheckNamespaceReadonly()
  async create(
    @UserId() userId: string,
    @Param('namespaceId') namespaceId: string,
    @Body() data: CreateResourceDto,
  ) {
    const newResource = await this.namespaceResourcesService.create(
      userId,
      namespaceId,
      { ...data, attrs: withoutClientOrigin(data.attrs) },
    );
    return await this.namespaceResourcesService.getResource({
      namespaceId,
      resourceId: newResource.id,
      userId,
    });
  }

  @Post(':resourceId/duplicate')
  @CheckNamespaceReadonly()
  async duplicate(
    @UserId() userId: string,
    @Param('namespaceId') namespaceId: string,
    @Param('resourceId') resourceId: string,
  ) {
    const newResource = await this.namespaceResourcesService.duplicate(
      userId,
      namespaceId,
      resourceId,
    );
    return await this.namespaceResourcesService.getResource({
      namespaceId,
      userId,
      resourceId: newResource.id,
    });
  }

  @Post(':resourceId/retry')
  @CheckNamespaceReadonly()
  async retry(
    @UserId() userId: string,
    @Param('namespaceId') namespaceId: string,
    @Param('resourceId') resourceId: string,
    @Body() body?: RetryResourceReqDto,
  ) {
    if (body?.preCheck)
      return this.resourceRetryService.retry(
        namespaceId,
        userId,
        resourceId,
        true,
      );
    return await this.resourceRetryService.retry(
      namespaceId,
      userId,
      resourceId,
    );
  }

  @Get('query')
  async query(
    @UserId() userId: string,
    @Param('namespaceId') namespaceId: string,
    @Query('parentId') parentId: string,
    @Query('tags') tags: string,
    @Query() sortRequest: ResourceSortRequestDto,
  ) {
    return await this.namespaceResourcesService.query(
      namespaceId,
      parentId,
      userId,
      tags,
      sortRequest,
    );
  }

  @Get(':resourceId/children')
  async listChildren(
    @UserId() userId: string,
    @Param('namespaceId') namespaceId: string,
    @Param('resourceId') resourceId: string,
    @Query('limit', new ParseIntPipe({ optional: true })) limit?: number,
    @Query('offset', new ParseIntPipe({ optional: true })) offset?: number,
    @Query('summary') summary?: string,
    @Query() sortRequest?: ResourceSortRequestDto,
    @Headers('x-timezone') timeZone?: string,
  ): Promise<ResourceSummaryDto[]> {
    return this.namespaceResourcesService.listChildren(
      namespaceId,
      resourceId,
      userId,
      {
        summary: summary === 'true',
        limit,
        offset,
        timeZone,
        ...sortRequest,
      },
    );
  }

  @Post(':rootResourceId/manual-sort')
  @CheckNamespaceReadonly()
  async initializeManualSort(
    @UserId() userId: string,
    @Param('namespaceId') namespaceId: string,
    @Param('rootResourceId') rootResourceId: string,
    @Body() request: InitializeManualSortRequestDto,
  ) {
    return await this.resourceSortingService.initialize(
      userId,
      namespaceId,
      rootResourceId,
      request,
    );
  }

  @Put('manual-sort')
  @CheckNamespaceReadonly()
  async updateManualSort(
    @UserId() userId: string,
    @Param('namespaceId') namespaceId: string,
    @Body() request: UpdateManualSortRequestDto,
  ): Promise<void> {
    await this.resourceSortingService.update(userId, namespaceId, request);
  }

  @Post(':resourceId/move/:targetId')
  @CheckNamespaceReadonly()
  async move(
    @UserId() userId: string,
    @Param('namespaceId') namespaceId: string,
    @Param('resourceId') resourceId: string,
    @Param('targetId') targetId: string,
  ) {
    return await this.namespaceResourcesService.move(
      namespaceId,
      resourceId,
      userId,
      targetId,
    );
  }

  @Get('search')
  async search(
    @UserId() userId: string,
    @Param('namespaceId') namespaceId: string,
    @Query('exclude_resource_id') excludeResourceId: string | undefined,
    @Query('name') name: string | undefined,
  ): Promise<ResourceMetaDto[]> {
    return await this.namespaceResourcesService.search({
      namespaceId,
      excludeResourceId,
      name,
      userId,
    });
  }

  @Get('recent')
  async recent(
    @UserId() userId: string,
    @Param('namespaceId') namespaceId: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('summary') summary?: string,
  ): Promise<ResourceSummaryDto[]> {
    const take = Number.isFinite(Number(limit)) ? Number(limit) : 10;
    const skip = Number.isFinite(Number(offset)) ? Number(offset) : 0;
    return await this.namespaceResourcesService.recent(
      namespaceId,
      userId,
      take,
      skip,
      { summary: summary === 'true' },
    );
  }

  @Post('batch-trash/check')
  async checkBatchMoveToTrash(
    @UserId() userId: string,
    @Param('namespaceId') namespaceId: string,
    @Body() data: BatchResourceIdsDto,
  ) {
    await this.namespaceResourcesService.assertCanBatchMoveToTrash(
      userId,
      namespaceId,
      data.resourceIds,
    );
  }

  @Post('batch-trash')
  async batchMoveToTrash(
    @UserId() userId: string,
    @Param('namespaceId') namespaceId: string,
    @Body() data: BatchResourceIdsDto,
  ): Promise<{
    successIds: string[];
    failedIds: string[];
  }> {
    return await this.namespaceResourcesService.batchMoveToTrash(
      userId,
      namespaceId,
      data.resourceIds,
    );
  }

  @Post('batch-move')
  @CheckNamespaceReadonly()
  async batchMove(
    @UserId() userId: string,
    @Param('namespaceId') namespaceId: string,
    @Body() data: BatchMoveResourcesDto,
  ): Promise<{
    successIds: string[];
    failedIds: string[];
    nameConflictIds: string[];
  }> {
    return await this.namespaceResourcesService.batchMove(
      userId,
      namespaceId,
      data.resourceIds,
      data.targetId,
    );
  }

  @Post('batch-folder')
  @CheckNamespaceReadonly()
  async batchCreateFolder(
    @UserId() userId: string,
    @Param('namespaceId') namespaceId: string,
    @Body() data: BatchCreateFolderDto,
  ) {
    const folder = await this.namespaceResourcesService.batchCreateFolder(
      userId,
      namespaceId,
      data,
    );
    if (!folder.resource) {
      return {
        successIds: folder.successIds,
        failedIds: folder.failedIds,
        nameConflictIds: folder.nameConflictIds,
      };
    }
    const resource = await this.namespaceResourcesService.getResource({
      namespaceId,
      userId,
      resourceId: folder.resource.id,
    });
    return {
      ...resource,
      successIds: folder.successIds,
      failedIds: folder.failedIds,
      nameConflictIds: folder.nameConflictIds,
    };
  }

  // Trash routes must be defined before :resourceId routes to avoid
  // 'trash' being matched as a resourceId parameter
  @Get('trash')
  async listTrash(
    @UserId() userId: string,
    @Param('namespaceId') namespaceId: string,
    @Query('search') search?: string,
    @Query('limit', new ParseIntPipe({ optional: true })) limit?: number,
    @Query('offset', new ParseIntPipe({ optional: true })) offset?: number,
  ): Promise<TrashListResponseDto> {
    return await this.namespaceResourcesService.listTrash(namespaceId, userId, {
      search,
      limit,
      offset,
    });
  }

  @Delete('trash')
  async emptyTrash(
    @UserId() userId: string,
    @Param('namespaceId') namespaceId: string,
  ): Promise<{ deleted_count: number }> {
    return await this.namespaceResourcesService.emptyTrash(userId, namespaceId);
  }

  @Delete('trash/:resourceId')
  async permanentlyDelete(
    @UserId() userId: string,
    @Param('namespaceId') namespaceId: string,
    @Param('resourceId') resourceId: string,
  ): Promise<void> {
    await this.namespaceResourcesService.permanentlyDeleteResource(
      userId,
      namespaceId,
      resourceId,
    );
  }

  @Get(':resourceId')
  async get(
    @UserId() userId: string,
    @Param('namespaceId') namespaceId: string,
    @Param('resourceId') resourceId: string,
  ) {
    return await this.namespaceResourcesService.getResource({
      namespaceId,
      resourceId,
      userId,
    });
  }

  @Get(':resourceId/revisions')
  async listRevisions(
    @UserId() userId: string,
    @Param('namespaceId') namespaceId: string,
    @Param('resourceId') resourceId: string,
  ) {
    return await this.namespaceResourcesService.listRevisions(
      namespaceId,
      resourceId,
      userId,
    );
  }

  @Get(':resourceId/revisions/:revisionId')
  async getRevision(
    @UserId() userId: string,
    @Param('namespaceId') namespaceId: string,
    @Param('resourceId') resourceId: string,
    @Param('revisionId') revisionId: string,
  ) {
    return await this.namespaceResourcesService.getRevision(
      namespaceId,
      resourceId,
      revisionId,
      userId,
    );
  }

  @Post(':resourceId/revisions/:revisionId/restore')
  @CheckNamespaceReadonly()
  async restoreRevision(
    @UserId() userId: string,
    @Param('namespaceId') namespaceId: string,
    @Param('resourceId') resourceId: string,
    @Param('revisionId') revisionId: string,
  ) {
    await this.namespaceResourcesService.restoreRevision(
      namespaceId,
      resourceId,
      revisionId,
      userId,
    );
    return await this.namespaceResourcesService.getResource({
      namespaceId,
      resourceId,
      userId,
    });
  }

  @Get(':resourceId/file')
  async getResourceFile(
    @UserId() userId: string,
    @Param('namespaceId') namespaceId: string,
    @Param('resourceId') resourceId: string,
  ) {
    return await this.namespaceResourcesService.getResourceFileForUser(
      userId,
      namespaceId,
      resourceId,
    );
  }

  @Post(':resourceId/attachment-imports/prepare')
  @CheckNamespaceReadonly()
  prepareImages(
    @UserId() userId: string,
    @Param('namespaceId') namespaceId: string,
    @Param('resourceId') resourceId: string,
    @Body() data: PrepareAttachmentImportsRequestDto,
  ) {
    return this.imageImports.prepare({ userId, namespaceId, resourceId }, data);
  }

  @Post(':parentId/draft-images/prepare')
  @CheckNamespaceReadonly()
  prepareDraftImages(
    @UserId() userId: string,
    @Param('namespaceId') namespaceId: string,
    @Param('parentId') parentId: string,
    @Body() data: PrepareAttachmentImportsRequestDto,
  ) {
    return this.imageImports.prepare(
      { userId, namespaceId, resourceId: parentId },
      data,
      true,
    );
  }

  @Post(':parentId/draft-images/create')
  @CheckNamespaceReadonly()
  async createWithImages(
    @UserId() userId: string,
    @Param('namespaceId') namespaceId: string,
    @Param('parentId') parentId: string,
    @Body() data: CreateWithImagesRequestDto,
  ) {
    const resourceId = await this.imageImports.save(
      { userId, namespaceId, resourceId: parentId },
      data,
      async (tx) => {
        const created = await this.namespaceResourcesService.create(
          userId,
          namespaceId,
          {
            name: data.name,
            content: data.content,
            parentId,
            resourceType: ResourceType.DOC,
          },
          tx,
        );
        return created.id;
      },
    );
    return this.namespaceResourcesService.getResource({
      namespaceId,
      userId,
      resourceId,
    });
  }

  @Patch(':resourceId')
  @CheckNamespaceReadonly()
  async update(
    @UserId() userId: string,
    @Param('namespaceId') namespaceId: string,
    @Param('resourceId') resourceId: string,
    @Body() data: UpdateResourceDto,
    @I18n() i18n: I18nContext,
  ) {
    const hasPermission = await this.permissionsService.userHasPermission(
      namespaceId,
      resourceId,
      userId,
      ResourcePermission.CAN_EDIT,
    );
    if (!hasPermission) {
      const message = i18n.t('auth.errors.notAuthorized');
      throw new AppException(message, 'NOT_AUTHORIZED', HttpStatus.FORBIDDEN);
    }
    const save = (tx?: Transaction) =>
      this.namespaceResourcesService.update(
        namespaceId,
        userId,
        resourceId,
        data,
        { preserveAttrsOrigin: true, tx },
      );
    if (data.attachmentImportIds) {
      await this.imageImports.save(
        { userId, namespaceId, resourceId },
        data,
        async (tx) => {
          await save(tx);
          return resourceId;
        },
      );
    } else {
      await save();
    }
    return await this.namespaceResourcesService.getResource({
      namespaceId,
      resourceId,
      userId,
    });
  }

  @Delete(':resourceId')
  async delete(
    @UserId() userId: string,
    @Param('namespaceId') namespaceId: string,
    @Param('resourceId') resourceId: string,
    @I18n() i18n: I18nContext,
  ) {
    const hasPermission = await this.permissionsService.userHasPermission(
      namespaceId,
      resourceId,
      userId,
      ResourcePermission.CAN_EDIT,
    );
    if (!hasPermission) {
      const message = i18n.t('auth.errors.notAuthorized');
      throw new AppException(message, 'NOT_AUTHORIZED', HttpStatus.FORBIDDEN);
    }
    return await this.namespaceResourcesService.delete(
      userId,
      namespaceId,
      resourceId,
    );
  }

  @Post(':resourceId/restore')
  @CheckNamespaceReadonly()
  async restore(
    @UserId() userId: string,
    @Param('namespaceId') namespaceId: string,
    @Param('resourceId') resourceId: string,
  ) {
    await this.namespaceResourcesService.restore(
      userId,
      namespaceId,
      resourceId,
    );
    const resource = await this.namespaceResourcesService.getResource({
      namespaceId,
      resourceId,
      userId,
    });
    const hasChildren = await this.namespaceResourcesService.hasChildren(
      userId,
      namespaceId,
      resourceId,
    );
    return {
      ...resource,
      hasChildren,
    };
  }
}
