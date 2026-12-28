import { HttpStatus, Injectable } from '@nestjs/common';
import { I18nService } from 'nestjs-i18n';
import { AppException } from 'omniboxd/common/exceptions/app.exception';
import { FilesService } from 'omniboxd/files/files.service';
import { NamespacesQuotaService } from 'omniboxd/namespaces/namespaces-quota.service';
import { PermissionsService } from 'omniboxd/permissions/permissions.service';
import { ResourcePermission } from 'omniboxd/permissions/resource-permission.enum';
import {
  Resource,
  ResourceType,
} from 'omniboxd/resources/entities/resource.entity';
import { ResourcesService } from 'omniboxd/resources/resources.service';
import { TaskRetryService } from 'omniboxd/task-retry/task-retry.service';
import { TaskDto } from 'omniboxd/tasks/dto/task.dto';
import { Task, TaskStatus } from 'omniboxd/tasks/tasks.entity';
import {
  PARSE_FUNCTIONS,
  RerunPlan,
  RETRYABLE_TASK_STATUSES,
  TasksService,
} from 'omniboxd/tasks/tasks.service';
import { WizardTaskService } from 'omniboxd/tasks/wizard-task.service';
import { isTaskErrorContent } from 'omniboxd/wizard/processors/task-error-content';

import type {
  PreCheckResult,
  RetryResourceResDto,
} from './dto/retry-resource.dto';

@Injectable()
export class ResourceRetryService {
  constructor(
    private readonly permissionsService: PermissionsService,
    private readonly resourcesService: ResourcesService,
    private readonly tasksService: TasksService,
    private readonly taskRetryService: TaskRetryService,
    private readonly wizardTaskService: WizardTaskService,
    private readonly i18n: I18nService,
    private readonly quota?: NamespacesQuotaService,
    private readonly files?: FilesService,
  ) {}

  /**
   * Re-run everything a resource never got done: quota-exhausted parsing, a
   * timed-out index upsert, a tag extraction that errored, a run the user
   * canceled, ... Each re-emitted task points back at the one it replaces
   * through `retriedFromTaskId`, which is what lets the UI hide the superseded
   * attempt.
   *
   * When nothing is left to re-run but the resource stayed blank without a
   * surviving task row, fall back to re-reading the file or re-collecting the
   * link URL.
   */
  async retry(
    namespaceId: string,
    userId: string,
    resourceId: string,
  ): Promise<TaskDto[]>;
  async retry(
    namespaceId: string,
    userId: string,
    resourceId: string,
    preCheck: boolean,
  ): Promise<RetryResourceResDto | TaskDto[]>;
  async retry(
    namespaceId: string,
    userId: string,
    resourceId: string,
    preCheck = false,
  ): Promise<TaskDto[] | RetryResourceResDto> {
    await this.permissionsService.userHasPermissionOrFail(
      namespaceId,
      resourceId,
      userId,
      ResourcePermission.CAN_EDIT,
    );
    const resource = await this.resourcesService.getResourceOrFail(
      namespaceId,
      resourceId,
    );
    const tasks = await this.tasksService.getTaskEntitiesByResourceId(
      namespaceId,
      resourceId,
    );

    if (
      tasks.some((task) =>
        [TaskStatus.PENDING, TaskStatus.RUNNING].includes(task.status),
      )
    ) {
      const message = this.i18n.t('task.errors.retryAlreadyRunning');
      throw new AppException(
        message,
        'RETRY_ALREADY_RUNNING',
        HttpStatus.CONFLICT,
      );
    }

    const retryable = this.getRetryableTasks(tasks);
    // Only a parse failure ever writes a placeholder into the resource body, so
    // only a parse retry may clear it. `staleError` is likewise resolved
    // against parse tasks alone: real content and user edits stay untouched.
    const staleError = isTaskErrorContent(
      resource.content,
      tasks.filter((task) => PARSE_FUNCTIONS.has(task.function)),
      this.i18n,
      resource.attrs?.parse_error_task_id,
    );

    let result: PreCheckResult = { allowed: true, code: null };
    const response = (tasks: TaskDto[]) =>
      preCheck ? { tasks, pre_check: result } : tasks;
    const parsers = retryable.filter((t) => PARSE_FUNCTIONS.has(t.function));
    const blank = !retryable.length && (!resource.content || staleError);
    if (preCheck && (parsers.length || blank)) {
      result = await this.quota!.preCheckUsage(namespaceId, {
        user_id: userId,
        ...(await this.buildRetryPreCheckInput(resource, parsers)),
      });
      if (!result.allowed) return response([]);
    }
    if (retryable.length > 0) {
      // Prepare the whole batch before writing anything: a single task that
      // cannot be prepared rejects the retry with the placeholder, S3 and the
      // task table untouched. Only execution (uploads and emits) can fail
      // partially, as before.
      const plans: RerunPlan[] = [];
      for (const task of retryable) {
        plans.push(
          await this.taskRetryService.prepare(task, {
            namespaceId,
            userId,
            resource,
          }),
        );
      }
      const reparsing = retryable.some((task) =>
        PARSE_FUNCTIONS.has(task.function),
      );
      await this.clearStaleErrorContent(
        resource,
        userId,
        staleError && reparsing,
        reparsing,
      );
      const rerun: TaskDto[] = [];
      for (const plan of plans) {
        rerun.push(await this.tasksService.applyRerun(plan));
      }
      return response(rerun);
    }

    if (resource.content && !staleError) {
      const message = this.i18n.t('task.errors.nothingToRetry');
      throw new AppException(
        message,
        'RETRY_NOT_ELIGIBLE',
        HttpStatus.CONFLICT,
      );
    }

    await this.clearStaleErrorContent(resource, userId, staleError);
    return response([
      TaskDto.fromEntity(await this.emitBlankResourceTask(resource, userId)),
    ]);
  }

