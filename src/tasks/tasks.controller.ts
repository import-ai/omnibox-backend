import { Controller, Delete, Get, Param, Patch } from '@nestjs/common';
import { UserId } from 'omniboxd/decorators/user-id.decorator';
import { TaskAccessService } from 'omniboxd/namespace-tasks/task-access.service';
import { PermissionsService } from 'omniboxd/permissions/permissions.service';
import { ResourcePermission } from 'omniboxd/permissions/resource-permission.enum';
import { TaskDto } from 'omniboxd/tasks/dto/task.dto';
import { TasksService } from 'omniboxd/tasks/tasks.service';

@Controller('api/v1/namespaces/:namespaceId/tasks')
export class TasksController {
  constructor(
    private readonly tasksService: TasksService,
    private readonly taskAccessService: TaskAccessService,
  ) {}

  @Get(':id')
  async getTaskById(
    @UserId() userId: string,
    @Param('namespaceId') namespaceId: string,
    @Param('id') id: string,
  ) {
    const task = await this.taskAccessService.getAuthorizedTask(
      namespaceId,
      userId,
      id,
      ResourcePermission.CAN_VIEW,
    );
    return TaskDto.fromEntity(task);
  }

  @Delete(':id')
  async deleteTask(
    @UserId() userId: string,
    @Param('namespaceId') namespaceId: string,
    @Param('id') id: string,
  ) {
    await this.taskAccessService.getAuthorizedTask(
      namespaceId,
      userId,
      id,
      ResourcePermission.CAN_EDIT,
    );
    await this.tasksService.delete(namespaceId, id);
    return { detail: 'Task deleted' };
  }

  @Patch(':id/cancel')
  async cancelTask(
    @UserId() userId: string,
    @Param('namespaceId') namespaceId: string,
    @Param('id') id: string,
  ) {
    await this.taskAccessService.getAuthorizedTask(
      namespaceId,
      userId,
      id,
      ResourcePermission.CAN_EDIT,
    );
    return await this.tasksService.cancelTaskOrFail(namespaceId, id);
  }
}

@Controller('api/v1/namespaces/:namespaceId/resources/:resourceId/tasks')
export class ResourceTasksController {
  constructor(
    private readonly tasksService: TasksService,
    private readonly permissionsService: PermissionsService,
  ) {}

  @Get()
  async getResourceTasks(
    @UserId() userId: string,
    @Param('namespaceId') namespaceId: string,
    @Param('resourceId') resourceId: string,
  ) {
    await this.permissionsService.userHasPermissionOrFail(
      namespaceId,
      resourceId,
      userId,
      ResourcePermission.CAN_VIEW,
    );
    return await this.tasksService.getTasksByResourceId(
      namespaceId,
      resourceId,
    );
  }
}
