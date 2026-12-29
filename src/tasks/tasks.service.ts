import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'crypto';
import { I18nService } from 'nestjs-i18n';
import { behaviorContext } from 'omniboxd/behavior/behavior-context';
import { AppException } from 'omniboxd/common/exceptions/app.exception';
import { NamespacesQuotaService } from 'omniboxd/namespaces/namespaces-quota.service';
import { S3Service } from 'omniboxd/s3/s3.service';
import { Task, TaskStatus } from 'omniboxd/tasks/tasks.entity';
import { getActiveTraceHeaders } from 'omniboxd/tracing/trace-headers';
import { numberToBigintString } from 'omniboxd/utils/bigint-utils';
import { Transaction } from 'omniboxd/utils/transaction-utils';
import { In, IsNull, Repository } from 'typeorm';
import { gzipSync } from 'zlib';

import { TaskDto, TaskMetaDto } from './dto/task.dto';
import { parseStatus, ResourceParseStatus } from './parse-status';

// Functions that only the pro wizard can handle. When OBB_PRO_URL is unset, no
// worker ever polls for these, so emitting them normally would leave the task
// pending forever.
const PRO_ONLY_FUNCTIONS = new Set<string>([
  'file_reader_pdf',
  'file_reader_audio',
  'file_reader_video',
  'file_reader_image',
  'generate_video_note',
  'generate_audio_note',
  'update_memory',
]);

// Functions that turn a raw resource (an uploaded file or a link) into the
// markdown stored in `resources.content`. The follow-up chain (extract_tags,
// generate_title, upsert_index) is deliberately excluded: those never leave a
// resource blank on their own.
export const PARSE_FUNCTIONS = new Set<string>([
  'collect',
  'collect_url',
  'web_analysis',
  'file_reader',
  'file_reader_text',
  'file_reader_ppt',
  'file_reader_word',
  'file_reader_pdf',
  'file_reader_audio',
  'file_reader_video',
  'file_reader_image',
  'generate_video_note',
  'generate_audio_note',
]);

// Terminal statuses that mean the task did not do its job, so running it again
// is the only way to get the work done. A canceled task belongs here too: the
// resource it should have processed is left just as unprocessed as after a
// failure, and the user asking for a retry is asking for exactly that run back.
// Mirrors RETRYABLE_TASK_STATUSES on the web.
export const RETRYABLE_TASK_STATUSES = [
  TaskStatus.ERROR,
  TaskStatus.TIMEOUT,
  TaskStatus.INSUFFICIENT_QUOTA,
  TaskStatus.CANCELED,
];

/**
 * A retry that has already decided which function and input the new task will
 * carry. Preparing a plan is read-only; only applying it writes.
 */
export interface RerunPlan {
  original: Task;
  function: string;
  input: Record<string, any>;
}

@Injectable()
export class TasksService {
  async getParseStatusByResourceIds(namespaceId: string, ids: string[]) {
    const result = new Map<string, ResourceParseStatus>();
    if (!ids.length) return result;
    const rows = await this.taskRepository.find({
      select: {
        id: true,
        resourceId: true,
        status: true,
        exception: true,
        payload: true,
        retriedFromTaskId: true,
        createdAt: true,
      },
      where: {
        namespaceId,
        resourceId: In(ids),
        function: In([...PARSE_FUNCTIONS]),
        deletedAt: IsNull(),
      },
      order: { createdAt: 'DESC', id: 'DESC' },
    });
    const groups = new Map<string, Task[]>();
    for (const row of rows) {
      if (!row.resourceId) continue;
      const list = groups.get(row.resourceId) ?? [];
      list.push(row);
      groups.set(row.resourceId, list);
    }
    for (const [id, group] of groups) result.set(id, parseStatus(group));
    return result;
  }
  async resourceParseStates(
    ns: string,
    resources: { id: string; resourceType: string }[],
  ) {
    return this.getParseStatusByResourceIds(
      ns,
      resources
        .filter((r) => r.resourceType === 'file' || r.resourceType === 'link')
        .map((r) => r.id),
    );
  }

  private readonly proUrl: string | undefined;
  private readonly gzipHtmlFolder: string = 'collect/html/gzip';
  private readonly maxRetries: number;
  private readonly heartbeatTimeoutMs: number;