  /**
   * Failed or canceled tasks that no later task already replaced. A retry
   * emitted for such a task carries its id in `retriedFromTaskId`, so that
   * attempt is history and must not be re-emitted a second time.
   */
  private getRetryableTasks(tasks: Task[]): Task[] {
    const superseded = new Set(
      tasks
        .map((task) => task.retriedFromTaskId)
        .filter((id): id is string => !!id),
    );
    return tasks.filter(
      (task) =>
        RETRYABLE_TASK_STATUSES.includes(task.status) &&
        !superseded.has(task.id),
    );
  }

  private async emitBlankResourceTask(
    resource: Resource,
    userId: string,
  ): Promise<Task> {
    if (resource.resourceType === ResourceType.FILE && resource.fileId) {
      return await this.wizardTaskService.emitFileReaderTask(
        userId,
        resource,
        undefined,
        undefined,
        { resourceRetry: true },
      );
    }
    const url = resource.attrs?.url;
    if (resource.resourceType === ResourceType.LINK && url) {
      return await this.wizardTaskService.emitCollectUrlTask(
        userId,
        resource.namespaceId,
        resource.id,
        { url },
        undefined,
        { resourceRetry: true },
      );
    }
    const message = this.i18n.t('task.errors.nothingToRetry');
    throw new AppException(message, 'RETRY_NOT_ELIGIBLE', HttpStatus.CONFLICT);
  }

  private async buildRetryPreCheckInput(resource: Resource, parsers: Task[]) {
    const file = resource.fileId
      ? await this.files!.getFile(resource.namespaceId, resource.fileId)
      : null;
    const filename = file?.name ?? resource.name ?? '';
    const fn = parsers.map((t) => t.function).join(' ');
    const kind =
      resource.resourceType === ResourceType.LINK
        ? 'web'
        : /reader_pdf/.test(fn) || /\.pdf$/i.test(filename)
          ? 'pdf'
          : /reader_image/.test(fn) ||
              /\.(png|jpe?g|gif|webp|heic|bmp)$/i.test(filename)
            ? 'image'
            : /audio/.test(fn) ||
                /\.(mp3|m4a|aac|wav|flac|ogg)$/i.test(filename)
              ? 'audio'
              : /video/.test(fn) ||
                  /\.(mp4|mkv|mov|avi|webm|flv)$/i.test(filename)
                ? 'video'
                : 'file';
    const input: Record<string, unknown> = { kind, filename };
    if (Number(file?.size) > 0) input.file_size = Number(file?.size);
    if (kind === 'image') input.pages = 1;
    for (const task of parsers) {
      const details = task.exception?.details;
      const n = Number(details?.requested_amount);
      if (!Number.isSafeInteger(n) || n <= 0) continue;
      switch (details?.code ?? task.exception?.code) {
        case 'FILE_SIZE_LIMIT_EXCEEDED':
          input.file_size ??= n;
          break;
        case 'DOC_PARSE_LIMIT_EXCEEDED':
          input.pages = n;
          input.kind = 'pdf';
          break;
        case 'VIDEO_AUDIO_PARSE_LIMIT_EXCEEDED':
          input.duration = n;
          input.kind = task.function.includes('audio') ? 'audio' : 'video';
          break;
        case 'INSUFFICIENT_CREDITS':
          input.required_credits = n;
          break;
      }
    }
    return input;
  }

  private async clearStaleErrorContent(
    resource: Resource,
    userId: string,
    staleError: boolean,
    reparsing = true,
  ): Promise<void> {
    const name = reparsing ? resource.name?.replace(/^❌\s*/, '') : undefined;
    const rename = !!name && name !== resource.name;
    if (!staleError && !rename) {
      return;
    }
    await this.resourcesService.updateResource(
      resource.namespaceId,
      resource.id,
      userId,
      { ...(staleError ? { content: '' } : {}), ...(rename ? { name } : {}) },
      undefined,
      false,
      {
        skipAttribution: true,
        preserveUpdatedAt: true,
        ...(staleError && { clearOnlyIfContent: resource.content }),
      },
    );
  }
}
