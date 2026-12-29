import { HttpStatus } from '@nestjs/common';
import { I18nService } from 'nestjs-i18n';
import { TaskAccessService } from 'omniboxd/namespace-tasks/task-access.service';
import { NamespaceRole } from 'omniboxd/namespaces/entities/namespace-member.entity';
import { PermissionsService } from 'omniboxd/permissions/permissions.service';
import { ResourcePermission } from 'omniboxd/permissions/resource-permission.enum';
import { ResourceMetaDto } from 'omniboxd/resources/dto/resource-meta.dto';
import { ResourcesService } from 'omniboxd/resources/resources.service';
import { Task } from 'omniboxd/tasks/tasks.entity';
import { TasksService } from 'omniboxd/tasks/tasks.service';

describe('TaskAccessService', () => {
  let service: TaskAccessService;
  let permissionsService: {
    getMemberRole: jest.Mock;
    userHasPermission: jest.Mock;
    getCurrentPermissions: jest.Mock;
  };
  let resourcesService: {
    getParentResources: jest.Mock;
    batchGetParentResources: jest.Mock;
  };
  let tasksService: {
    getInNamespace: jest.Mock;
  };

  const makeTask = (overrides: Partial<Task> = {}): Task =>
    ({
      id: 'task-1',
      namespaceId: 'ns-1',
      userId: 'owner-1',
      resourceId: 'res-1',
      payload: { resource_id: 'res-1' },
      ...overrides,
    }) as Task;

  const makeMeta = (id: string, parentId: string | null): ResourceMetaDto =>
    ({ id, parentId }) as ResourceMetaDto;

  beforeEach(() => {
    permissionsService = {
      getMemberRole: jest.fn(),
      userHasPermission: jest.fn(),
      getCurrentPermissions: jest.fn(),
    };
    resourcesService = {
      getParentResources: jest.fn(),
      batchGetParentResources: jest.fn(),
    };
    tasksService = {
      getInNamespace: jest.fn(),
    };

    service = new TaskAccessService(
      permissionsService as unknown as PermissionsService,
      resourcesService as unknown as ResourcesService,
      tasksService as unknown as TasksService,
      { t: (key: string) => key } as unknown as I18nService,
    );
  });

  describe('getMemberRoleOrFail', () => {
    it('returns the member role when present', async () => {
      permissionsService.getMemberRole.mockResolvedValue(NamespaceRole.ADMIN);

      await expect(service.getMemberRoleOrFail('ns-1', 'user-1')).resolves.toBe(
        NamespaceRole.ADMIN,
      );
    });

    it('throws 403 NOT_AUTHORIZED for non-members', async () => {
      permissionsService.getMemberRole.mockResolvedValue(null);

      await expect(
        service.getMemberRoleOrFail('ns-1', 'outsider'),
      ).rejects.toMatchObject({
        code: 'NOT_AUTHORIZED',
        status: HttpStatus.FORBIDDEN,
      });
    });
  });

  describe('getAuthorizedTask', () => {
    it('rejects non-members with 403 before looking up the task', async () => {
      permissionsService.getMemberRole.mockResolvedValue(null);

      await expect(
        service.getAuthorizedTask(
          'ns-1',
          'outsider',
          'task-1',
          ResourcePermission.CAN_VIEW,
        ),
      ).rejects.toMatchObject({
        code: 'NOT_AUTHORIZED',
        status: HttpStatus.FORBIDDEN,
      });
      expect(tasksService.getInNamespace).not.toHaveBeenCalled();
    });

    it('propagates 404 when the task does not belong to the namespace', async () => {
      permissionsService.getMemberRole.mockResolvedValue(NamespaceRole.MEMBER);
      tasksService.getInNamespace.mockRejectedValue(
        Object.assign(new Error('not found'), {
          code: 'TASK_NOT_FOUND',
          status: HttpStatus.NOT_FOUND,
        }),
      );

      await expect(
        service.getAuthorizedTask(
          'ns-1',
          'user-1',
          'other-task',
          ResourcePermission.CAN_VIEW,
        ),
      ).rejects.toMatchObject({
        code: 'TASK_NOT_FOUND',
        status: HttpStatus.NOT_FOUND,
      });
    });

    it('checks required resource permission for a live resource task', async () => {
      const task = makeTask();
      const parents = [makeMeta('res-1', 'root-1'), makeMeta('root-1', null)];
      permissionsService.getMemberRole.mockResolvedValue(NamespaceRole.MEMBER);
      tasksService.getInNamespace.mockResolvedValue(task);
      resourcesService.getParentResources.mockResolvedValue(parents);
      permissionsService.userHasPermission.mockResolvedValue(true);

      await expect(
        service.getAuthorizedTask(
          'ns-1',
          'viewer-1',
          'task-1',
          ResourcePermission.CAN_VIEW,
        ),
      ).resolves.toBe(task);
      expect(permissionsService.userHasPermission).toHaveBeenCalledWith(
        'ns-1',
        'res-1',
        'viewer-1',
        ResourcePermission.CAN_VIEW,
        parents,
      );

      permissionsService.userHasPermission.mockResolvedValue(false);
      await expect(
        service.getAuthorizedTask(
          'ns-1',
          'viewer-1',
          'task-1',
          ResourcePermission.CAN_EDIT,
        ),
      ).rejects.toMatchObject({
        code: 'NOT_AUTHORIZED',
        status: HttpStatus.FORBIDDEN,
      });
    });

    it('restricts deleted or orphaned resource tasks to the task owner', async () => {
      const task = makeTask({ userId: 'owner-1' });
      permissionsService.getMemberRole.mockResolvedValue(NamespaceRole.OWNER);
      tasksService.getInNamespace.mockResolvedValue(task);

      // Deleted resource
      resourcesService.getParentResources.mockResolvedValue([]);
      await expect(
        service.getAuthorizedTask(
          'ns-1',
          'other-user',
          'task-1',
          ResourcePermission.CAN_VIEW,
        ),
      ).rejects.toMatchObject({ code: 'NOT_AUTHORIZED' });
      await expect(
        service.getAuthorizedTask(
          'ns-1',
          'owner-1',
          'task-1',
          ResourcePermission.CAN_EDIT,
        ),
      ).resolves.toBe(task);

      // Orphaned resource (broken ancestor chain)
      resourcesService.getParentResources.mockResolvedValue([
        makeMeta('res-1', 'deleted-parent'),
      ]);
      await expect(
        service.getAuthorizedTask(
          'ns-1',
          'other-user',
          'task-1',
          ResourcePermission.CAN_VIEW,
        ),
      ).rejects.toMatchObject({ code: 'NOT_AUTHORIZED' });
      await expect(
        service.getAuthorizedTask(
          'ns-1',
          'owner-1',
          'task-1',
          ResourcePermission.CAN_VIEW,
        ),
      ).resolves.toBe(task);
    });

    it('restricts non-resource personal tasks to the task owner', async () => {
      const task = makeTask({
        userId: 'owner-1',
        resourceId: undefined as any,
        payload: null,
      });
      permissionsService.getMemberRole.mockResolvedValue(NamespaceRole.ADMIN);
      tasksService.getInNamespace.mockResolvedValue(task);

      await expect(
        service.getAuthorizedTask(
          'ns-1',
          'admin-1',
          'task-1',
          ResourcePermission.CAN_VIEW,
        ),
      ).rejects.toMatchObject({ code: 'NOT_AUTHORIZED' });
      await expect(
        service.getAuthorizedTask(
          'ns-1',
          'owner-1',
          'task-1',
          ResourcePermission.CAN_EDIT,
        ),
      ).resolves.toBe(task);
      expect(resourcesService.getParentResources).not.toHaveBeenCalled();
    });
  });

  describe('resolveTaskResourcePermissions', () => {
    it('returns empty sets without querying permissions for empty input or missing resources', async () => {
      expect(
        await service.resolveTaskResourcePermissions('ns-1', 'user-1', []),
      ).toEqual({ liveResourceIds: new Set(), permissions: new Map() });
      expect(resourcesService.batchGetParentResources).not.toHaveBeenCalled();

      resourcesService.batchGetParentResources.mockResolvedValue(new Map());
      expect(
        await service.resolveTaskResourcePermissions('ns-1', 'user-1', [
          'missing',
        ]),
      ).toEqual({ liveResourceIds: new Set(), permissions: new Map() });
      expect(permissionsService.getCurrentPermissions).not.toHaveBeenCalled();
    });

    it('filters out orphaned resources and cycles while resolving live resources', async () => {
      const root = makeMeta('root', null);
      const liveChild = makeMeta('live-child', 'root');
      const orphan = makeMeta('orphan', 'deleted-parent');
      const cycleA = makeMeta('cycle-a', 'cycle-b');
      const cycleB = makeMeta('cycle-b', 'cycle-a');
      const resourceMap = new Map<string, ResourceMetaDto>([
        [root.id, root],
        [liveChild.id, liveChild],
        [orphan.id, orphan],
        [cycleA.id, cycleA],
        [cycleB.id, cycleB],
      ]);
      const permMap = new Map<string, ResourcePermission>([
        ['live-child', ResourcePermission.CAN_EDIT],
        ['orphan', ResourcePermission.FULL_ACCESS],
      ]);
      resourcesService.batchGetParentResources.mockResolvedValue(resourceMap);
      permissionsService.getCurrentPermissions.mockResolvedValue(permMap);

      const result = await service.resolveTaskResourcePermissions(
        'ns-1',
        'user-1',
        ['live-child', 'orphan', 'cycle-a'],
      );

      expect(result.liveResourceIds).toEqual(new Set(['live-child']));
      expect(result.permissions).toBe(permMap);
    });
  });
});
