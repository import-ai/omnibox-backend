import { Module } from '@nestjs/common';
import { NamespaceTasksController } from 'omniboxd/namespace-tasks/namespace-tasks.controller';
import { NamespaceTasksService } from 'omniboxd/namespace-tasks/namespace-tasks.service';
import { TaskAccessService } from 'omniboxd/namespace-tasks/task-access.service';
import { PermissionsModule } from 'omniboxd/permissions/permissions.module';
import { ResourcesModule } from 'omniboxd/resources/resources.module';
import {
  ResourceTasksController,
  TasksController,
} from 'omniboxd/tasks/tasks.controller';
import { TasksModule } from 'omniboxd/tasks/tasks.module';

@Module({
  providers: [NamespaceTasksService, TaskAccessService],
  controllers: [
    NamespaceTasksController,
    TasksController,
    ResourceTasksController,
  ],
  imports: [TasksModule, ResourcesModule, PermissionsModule],
  exports: [TaskAccessService],
})
export class NamespaceTasksModule {}
