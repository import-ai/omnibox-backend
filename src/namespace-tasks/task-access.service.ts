import { HttpStatus, Injectable } from '@nestjs/common';
import { I18nService } from 'nestjs-i18n';
import { AppException } from 'omniboxd/common/exceptions/app.exception';
import { NamespaceRole } from 'omniboxd/namespaces/entities/namespace-member.entity';
import { PermissionsService } from 'omniboxd/permissions/permissions.service';
import { ResourcePermission } from 'omniboxd/permissions/resource-permission.enum';
import { ResourcesService } from 'omniboxd/resources/resources.service';
import { Task } from 'omniboxd/tasks/tasks.entity';
import { TasksService } from 'omniboxd/tasks/tasks.service';

@Injectable()
export class TaskAccessService {
  constructor(
    private readonly permissionsService: PermissionsService,
    private readonly resourcesService: ResourcesService,
    private readonly tasksService: TasksService,
    private readonly i18n: I18nService,
  ) {}

  async getMemberRoleOrFail(
    namespaceId: string,
    userId: string,
  ): Promise<NamespaceRole> {
    const role = await this.permissionsService.getMemberRole(
      namespaceId,
      userId,
    );
    if (!role) {
      throw this.notAuthorized();
    }
    return role;
  }

  async getAuthorizedTask(
    namespaceId: string,
    userId: string,
    taskId: string,
    requiredPermission: ResourcePermission,
  ): Promise<Task> {
    await this.getMemberRoleOrFail(namespaceId, userId);
    const task = await this.tasksService.getInNamespace(namespaceId, taskId);

    const payloadResourceId =
      typeof task.payload?.resource_id === 'string' &&
      task.payload.resource_id !== ''
        ? task.payload.resource_id
        : null;
    const targetResourceId = task.resourceId || payloadResourceId;

    if (targetResourceId) {
      const parents = await this.resourcesService.getParentResources(
        namespaceId,
        targetResourceId,
      );
      if (parents.length > 0 && parents[parents.length - 1].parentId == null) {
        const allowed = await this.permissionsService.userHasPermission(
          namespaceId,
          targetResourceId,
          userId,
          requiredPermission,
          parents,
        );
        if (!allowed) {
          throw this.notAuthorized();
        }
        return task;
      }
    }

    if (task.userId !== userId) {
      throw this.notAuthorized();
    }
    return task;
  }

  async resolveTaskResourcePermissions(
    namespaceId: string,
    userId: string,
    resourceIds: string[],
  ): Promise<{
    liveResourceIds: Set<string>;
    permissions: Map<string, ResourcePermission>;
  }> {
    if (resourceIds.length === 0) {
      return { liveResourceIds: new Set(), permissions: new Map() };
    }

    const resourceMap = await this.resourcesService.batchGetParentResources(
      namespaceId,
      [...resourceIds],
    );
    if (resourceMap.size === 0) {
      return { liveResourceIds: new Set(), permissions: new Map() };
    }

    const liveResourceIds = new Set<string>();
    for (const id of resourceIds) {
      let current = resourceMap.get(id);
      const visited = new Set<string>();
      while (current) {
        if (visited.has(current.id)) {
          break;
        }
        visited.add(current.id);
        if (current.parentId == null) {
          liveResourceIds.add(id);
          break;
        }
        current = resourceMap.get(current.parentId);
      }
    }

    if (liveResourceIds.size === 0) {
      return { liveResourceIds, permissions: new Map() };
    }

    const permissions = await this.permissionsService.getCurrentPermissions(
      userId,
      namespaceId,
      [...resourceMap.values()],
    );
    return { liveResourceIds, permissions };
  }

  private notAuthorized(): AppException {
    return new AppException(
      this.i18n.t('auth.errors.notAuthorized'),
      'NOT_AUTHORIZED',
      HttpStatus.FORBIDDEN,
    );
  }
}