  constructor(
    @InjectRepository(Task)
    private readonly taskRepository: Repository<Task>,
    private readonly i18n: I18nService,
    private readonly configService: ConfigService,
    private readonly namespacesQuotaService: NamespacesQuotaService,
    private readonly s3Service: S3Service,
  ) {
    this.proUrl = this.configService.get<string>('OBB_PRO_URL');
    this.maxRetries = parseInt(
      this.configService.get<string>('OBB_TASK_MAX_RETRIES', '3'),
      10,
    );
    this.heartbeatTimeoutMs = parseInt(
      this.configService.get<string>('OBB_TASK_HEARTBEAT_TIMEOUT_MS', '30000'),
      10,
    );
  }

  async uploadHtmlToS3(html: string): Promise<string> {
    const { objectKey } = await this.s3Service.generateObjectKey(
      this.gzipHtmlFolder,
      'html.gz',
    );
    await this.s3Service.putObject(
      objectKey,
      gzipSync(Buffer.from(html, 'utf-8')),
      'application/gzip',
    );
    return objectKey;
  }

  injectTraceHeaders(task: Partial<Task>) {
    const traceHeaders = getActiveTraceHeaders();
    task.payload = { ...(task.payload || {}), trace_headers: traceHeaders };
    return task;
  }

  getHtmlS3Key(input: Record<string, any>): string | undefined {
    if (input.html_s3_key) {
      return input.html_s3_key;
    }
    // Backward compatibility: old tasks stored the S3 key directly in html
    if (
      typeof input.html === 'string' &&
      input.html.startsWith(this.gzipHtmlFolder) &&
      input.html.length === this.gzipHtmlFolder.length + 36 // 1 + 32 + 3
    ) {
      return input.html;
    }
    return undefined;
  }

  async emitTask(data: Partial<Task>, tx?: Transaction) {
    const repo = tx?.entityManager.getRepository(Task) || this.taskRepository;
    let priority = data.priority;
    if (priority === undefined && data.namespaceId) {
      const usage = await this.namespacesQuotaService.getNamespaceUsage(
        data.namespaceId,
      );
      priority = numberToBigintString(usage.taskPriority);
    }
    // A pro-only function can't run without the pro wizard configured: no
    // worker would ever poll for it. Fail the task up front rather than leaving
    // it pending forever.
    const unsupported =
      !!data.function && PRO_ONLY_FUNCTIONS.has(data.function) && !this.proUrl;
    const behavior = behaviorContext.getStore();
    const tracked =
      behavior &&
      PARSE_FUNCTIONS.has(data.function || '') &&
      behavior.action_type === 'resource_add' &&
      behavior.user_id === data.userId;
    const taskData = this.injectTraceHeaders(data);
    if (tracked || taskData.payload?.behavior_context) {
      taskData.payload = {
        ...taskData.payload,
        ...(tracked
          ? {
              behavior_context: {
                action_id: behavior.action_id,
                action_type: behavior.action_type,
                action_started_at: behavior.action_started_at,
                origin_platform: behavior.origin_platform,
                user_id: behavior.user_id,
              },
            }
          : {}),
        behavior_postprocessed: false,
        behavior_parse_success: false,
      };
    }
    const task = await repo.save(
      repo.create({
        ...taskData,
        priority,
        resourceId: data.resourceId || data.payload?.resource_id,
        ...(unsupported
          ? {
              status: TaskStatus.ERROR,
              endedAt: new Date(),
              exception: {
                error: `Function '${data.function}' is not supported`,
                type: 'UnsupportedFunctionError',
              },
            }
          : {}),
      }),
    );
    if (tracked) behavior.task_ids.push(task.id);
    return task;
  }

  async findOldestPendingOrRunningTask(): Promise<Task | null> {
    return await this.taskRepository.findOne({
      where: {
        status: In([TaskStatus.PENDING, TaskStatus.RUNNING]),
      },
      order: {
        createdAt: 'ASC',
      },
    });
  }

