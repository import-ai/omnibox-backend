import { HttpStatus, Injectable } from '@nestjs/common';
import { I18nService } from 'nestjs-i18n';
import { AppException } from 'omniboxd/common/exceptions/app.exception';
import { TaskAccessService } from 'omniboxd/namespace-tasks/task-access.service';
import { NamespaceRole } from 'omniboxd/namespaces/entities/namespace-member.entity';
import {
  comparePermission,
  ResourcePermission,
} from 'omniboxd/permissions/resource-permission.enum';
import { TaskMetaDto } from 'omniboxd/tasks/dto/task.dto';
import { TaskStatus } from 'omniboxd/tasks/tasks.entity';
import {
  RETRYABLE_TASK_STATUSES,
  TasksService,
} from 'omniboxd/tasks/tasks.service';

@Injectable()
export class NamespaceTasksService {
  constructor(
    private readonly tasksService: TasksService,
    private readonly taskAccessService: TaskAccessService,
    private readonly i18n: I18nService,
  ) {}

  async list(
    namespaceId: string,
    currentUserId: string,
    offset: number,
    limit: number,
    userId?: string,
  ): Promise<{ tasks: TaskMetaDto[]; total: number }> {
    const role = await this.taskAccessService.getMemberRoleOrFail(
      namespaceId,
      currentUserId,
    );
    let effectiveUserId = userId;
    if (role === NamespaceRole.MEMBER) {
      if (userId && userId !== currentUserId) {
        throw new AppException(
          this.i18n.t('auth.errors.notAuthorized'),
          'NOT_AUTHORIZED',
          HttpStatus.FORBIDDEN,
        );
      }
      effectiveUserId = currentUserId;
    }

    const { tasks, total } = await this.tasksService.list(
      namespaceId,
      offset,
      limit,
      effectiveUserId,
    );

    const resourceIds = [
      ...new Set(
        tasks
          .map((task) => task.resource_id)
          .filter((id): id is string => !!id),
      ),
    ];

    const { liveResourceIds, permissions } =
      await this.taskAccessService.resolveTaskResourcePermissions(
        namespaceId,
        currentUserId,
        resourceIds,
      );

    const resultTasks: TaskMetaDto[] = [];
    for (const task of tasks) {
      const hasLiveResource =
        !!task.resource_id && liveResourceIds.has(task.resource_id);
      if (hasLiveResource) {
        const perm =
          permissions.get(task.resource_id!) ?? ResourcePermission.NO_ACCESS;
        const canView =
          comparePermission(perm, ResourcePermission.CAN_VIEW) >= 0;
        if (!canView) {
          resultTasks.push(task.toRedacted());
          continue;
        }
        const canEdit =
          comparePermission(perm, ResourcePermission.CAN_EDIT) >= 0;
        task.canCancel =
          canEdit &&
          (task.status === 'pending' || task.status === 'running') &&
          task.function !== 'delete_index';
        task.canRerun =
          canEdit &&
          RETRYABLE_TASK_STATUSES.includes(task.status as TaskStatus);
        task.canRedirect = true;
        resultTasks.push(task);
      } else {
        if (task.user_id !== currentUserId) {
          resultTasks.push(task.toRedacted());
          continue;
        }
        task.canCancel = false;
        task.canRerun =
          task.function === 'update_memory' &&
          RETRYABLE_TASK_STATUSES.includes(task.status as TaskStatus);
        task.canRedirect = false;
        resultTasks.push(task);
      }
    }

    return { tasks: resultTasks, total };
  }
}
