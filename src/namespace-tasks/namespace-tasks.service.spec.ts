import { I18nService } from 'nestjs-i18n';
import { NamespaceTasksService } from 'omniboxd/namespace-tasks/namespace-tasks.service';
import { TaskAccessService } from 'omniboxd/namespace-tasks/task-access.service';
import { NamespaceRole } from 'omniboxd/namespaces/entities/namespace-member.entity';
import { ResourcePermission } from 'omniboxd/permissions/resource-permission.enum';
import { TaskMetaDto } from 'omniboxd/tasks/dto/task.dto';
import { Task, TaskStatus } from 'omniboxd/tasks/tasks.entity';
import { TasksService } from 'omniboxd/tasks/tasks.service';

describe('NamespaceTasksService', () => {
  let service: NamespaceTasksService;
  let tasksService: { list: jest.Mock };
  let taskAccessService: {
    getMemberRoleOrFail: jest.Mock;
    resolveTaskResourcePermissions: jest.Mock;
  };

  const makeTaskEntity = (overrides: Partial<Task> = {}): Task =>
    ({
      id: 'task-1',
      namespaceId: 'ns-1',
      userId: 'other-user',
      priority: '5',
      function: 'collect_url',
      status: TaskStatus.ERROR,
      resourceId: 'res-1',
      payload: {
        resource_id: 'res-1',
        trace_headers: { traceparent: '00-abc' },
        delivery_next_tasks: [
          { function: 'upsert_index', input: { secret: 'TOP_SECRET_TEXT' } },
        ],
        conversation_id: 'conv-secret-1',
        message_id: 'msg-secret-1',
        user: { options: { private_key: 'SECRET_OPTION' } },
      },
      exception: { code: 'INSUFFICIENT_CREDITS' },
      retriedFromTaskId: null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:01:00.000Z'),
      startedAt: null,
      endedAt: new Date('2026-01-01T00:01:00.000Z'),
      canceledAt: null,
      ...overrides,
    }) as Task;

  beforeEach(() => {
    tasksService = { list: jest.fn() };
    taskAccessService = {
      getMemberRoleOrFail: jest.fn().mockResolvedValue(NamespaceRole.OWNER),
      resolveTaskResourcePermissions: jest.fn(),
    };

    service = new NamespaceTasksService(
      tasksService as unknown as TasksService,
      taskAccessService as unknown as TaskAccessService,
      { t: (key: string) => key } as unknown as I18nService,
    );
  });

  it('strictly redacts unauthorized live-resource, deleted/orphaned-resource, and other-user personal tasks', async () => {
    const unauthorizedLive = TaskMetaDto.fromEntity(
      makeTaskEntity({
        id: 'task-unauth-live',
        userId: 'member-1',
        resourceId: 'private-doc-1',
        payload: {
          resource_id: 'private-doc-1',
          delivery_next_tasks: [{ input: { text: 'SECRET_LIVE' } }],
          conversation_id: 'conv-live',
          user: { options: { lang: 'en' } },
        },
      }),
    );
    const deletedDocTask = TaskMetaDto.fromEntity(
      makeTaskEntity({
        id: 'task-deleted',
        userId: 'member-1',
        resourceId: 'deleted-doc-1',
        payload: {
          resource_id: 'deleted-doc-1',
          delivery_next_tasks: [{ input: { text: 'SECRET_DELETED' } }],
          source: 'private-upload',
        },
      }),
    );
    const otherPersonal = TaskMetaDto.fromEntity(
      makeTaskEntity({
        id: 'task-personal',
        userId: 'member-1',
        function: 'update_memory',
        resourceId: undefined,
        payload: {
          conversation_id: 'conv-private-99',
          message_id: 'msg-private-99',
          delivery_next_tasks: [{ input: { text: 'SECRET_PERSONAL' } }],
        },
      }),
    );

    tasksService.list.mockResolvedValue({
      tasks: [unauthorizedLive, deletedDocTask, otherPersonal],
      total: 3,
    });
    taskAccessService.resolveTaskResourcePermissions.mockResolvedValue({
      liveResourceIds: new Set(['private-doc-1']),
      permissions: new Map([['private-doc-1', ResourcePermission.NO_ACCESS]]),
    });

    const result = await service.list('ns-1', 'owner-1', 0, 20);

    expect(result.total).toBe(3);
    expect(result.tasks).toHaveLength(3);
    for (const item of result.tasks) {
      expect(item.attrs).toBeNull();
      expect(item.resource_id).toBeUndefined();
      expect(item.canCancel).toBe(false);
      expect(item.canRerun).toBe(false);
      expect(item.canRedirect).toBe(false);
      expect(item.failure_code).toBe('INSUFFICIENT_CREDITS');
      expect(Object.keys(item).sort()).toEqual([
        'attrs',
        'canCancel',
        'canRedirect',
        'canRerun',
        'canceled_at',
        'created_at',
        'ended_at',
        'failure_code',
        'function',
        'id',
        'namespace_id',
        'priority',
        'retried_from_task_id',
        'started_at',
        'status',
        'updated_at',
        'user_id',
      ]);
    }
    const serialized = JSON.stringify(result.tasks);
    expect(serialized).not.toContain('private-doc-1');
    expect(serialized).not.toContain('deleted-doc-1');
    expect(serialized).not.toContain('SECRET_LIVE');
    expect(serialized).not.toContain('SECRET_DELETED');
    expect(serialized).not.toContain('SECRET_PERSONAL');
    expect(serialized).not.toContain('conv-private-99');
    expect(serialized).not.toContain('msg-private-99');
  });

  it('strips delivery_next_tasks and trace_headers on viewable tasks while keeping resource_id and other attrs', async () => {
    const viewableTask = TaskMetaDto.fromEntity(
      makeTaskEntity({
        id: 'task-viewable',
        userId: 'member-1',
        resourceId: 'team-doc-1',
        payload: {
          resource_id: 'team-doc-1',
          trace_headers: { traceparent: '00-trace' },
          delivery_next_tasks: [{ input: { text: 'INTERNAL_DELIVERY' } }],
          source: 'web',
        },
      }),
    );

    tasksService.list.mockResolvedValue({ tasks: [viewableTask], total: 1 });
    taskAccessService.resolveTaskResourcePermissions.mockResolvedValue({
      liveResourceIds: new Set(['team-doc-1']),
      permissions: new Map([['team-doc-1', ResourcePermission.CAN_VIEW]]),
    });

    const result = await service.list('ns-1', 'owner-1', 0, 20);

    expect(result.tasks).toHaveLength(1);
    const [item] = result.tasks;
    expect(item.resource_id).toBe('team-doc-1');
    expect(item.attrs).toEqual({ resource_id: 'team-doc-1', source: 'web' });
    expect(item.attrs).not.toHaveProperty('trace_headers');
    expect(item.attrs).not.toHaveProperty('delivery_next_tasks');
    expect(item.canRedirect).toBe(true);
    expect(item.canCancel).toBe(false);
    expect(item.canRerun).toBe(false);
  });
});