  async cancelResourceTasks(
    namespaceId: string,
    resourceIds: string | string[],
    tx: Transaction,
  ) {
    const ids = Array.isArray(resourceIds) ? resourceIds : [resourceIds];
    if (!namespaceId || ids.length === 0) {
      return;
    }
    const tasksToCancel = await tx.entityManager.find(Task, {
      where: {
        namespaceId,
        resourceId: In(ids),
        canceledAt: IsNull(),
        endedAt: IsNull(),
      },
      select: ['id'],
    });
    await tx.entityManager.update(
      Task,
      {
        namespaceId,
        resourceId: In(ids),
        canceledAt: IsNull(),
        endedAt: IsNull(),
      },
      { canceledAt: new Date(), status: TaskStatus.CANCELED },
    );
    if (tasksToCancel.length > 0) {
      const traceHeaders = getActiveTraceHeaders();
      for (const task of tasksToCancel) {
        tx.afterCommitHooks.push(() =>
          this.callTaskHook(namespaceId, task.id, traceHeaders),
        );
      }
    }
  }

  async cancelUserTasks(
    namespaceId: string,
    userId: string,
    tx: Transaction,
  ): Promise<void> {
    if (!namespaceId || !userId) {
      return;
    }
    await tx.entityManager.update(
      Task,
      { namespaceId, userId, canceledAt: IsNull(), endedAt: IsNull() },
      { canceledAt: new Date(), status: TaskStatus.CANCELED },
    );
  }

  async list(
    namespaceId: string,
    offset: number,
    limit: number,
    userId?: string,
  ): Promise<{ tasks: TaskMetaDto[]; total: number }> {
    const where: any = { namespaceId };
    if (userId) {
      where.userId = userId;
    }

    const [tasks, total] = await this.taskRepository.findAndCount({
      where,
      skip: offset,
      take: limit,
      order: { createdAt: 'DESC' },
    });

    return {
      tasks: tasks.map((task) => TaskMetaDto.fromEntity(task)),
      total,
    };
  }

  async get(id: string) {
    const task = await this.taskRepository.findOne({
      where: { id },
    });
    if (!task) {
      const message = this.i18n.t('task.errors.taskNotFound', { args: { id } });
      throw new AppException(message, 'TASK_NOT_FOUND', HttpStatus.NOT_FOUND);
    }
    return task;
  }

  async getInNamespace(namespaceId: string, id: string) {
    const task = await this.taskRepository.findOne({
      where: { namespaceId, id },
    });
    if (!task) {
      const message = this.i18n.t('task.errors.taskNotFound', { args: { id } });
      throw new AppException(message, 'TASK_NOT_FOUND', HttpStatus.NOT_FOUND);
    }
    return task;
  }

  async delete(id: string) {
    const task = await this.taskRepository.findOne({
      where: { id },
    });
    if (!task) {
      const message = this.i18n.t('task.errors.taskNotFound', { args: { id } });
      throw new AppException(message, 'TASK_NOT_FOUND', HttpStatus.NOT_FOUND);
    }
    await this.taskRepository.softRemove(task);
  }

  async cancelTaskOrFail(id: string): Promise<TaskDto> {
    const task = await this.get(id);

    if (task.canceledAt) {
      const message = this.i18n.t('task.errors.taskAlreadyCanceled');
      throw new AppException(
        message,
        'TASK_ALREADY_CANCELED',
        HttpStatus.BAD_REQUEST,
      );
    }
    if (task.endedAt) {
      const message = this.i18n.t('task.errors.cannotCancelFinished');
      throw new AppException(
        message,
        'CANNOT_CANCEL_FINISHED',
        HttpStatus.BAD_REQUEST,
      );
    }

    task.canceledAt = new Date();
    task.status = TaskStatus.CANCELED;
    const updatedTask = await this.taskRepository.save(task);
    await this.callTaskHook(task.namespaceId, task.id);

    return TaskDto.fromEntity(updatedTask);
  }

