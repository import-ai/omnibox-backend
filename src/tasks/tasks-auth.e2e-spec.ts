import { HttpStatus } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ResourcePermission } from 'omniboxd/permissions/resource-permission.enum';
import { ResourceType } from 'omniboxd/resources/entities/resource.entity';
import { Task, TaskStatus } from 'omniboxd/tasks/tasks.entity';
import { TestClient } from 'test/test-client';
import { Repository } from 'typeorm';

describe('Tasks API authorization (e2e)', () => {
  let ownerClient: TestClient;
  let outsiderClient: TestClient;
  let adminClient: TestClient;
  let viewerClient: TestClient;
  let editorClient: TestClient;
  let noAccessClient: TestClient;
  let taskRepo: Repository<Task>;
  let privateRootId: string;
  let teamRootId: string;
  let uid = 0;

  const uniqueName = (base: string) => `${base} ${++uid}`;
  const nsId = () => ownerClient.namespace.id;

  const invite = async (
    invitee: TestClient,
    role: 'admin' | 'member',
    rootPermission: ResourcePermission,
  ) => {
    const invitation = await ownerClient
      .post(`/api/v1/namespaces/${nsId()}/invitations`)
      .send({ namespaceRole: role, rootPermission })
      .expect(HttpStatus.CREATED);
    await invitee
      .post(
        `/api/v1/namespaces/${nsId()}/invitations/${invitation.body.id}/accept`,
      )
      .expect(HttpStatus.CREATED);
    await ownerClient
      .delete(`/api/v1/namespaces/${nsId()}/invitations/${invitation.body.id}`)
      .expect(HttpStatus.OK);
  };

  const createDoc = async (
    as: TestClient,
    parentId: string,
    name = uniqueName('Doc'),
  ): Promise<string> => {
    const res = await as
      .post(`/api/v1/namespaces/${nsId()}/resources`)
      .send({
        name,
        resourceType: ResourceType.DOC,
        parentId,
        content: 'secret body',
      })
      .expect(HttpStatus.CREATED);
    return res.body.id;
  };

  const addTask = async (overrides: Partial<Task>): Promise<Task> => {
    return await taskRepo.save(
      taskRepo.create({
        namespaceId: nsId(),
        userId: ownerClient.user.id,
        function: 'collect_url',
        input: { url: 'https://example.com/article' },
        payload: null,
        status: TaskStatus.PENDING,
        ...overrides,
      }),
    );
  };

  beforeAll(async () => {
    ownerClient = await TestClient.create();
    outsiderClient = await TestClient.create();
    adminClient = await TestClient.create();
    viewerClient = await TestClient.create();
    editorClient = await TestClient.create();
    noAccessClient = await TestClient.create();
    taskRepo = ownerClient.app.get<Repository<Task>>(getRepositoryToken(Task));

    teamRootId = ownerClient.namespace.root_resource_id;
    privateRootId = (
      await ownerClient
        .get(`/api/v1/namespaces/${nsId()}/private`)
        .expect(HttpStatus.OK)
    ).body.id;

    await invite(adminClient, 'admin', ResourcePermission.CAN_VIEW);
    await invite(viewerClient, 'member', ResourcePermission.CAN_VIEW);
    await invite(editorClient, 'member', ResourcePermission.CAN_EDIT);
    await invite(noAccessClient, 'member', ResourcePermission.NO_ACCESS);
  });

  afterAll(async () => {
    await noAccessClient?.close();
    await editorClient?.close();
    await viewerClient?.close();
    await adminClient?.close();
    await outsiderClient?.close();
    await ownerClient?.close();
  });

  describe('cross-namespace isolation', () => {
    it('rejects a non-member across all 6 task endpoints with 403 and mutates nothing', async () => {
      const docId = await createDoc(ownerClient, privateRootId);
      const pendingTask = await addTask({
        resourceId: docId,
        payload: { resource_id: docId },
        status: TaskStatus.PENDING,
      });
      const failedTask = await addTask({
        resourceId: docId,
        payload: { resource_id: docId },
        status: TaskStatus.ERROR,
        endedAt: new Date(),
      });

      const listRes = await outsiderClient
        .get(`/api/v1/namespaces/${nsId()}/tasks`)
        .expect(HttpStatus.FORBIDDEN);
      expect(listRes.body.code).toBe('not_authorized');

      const getRes = await outsiderClient
        .get(`/api/v1/namespaces/${nsId()}/tasks/${pendingTask.id}`)
        .expect(HttpStatus.FORBIDDEN);
      expect(getRes.body.code).toBe('not_authorized');

      const cancelRes = await outsiderClient
        .patch(`/api/v1/namespaces/${nsId()}/tasks/${pendingTask.id}/cancel`)
        .expect(HttpStatus.FORBIDDEN);
      expect(cancelRes.body.code).toBe('not_authorized');

      const deleteRes = await outsiderClient
        .delete(`/api/v1/namespaces/${nsId()}/tasks/${pendingTask.id}`)
        .expect(HttpStatus.FORBIDDEN);
      expect(deleteRes.body.code).toBe('not_authorized');

      const rerunRes = await outsiderClient
        .post(`/api/v1/namespaces/${nsId()}/tasks/${failedTask.id}/rerun`)
        .expect(HttpStatus.FORBIDDEN);
      expect(rerunRes.body.code).toBe('not_authorized');

      const resourceTasksRes = await outsiderClient
        .get(`/api/v1/namespaces/${nsId()}/resources/${docId}/tasks`)
        .expect(HttpStatus.FORBIDDEN);
      expect(resourceTasksRes.body.code).toBe('not_authorized');

      const reloaded = await taskRepo.findOneOrFail({
        where: { id: pendingTask.id },
        withDeleted: true,
      });
      expect(reloaded.status).toBe(TaskStatus.PENDING);
      expect(reloaded.canceledAt).toBeNull();
      expect(reloaded.deletedAt).toBeNull();
    });

    it('returns 404 when a member probes another namespace task id under their own namespace', async () => {
      const docId = await createDoc(ownerClient, privateRootId);
      const task = await addTask({
        resourceId: docId,
        payload: { resource_id: docId },
        status: TaskStatus.ERROR,
        endedAt: new Date(),
      });
      const otherNs = outsiderClient.namespace.id;

      const requests: Array<() => ReturnType<typeof outsiderClient.get>> = [
        () =>
          outsiderClient.get(`/api/v1/namespaces/${otherNs}/tasks/${task.id}`),
        () =>
          outsiderClient.patch(
            `/api/v1/namespaces/${otherNs}/tasks/${task.id}/cancel`,
          ),
        () =>
          outsiderClient.delete(
            `/api/v1/namespaces/${otherNs}/tasks/${task.id}`,
          ),
        () =>
          outsiderClient.post(
            `/api/v1/namespaces/${otherNs}/tasks/${task.id}/rerun`,
          ),
      ];
      for (const makeReq of requests) {
        const res = await makeReq().expect(HttpStatus.NOT_FOUND);
        expect(res.body.code).toBe('task_not_found');
      }
    });
  });

  describe('task list scoping and capability flags', () => {
    it('isolates member task list to own tasks and rejects querying another userId', async () => {
      const ownerDoc = await createDoc(ownerClient, privateRootId);
      const ownerTask = await addTask({
        userId: ownerClient.user.id,
        resourceId: ownerDoc,
        payload: { resource_id: ownerDoc },
        status: TaskStatus.PENDING,
      });
      const viewerPrivateRootId = (
        await viewerClient
          .get(`/api/v1/namespaces/${nsId()}/private`)
          .expect(HttpStatus.OK)
      ).body.id;
      const viewerDoc = await createDoc(viewerClient, viewerPrivateRootId);
      const viewerTask = await addTask({
        userId: viewerClient.user.id,
        resourceId: viewerDoc,
        payload: { resource_id: viewerDoc },
        status: TaskStatus.PENDING,
      });

      const listRes = await viewerClient
        .get(`/api/v1/namespaces/${nsId()}/tasks?limit=100`)
        .expect(HttpStatus.OK);
      const ids = (listRes.body.tasks as Array<{ id: string }>).map(
        (t) => t.id,
      );
      expect(ids).toContain(viewerTask.id);
      expect(ids).not.toContain(ownerTask.id);

      const forbiddenRes = await viewerClient
        .get(`/api/v1/namespaces/${nsId()}/tasks?userId=${ownerClient.user.id}`)
        .expect(HttpStatus.FORBIDDEN);
      expect(forbiddenRes.body.code).toBe('not_authorized');
    });

    it('lets owner/admin list namespace tasks, redacts unauthorized entries, and strips delivery_next_tasks', async () => {
      const viewerPrivateRootId = (
        await viewerClient
          .get(`/api/v1/namespaces/${nsId()}/private`)
          .expect(HttpStatus.OK)
      ).body.id;
      const viewerPrivateDoc = await createDoc(
        viewerClient,
        viewerPrivateRootId,
      );
      const viewerDeletedDoc = await createDoc(
        viewerClient,
        viewerPrivateRootId,
      );
      const teamDoc = await createDoc(ownerClient, teamRootId);

      const viewerPrivatePending = await addTask({
        userId: viewerClient.user.id,
        resourceId: viewerPrivateDoc,
        payload: {
          resource_id: viewerPrivateDoc,
          trace_headers: { traceparent: '00-hidden-trace' },
          delivery_next_tasks: [
            {
              function: 'upsert_index',
              input: { text: 'SECRET_PRIVATE_BODY' },
            },
          ],
          conversation_id: 'secret-conv-private',
          message_id: 'secret-msg-private',
          user: { options: { secret_opt: 'SECRET_USER_OPTION' } },
        },
        status: TaskStatus.PENDING,
      });
      const viewerPrivateFailed = await addTask({
        userId: viewerClient.user.id,
        resourceId: viewerPrivateDoc,
        payload: {
          resource_id: viewerPrivateDoc,
          delivery_next_tasks: [{ input: { text: 'SECRET_FAILED_BODY' } }],
        },
        status: TaskStatus.ERROR,
        endedAt: new Date(),
      });
      const viewerDeletedDocTask = await addTask({
        userId: viewerClient.user.id,
        resourceId: viewerDeletedDoc,
        payload: {
          resource_id: viewerDeletedDoc,
          delivery_next_tasks: [{ input: { text: 'SECRET_DELETED_BODY' } }],
          source: 'deleted-secret-source',
        },
        status: TaskStatus.ERROR,
        endedAt: new Date(),
      });
      await viewerClient
        .delete(`/api/v1/namespaces/${nsId()}/resources/${viewerDeletedDoc}`)
        .expect(HttpStatus.OK);

      const teamPending = await addTask({
        userId: ownerClient.user.id,
        resourceId: teamDoc,
        payload: {
          resource_id: teamDoc,
          trace_headers: { traceparent: '00-team-trace' },
          delivery_next_tasks: [{ input: { text: 'INTERNAL_TEAM_NEXT_TASK' } }],
          source: 'team-upload',
        },
        status: TaskStatus.PENDING,
      });
      const teamFailed = await addTask({
        userId: ownerClient.user.id,
        resourceId: teamDoc,
        payload: { resource_id: teamDoc },
        status: TaskStatus.ERROR,
        endedAt: new Date(),
      });
      const viewerPersonalMemory = await addTask({
        userId: viewerClient.user.id,
        function: 'update_memory',
        resourceId: undefined,
        payload: {
          conversation_id: 'secret-conv-memory',
          message_id: 'secret-msg-memory',
          delivery_next_tasks: [{ input: { text: 'SECRET_MEMORY_BODY' } }],
          user: { options: { secret: 'SECRET_MEMORY_OPT' } },
        },
        status: TaskStatus.ERROR,
        endedAt: new Date(),
      });
      const ownerPersonalMemory = await addTask({
        userId: ownerClient.user.id,
        function: 'update_memory',
        resourceId: undefined,
        payload: {
          conversation_id: 'owner-conv-1',
          delivery_next_tasks: [{ input: { text: 'OWNER_INTERNAL_NEXT' } }],
        },
        status: TaskStatus.ERROR,
        endedAt: new Date(),
      });

      // Owner sees all tasks, but unauthorized tasks are strictly redacted
      const ownerList = await ownerClient
        .get(`/api/v1/namespaces/${nsId()}/tasks?limit=100`)
        .expect(HttpStatus.OK);
      const ownerById = new Map<string, any>(
        ownerList.body.tasks.map((t: any) => [t.id, t]),
      );

      for (const redactedId of [
        viewerPrivatePending.id,
        viewerPrivateFailed.id,
        viewerDeletedDocTask.id,
        viewerPersonalMemory.id,
      ]) {
        const entry = ownerById.get(redactedId);
        expect(entry).toMatchObject({
          id: redactedId,
          attrs: null,
          can_redirect: false,
          can_cancel: false,
          can_rerun: false,
        });
        expect(entry).not.toHaveProperty('resource_id');
      }

      const ownerSerialized = JSON.stringify(ownerList.body.tasks);
      for (const secret of [
        viewerPrivateDoc,
        viewerDeletedDoc,
        'SECRET_PRIVATE_BODY',
        'SECRET_FAILED_BODY',
        'SECRET_DELETED_BODY',
        'SECRET_MEMORY_BODY',
        'secret-conv-private',
        'secret-msg-private',
        'secret-conv-memory',
        'secret-msg-memory',
        'SECRET_USER_OPTION',
        'SECRET_MEMORY_OPT',
        'deleted-secret-source',
        'INTERNAL_TEAM_NEXT_TASK',
        'OWNER_INTERNAL_NEXT',
      ]) {
        expect(ownerSerialized).not.toContain(secret);
      }

      const ownerTeamPending = ownerById.get(teamPending.id);
      expect(ownerTeamPending).toMatchObject({
        resource_id: teamDoc,
        attrs: { resource_id: teamDoc, source: 'team-upload' },
        can_redirect: true,
        can_cancel: true,
        can_rerun: false,
      });
      expect(ownerTeamPending.attrs).not.toHaveProperty('delivery_next_tasks');
      expect(ownerTeamPending.attrs).not.toHaveProperty('trace_headers');

      expect(ownerById.get(teamFailed.id)).toMatchObject({
        resource_id: teamDoc,
        can_redirect: true,
        can_cancel: false,
        can_rerun: true,
      });
      expect(ownerById.get(ownerPersonalMemory.id)).toMatchObject({
        attrs: { conversation_id: 'owner-conv-1' },
        can_redirect: false,
        can_cancel: false,
        can_rerun: true,
      });

      // Admin has CAN_VIEW on teamDoc -> sees teamDoc metadata (without delivery_next_tasks),
      // while unauthorized viewer tasks are redacted
      const adminList = await adminClient
        .get(`/api/v1/namespaces/${nsId()}/tasks?limit=100`)
        .expect(HttpStatus.OK);
      const adminById = new Map<string, any>(
        adminList.body.tasks.map((t: any) => [t.id, t]),
      );
      expect(adminById.get(teamPending.id)).toMatchObject({
        resource_id: teamDoc,
        attrs: { resource_id: teamDoc, source: 'team-upload' },
        can_redirect: true,
        can_cancel: false,
        can_rerun: false,
      });
      expect(adminById.get(teamFailed.id)).toMatchObject({
        resource_id: teamDoc,
        can_redirect: true,
        can_cancel: false,
        can_rerun: false,
      });
      expect(adminById.get(viewerPrivatePending.id)).toMatchObject({
        attrs: null,
        can_redirect: false,
        can_cancel: false,
        can_rerun: false,
      });
      expect(adminById.get(viewerPrivatePending.id)).not.toHaveProperty(
        'resource_id',
      );
    });
  });

  describe('in-namespace permission matrix', () => {
    it('enforces CAN_VIEW for reads and CAN_EDIT for mutations on live resource tasks', async () => {
      const teamDoc = await createDoc(ownerClient, teamRootId);
      const pendingTask = await addTask({
        resourceId: teamDoc,
        payload: { resource_id: teamDoc },
        status: TaskStatus.PENDING,
      });
      const failedTask = await addTask({
        resourceId: teamDoc,
        payload: { resource_id: teamDoc },
        status: TaskStatus.ERROR,
        endedAt: new Date(),
      });

      // NO_ACCESS: blocked on all endpoints
      await noAccessClient
        .get(`/api/v1/namespaces/${nsId()}/tasks/${pendingTask.id}`)
        .expect(HttpStatus.FORBIDDEN);
      await noAccessClient
        .get(`/api/v1/namespaces/${nsId()}/resources/${teamDoc}/tasks`)
        .expect(HttpStatus.FORBIDDEN);
      await noAccessClient
        .patch(`/api/v1/namespaces/${nsId()}/tasks/${pendingTask.id}/cancel`)
        .expect(HttpStatus.FORBIDDEN);
      await noAccessClient
        .post(`/api/v1/namespaces/${nsId()}/tasks/${failedTask.id}/rerun`)
        .expect(HttpStatus.FORBIDDEN);
      await noAccessClient
        .delete(`/api/v1/namespaces/${nsId()}/tasks/${pendingTask.id}`)
        .expect(HttpStatus.FORBIDDEN);

      // CAN_VIEW: reads allowed, mutations forbidden
      await viewerClient
        .get(`/api/v1/namespaces/${nsId()}/tasks/${pendingTask.id}`)
        .expect(HttpStatus.OK);
      await viewerClient
        .get(`/api/v1/namespaces/${nsId()}/resources/${teamDoc}/tasks`)
        .expect(HttpStatus.OK);
      await viewerClient
        .patch(`/api/v1/namespaces/${nsId()}/tasks/${pendingTask.id}/cancel`)
        .expect(HttpStatus.FORBIDDEN);
      await viewerClient
        .post(`/api/v1/namespaces/${nsId()}/tasks/${failedTask.id}/rerun`)
        .expect(HttpStatus.FORBIDDEN);
      await viewerClient
        .delete(`/api/v1/namespaces/${nsId()}/tasks/${pendingTask.id}`)
        .expect(HttpStatus.FORBIDDEN);

      // CAN_EDIT: reads and mutations allowed
      await editorClient
        .get(`/api/v1/namespaces/${nsId()}/tasks/${pendingTask.id}`)
        .expect(HttpStatus.OK);
      await editorClient
        .patch(`/api/v1/namespaces/${nsId()}/tasks/${pendingTask.id}/cancel`)
        .expect(HttpStatus.OK);
      await editorClient
        .post(`/api/v1/namespaces/${nsId()}/tasks/${failedTask.id}/rerun`)
        .expect(HttpStatus.CREATED);
      await editorClient
        .delete(`/api/v1/namespaces/${nsId()}/tasks/${pendingTask.id}`)
        .expect(HttpStatus.OK);
    });

    it('restricts non-resource personal tasks and deleted-resource tasks to the task creator only', async () => {
      const personalTask = await addTask({
        userId: ownerClient.user.id,
        function: 'upsert_message_index',
        resourceId: undefined,
        payload: null,
        status: TaskStatus.ERROR,
        endedAt: new Date(),
      });

      const deletedDoc = await createDoc(ownerClient, teamRootId);
      const deletedDocTask = await addTask({
        userId: ownerClient.user.id,
        resourceId: deletedDoc,
        payload: { resource_id: deletedDoc },
        status: TaskStatus.ERROR,
        endedAt: new Date(),
      });
      await ownerClient
        .delete(`/api/v1/namespaces/${nsId()}/resources/${deletedDoc}`)
        .expect(HttpStatus.OK);

      // Even an editor with CAN_EDIT on teamRoot cannot read or mutate these
      for (const task of [personalTask, deletedDocTask]) {
        await editorClient
          .get(`/api/v1/namespaces/${nsId()}/tasks/${task.id}`)
          .expect(HttpStatus.FORBIDDEN);
        await editorClient
          .patch(`/api/v1/namespaces/${nsId()}/tasks/${task.id}/cancel`)
          .expect(HttpStatus.FORBIDDEN);
        await editorClient
          .post(`/api/v1/namespaces/${nsId()}/tasks/${task.id}/rerun`)
          .expect(HttpStatus.FORBIDDEN);
        await editorClient
          .delete(`/api/v1/namespaces/${nsId()}/tasks/${task.id}`)
          .expect(HttpStatus.FORBIDDEN);
      }

      // Creator can read, rerun, and delete both
      for (const task of [personalTask, deletedDocTask]) {
        await ownerClient
          .get(`/api/v1/namespaces/${nsId()}/tasks/${task.id}`)
          .expect(HttpStatus.OK);
        await ownerClient
          .post(`/api/v1/namespaces/${nsId()}/tasks/${task.id}/rerun`)
          .expect(HttpStatus.CREATED);
        await ownerClient
          .delete(`/api/v1/namespaces/${nsId()}/tasks/${task.id}`)
          .expect(HttpStatus.OK);
      }
    });
  });
});