  async checkTaskQuota(
    taskId: string,
    request: { task: Record<string, unknown>; quota: Record<string, unknown> },
  ): Promise<Record<string, unknown>> {
    if (!this.proUrl) return {};
    const task = await this.get(taskId);
    const response = await fetch(
      `${this.proUrl}/internal/api/v1/namespaces/${task.namespaceId}/tasks/${taskId}/check`,
      {
        method: 'POST',
        headers: {
          ...getActiveTraceHeaders(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(request),
      },
    );
    if (!response.ok)
      throw new Error(`Task quota check failed: ${response.status}`);
    return response.json();
  }

  async callTaskHook(
    namespaceId: string,
    taskId: string,
    traceHeaders = getActiveTraceHeaders(),
  ): Promise<void> {
    if (!this.proUrl) {
      return;
    }
    const url = `${this.proUrl}/internal/api/v1/namespaces/${namespaceId}/tasks/${taskId}/hook`;
    const response = await fetch(url, {
      method: 'POST',
      headers: traceHeaders,
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new AppException(
        data.message ?? `Pro API error: ${response.statusText}`,
        data.code ?? 'PRO_TASK_HOOK_FAILED',
        response.status as HttpStatus,
      );
    }
  }

  /**
   * Write a prepared retry: convert inline HTML to an S3 object, then emit the
   * task that supersedes `plan.original`. The plan has already chosen the
   * function and input, and the original's status was validated while it was
   * prepared, so nothing is inferred or re-checked here.
   */
  async applyRerun(plan: RerunPlan): Promise<TaskDto> {
    let input = plan.input;
    if (typeof input?.html === 'string') {
      const { html, ...rest } = input;
      const html_s3_key =
        this.getHtmlS3Key(input) ?? (await this.uploadHtmlToS3(html));
      input = { ...rest, html_s3_key };
    }
    const newTask = await this.emitTask({
      namespaceId: plan.original.namespaceId,
      userId: plan.original.userId,
      priority: plan.original.priority,
      function: plan.function,
      input,
      payload: plan.original.payload,
      // Point at the task this run replaces, so the failure it supersedes can
      // be recognized exactly instead of guessed from timestamps.
      retriedFromTaskId: plan.original.id,
    });

    return TaskDto.fromEntity(newTask);
  }

  canRetry(task: Task, exception?: Record<string, any>): boolean {
    return (
      ['update_memory', 'upsert_message_index'].includes(task.function) &&
      exception?.retryable === true &&
      !task.canceledAt &&
      task.numSchedules <= this.maxRetries
    );
  }

  async getNextTaskV2(
    functions: string[],
    heartbeatCutoff: Date,
  ): Promise<Task | null> {
    if (functions.length === 0) {
      return null;
    }

    const limitedNamespaces =
      await this.listNamespacesAtParallelismLimit(heartbeatCutoff);
    const seed = randomUUID();

    const qb = this.taskRepository
      .createQueryBuilder('task')
      .where('task.status IN (:...statuses)', {
        statuses: [TaskStatus.PENDING, TaskStatus.RUNNING],
      })
      .andWhere(
        '(task.lastHeartbeat IS NULL OR task.lastHeartbeat < :heartbeatCutoff)',
        { heartbeatCutoff },
      )
      .andWhere('task.numSchedules <= :maxRetries', {
        maxRetries: this.maxRetries,
      })
      .andWhere('task.function IN (:...functions)', { functions });

    if (limitedNamespaces.length > 0) {
      qb.andWhere('task.namespaceId NOT IN (:...limitedNamespaces)', {
        limitedNamespaces,
      });
    }

    // Order by priority, then a per-namespace hash so the selection is spread
    // evenly across namespaces instead of always favoring the same one. The
    // seed re-randomizes the hash each call.
    //
    // Priority is normally highest first, but with a 1/5 chance we flip to
    // lowest first so low-priority tasks aren't starved.
    const priorityOrder = Math.random() < 0.2 ? 'ASC' : 'DESC';
    return await qb
      .orderBy('task.priority', priorityOrder)
      .addOrderBy('md5(task.namespaceId || :seed)', 'ASC')
      .addOrderBy('task.createdAt', 'ASC')
      .setParameter('seed', seed)
      .limit(1)
      .getOne();
  }

  /**
   * Atomically claim a task for execution. The conditional WHERE guards against
   * two workers grabbing the same task: only a pending/running task whose
   * heartbeat is missing or stale (older than 30s) can be claimed. Returns the
   * claimed task, or null if another worker won the race.
   */
  async claimTask(
    taskId: string,
    heartbeatCutoff: Date,
    workerId: string,
  ): Promise<Task | null> {
    const now = new Date();
    const result = await this.taskRepository
      .createQueryBuilder()
      .update(Task)
      .set({
        status: TaskStatus.RUNNING,
        startedAt: now,
        lastHeartbeat: now,
        workerId,
        numSchedules: () => 'num_schedules + 1',
      })
      .where('id = :taskId', { taskId })
      .andWhere('status IN (:...statuses)', {
        statuses: [TaskStatus.PENDING, TaskStatus.RUNNING],
      })
      .andWhere(
        '(last_heartbeat IS NULL OR last_heartbeat < :heartbeatCutoff)',
        { heartbeatCutoff },
      )
      .andWhere('num_schedules <= :maxRetries', {
        maxRetries: this.maxRetries,
      })
      .execute();
    if (!result.affected) {
      return null;
    }
    return await this.taskRepository.findOne({ where: { id: taskId } });
  }

  heartbeatCutoff(): Date {
    return new Date(Date.now() - this.heartbeatTimeoutMs);
  }

  async failTasksExceedingScheduleLimit(): Promise<number> {
    const heartbeatCutoff = this.heartbeatCutoff();
    const result = await this.taskRepository
      .createQueryBuilder()
      .update(Task)
      .set({
        status: TaskStatus.ERROR,
        endedAt: () => 'now()',
        exception: () =>
          `'{"error":"Task exceeded maximum schedules","type":"ScheduleLimitExceeded"}'::jsonb`,
      })
      .where('status = :status', { status: TaskStatus.RUNNING })
      .andWhere('last_heartbeat < :heartbeatCutoff', { heartbeatCutoff })
      .andWhere('num_schedules > :maxRetries', { maxRetries: this.maxRetries })
      .execute();
    return result.affected ?? 0;
  }

  async listNamespacesAtParallelismLimit(
    heartbeatCutoff: Date,
  ): Promise<string[]> {
    const rows = await this.taskRepository
      .createQueryBuilder('task')
      .select('task.namespaceId', 'namespaceId')
      .addSelect('COUNT(*)', 'count')
      .where('task.status = :status', { status: TaskStatus.RUNNING })
      .andWhere('task.lastHeartbeat >= :heartbeatCutoff', { heartbeatCutoff })
      .groupBy('task.namespaceId')
      .getRawMany<{ namespaceId: string; count: string }>();

    if (rows.length === 0) {
      return [];
    }

    const parallelismMap =
      await this.namespacesQuotaService.batchGetNamespaceParallelism(
        rows.map((r) => r.namespaceId),
      );

    return rows
      .filter((r) => Number(r.count) >= (parallelismMap[r.namespaceId] ?? 1))
      .map((r) => r.namespaceId);
  }

  /**
   * Refresh the heartbeat only if this worker still owns the task. If another
   * worker has since re-claimed it (e.g. after a stale heartbeat), the worker
   * ids won't match and no row is updated. Returns whether the worker still
   * owns the task.
   */
  async updateHeartbeat(taskId: string, workerId: string): Promise<boolean> {
    const result = await this.taskRepository.update(
      { id: taskId, status: TaskStatus.RUNNING, workerId },
      { lastHeartbeat: new Date() },
    );
    return (result.affected ?? 0) > 0;
  }

  async getTasksByResourceId(
    namespaceId: string,
    resourceId: string,
  ): Promise<TaskMetaDto[]> {
    const tasks = await this.taskRepository
      .createQueryBuilder('task')
      .where('task.namespaceId = :namespaceId', { namespaceId })
      .andWhere("task.payload->>'resource_id' = :resourceId", { resourceId })
      .orderBy('task.createdAt', 'DESC')
      .getMany();

    return tasks.map((task) => TaskMetaDto.fromEntity(task));
  }

  /**
   * Every task of a resource as entities, newest first. `getTasksByResourceId`
   * returns DTOs; the retry flow needs the entities to rerun them.
   */
  async getTaskEntitiesByResourceId(
    namespaceId: string,
    resourceId: string,
  ): Promise<Task[]> {
    return await this.taskRepository
      .createQueryBuilder('task')
      .where('task.namespaceId = :namespaceId', { namespaceId })
      .andWhere("task.payload->>'resource_id' = :resourceId", { resourceId })
      .orderBy('task.createdAt', 'DESC')
      .getMany();
  }
}
