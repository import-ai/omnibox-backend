import { HttpException, HttpStatus, MessageEvent } from '@nestjs/common';
import { AgentStream } from 'omniboxd/agent-stream-hooks/agent-stream-hooks.interface';
import { behaviorContext } from 'omniboxd/behavior/behavior-context';
import { AppException } from 'omniboxd/common/exceptions/app.exception';
import {
  MessageStatus,
  OpenAIMessageRole,
} from 'omniboxd/messages/entities/message.entity';
import { ResourceType } from 'omniboxd/resources/entities/resource.entity';
import { ShareType } from 'omniboxd/shares/entities/share.entity';
import {
  type ConversationSubmission,
  ConversationSubmissions,
  submissionFingerprint,
} from 'omniboxd/wizard/conversation-submissions';
import { AgentRequestChannel } from 'omniboxd/wizard/dto/agent-request.dto';
import { OpenWizardController } from 'omniboxd/wizard/open.wizard.controller';
import { OpenWizardService } from 'omniboxd/wizard/open.wizard.service';
import { IS_SAVE_PENDING, saveGateKey } from 'omniboxd/wizard/save-gate';
import {
  collectPausedResumeBehaviors,
  StreamService,
  wizardHistory,
} from 'omniboxd/wizard/stream.service';
import { getStreamKey } from 'omniboxd/wizard/stream-key';
import { WizardController } from 'omniboxd/wizard/wizard.controller';
import { Observable, of } from 'rxjs';

function createService(mocks: {
  configService?: { get: jest.Mock };
  wizardApiService?: Record<string, jest.Mock>;
  messagesService?: Record<string, jest.Mock>;
  conversationsService?: Record<string, jest.Mock>;
  visibleResourcesService?: Record<string, jest.Mock>;
  sharedResourcesService?: Record<string, jest.Mock>;
  resourcesService?: Record<string, jest.Mock>;
  traceService?: Record<string, jest.Mock>;
  behaviorService?: Record<string, jest.Mock>;
  agentStreamHooks?: Record<string, jest.Mock>;
}) {
  return new StreamService(
    (mocks.configService ?? { get: jest.fn() }) as any,
    (mocks.wizardApiService ?? {
      resolveAgentTarget: jest
        .fn()
        .mockResolvedValue({ baseUrl: 'http://wizard', target: 'core' }),
    }) as any,
    (mocks.messagesService ?? {
      indexFinalAssistant: jest.fn().mockResolvedValue(undefined),
    }) as any,
    mocks.conversationsService as any,
    mocks.visibleResourcesService as any,
    mocks.sharedResourcesService as any,
    mocks.resourcesService as any,
    { t: jest.fn((key: string) => key) } as any,
    { mint: jest.fn(() => 'share-access-token') } as any,
    (mocks.agentStreamHooks ?? {
      onCallCompleted: jest.fn().mockResolvedValue(undefined),
      onStreamClosed: jest.fn().mockResolvedValue(undefined),
    }) as any,
    mocks.traceService as any,
    mocks.behaviorService as any,
  );
}

describe('StreamService conversation ownership', () => {
  const accessDenied = new Error('conversation access denied');

  it.each(['ask', 'write'] as const)(
    'answers %s for a foreign conversation with an error chunk and no stream',
    async (action) => {
      const conversationsService = {
        findOneForUserInNamespace: jest
          .fn()
          .mockRejectedValue(
            new AppException(
              'denied',
              'CONVERSATION_ACCESS_DENIED',
              HttpStatus.FORBIDDEN,
            ),
          ),
      };
      const service = createService({ conversationsService });
      const createAgentStream = jest.spyOn(service as any, 'createAgentStream');

      const observable = await service.createUserAgentStream(
        'user-id',
        'namespace-id',
        {
          conversation_id: 'conversation-id',
        } as any,
        'request-id',
        action,
      );
      const events: MessageEvent[] = [];
      await new Promise<void>((resolve) =>
        observable.subscribe({
          next: (event) => events.push(event),
          complete: resolve,
        }),
      );

      expect(events.map((event) => JSON.parse(event.data as string))).toEqual([
        {
          response_type: 'error',
          code: 'conversation_access_denied',
          message: 'denied',
        },
      ]);
      expect(createAgentStream).not.toHaveBeenCalled();
    },
  );

  it('rejects resume before reading stream state', async () => {
    const conversationsService = {
      findOneForUserInNamespace: jest.fn().mockRejectedValue(accessDenied),
    };
    const service = createService({ conversationsService });
    const resumeAgentStream = jest.spyOn(service as any, 'resumeAgentStream');

    await expect(
      service.resumeUserAgentStream(
        'user-id',
        'namespace-id',
        'conversation-id',
      ),
    ).rejects.toBe(accessDenied);

    expect(resumeAgentStream).not.toHaveBeenCalled();
  });

  it('reports a server-side chat error to trace with request context', async () => {
    const conversationsService = {
      findOneForUserInNamespace: jest
        .fn()
        .mockRejectedValue(
          new AppException('denied', 'CONVERSATION_ACCESS_DENIED', 403),
        ),
    };
    const traceService = {
      emitTraceEvents: jest.fn().mockResolvedValue(undefined),
    };
    const service = createService({ conversationsService, traceService });

    const observable = await service.createUserAgentStream(
      'user-id',
      'namespace-id',
      {
        conversation_id: 'conversation-id',
        channel: 'web',
      } as any,
      'request-id',
      'ask',
      undefined,
      'explicit',
      { platform: 'web' },
    );
    await new Promise<void>((resolve) =>
      observable.subscribe({ complete: resolve }),
    );

    expect(traceService.emitTraceEvents).toHaveBeenCalledWith(
      [
        {
          name: 'chat_error',
          props: expect.objectContaining({
            conversation_id: 'conversation-id',
            request_id: 'request-id',
            channel: 'web',
            stage: 'transport',
            error_category: 'forbidden',
            error_group: 'auth',
            error_code: 'conversation_access_denied',
            http_status: 403,
            error_message: 'denied',
            source: 'server',
            dedupe_key:
              'user-id:conversation-id:request-id:transport:conversation_access_denied:sending:visible',
          }),
        },
      ],
      {
        userId: 'user-id',
        platform: 'web',
        clientVersion: undefined,
        clientBuild: undefined,
      },
    );
  });

  it('does not trace expected decision control flow', async () => {
    const traceService = {
      emitTraceEvents: jest.fn().mockResolvedValue(undefined),
    };
    const service = createService({ traceService });
    const observable = service.errorChunkStream(
      new AppException('waiting', 'PENDING_INTERRUPT', 409),
      {
        conversationId: 'conversation-id',
        requestId: 'request-id',
        stage: 'transport',
      },
    );

    await new Promise<void>((resolve) =>
      observable.subscribe({ complete: resolve }),
    );

    expect(traceService.emitTraceEvents).not.toHaveBeenCalled();
  });

  it('does not emit duplicate trace events for the same request stage and code', () => {
    const traceService = {
      emitTraceEvents: jest.fn().mockResolvedValue(undefined),
    };
    const service = createService({ traceService });
    const error = new AppException('denied', 'CONVERSATION_ACCESS_DENIED', 403);
    const context = {
      userId: 'user-id',
      conversationId: 'conversation-id',
      requestId: 'request-id',
      channel: 'web',
      stage: 'stream',
    };

    (service as any).reportChatErrorTrace(error, context);
    (service as any).reportChatErrorTrace(error, context);

    expect(traceService.emitTraceEvents).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['CONVERSATION_NOT_FOUND', 404, 'not_found', 'request'],
    ['LOCAL_RUNTIME_SEQUENCE', 409, 'tool_failed', 'service'],
    ['INVALID_CLIENT_REQUEST_ID', 400, 'invalid_request', 'request'],
  ])('normalizes %s to %s/%s', (code, status, category, group) => {
    const traceService = {
      emitTraceEvents: jest.fn().mockResolvedValue(undefined),
    };
    const service = createService({ traceService });

    (service as any).reportChatErrorTrace(
      new AppException('failed', code, status),
      {
        userId: 'user-id',
        conversationId: 'conversation-id',
        requestId: `request-${code}`,
        channel: 'web',
        stage: 'stream',
      },
    );

    expect(
      traceService.emitTraceEvents.mock.calls[0][0][0].props,
    ).toMatchObject({
      error_category: category,
      error_group: group,
      error_code: code.toLowerCase(),
    });
  });

  it('does not deduplicate the same request across users or conversations', () => {
    const traceService = {
      emitTraceEvents: jest.fn().mockResolvedValue(undefined),
    };
    const service = createService({ traceService });
    const error = new AppException('denied', 'CONVERSATION_ACCESS_DENIED', 403);
    const base = {
      requestId: 'request-id',
      channel: 'web',
      stage: 'stream',
    };

    (service as any).reportChatErrorTrace(error, {
      ...base,
      userId: 'user-1',
      conversationId: 'conversation-id',
    });
    (service as any).reportChatErrorTrace(error, {
      ...base,
      userId: 'user-2',
      conversationId: 'conversation-id',
    });
    (service as any).reportChatErrorTrace(error, {
      ...base,
      userId: 'user-1',
      conversationId: 'other-conversation-id',
    });

    expect(traceService.emitTraceEvents).toHaveBeenCalledTimes(3);
  });

  it('traces the real client platform instead of the API channel', async () => {
    const conversationsService = {
      findOneForUserInNamespace: jest
        .fn()
        .mockRejectedValue(
          new AppException('denied', 'CONVERSATION_ACCESS_DENIED', 403),
        ),
    };
    const traceService = {
      emitTraceEvents: jest.fn().mockResolvedValue(undefined),
    };
    const service = createService({ conversationsService, traceService });

    const observable = await service.createUserAgentStream(
      'user-id',
      'namespace-id',
      {
        conversation_id: 'conversation-id',
        channel: 'mobile',
      } as any,
      'request-id',
      'ask',
      undefined,
      'explicit',
      { platform: 'ios', clientVersion: '0.1.56', clientBuild: '56' },
    );
    await new Promise<void>((resolve) =>
      observable.subscribe({ complete: resolve }),
    );

    expect(traceService.emitTraceEvents).toHaveBeenCalledWith(
      [
        {
          name: 'chat_error',
          props: expect.objectContaining({ channel: 'mobile' }),
        },
      ],
      {
        userId: 'user-id',
        platform: 'ios',
        clientVersion: '0.1.56',
        clientBuild: '56',
      },
    );
  });

  it('rejects cancel before mutating stream state', async () => {
    const conversationsService = {
      findOneForUserInNamespace: jest.fn().mockRejectedValue(accessDenied),
    };
    const service = createService({ conversationsService });
    const cancelAgentStream = jest.spyOn(service as any, 'cancelAgentStream');

    await expect(
      service.cancelUserAgentStream(
        'user-id',
        'namespace-id',
        'conversation-id',
      ),
    ).rejects.toBe(accessDenied);

    expect(cancelAgentStream).not.toHaveBeenCalled();
  });
});

describe('StreamService agent handler', () => {
  it('sends the persisted message creation time in bos data', async () => {
    const service = createService({});
    const createdAt = new Date('2026-07-10T08:00:00.000Z');
    (service as any).messagesService = {
      create: jest.fn().mockResolvedValue({
        id: 'message-id',
        parentId: null,
        createdAt,
        message: { role: 'assistant' },
      }),
    };
    const send = jest.fn().mockResolvedValue(undefined);
    const handler = service.agentHandler(
      'namespace-id',
      'conversation-id',
      'user-id',
      send,
    );

    await handler(
      JSON.stringify({ response_type: 'bos', role: 'assistant' }),
      {},
    );

    expect(JSON.parse(send.mock.calls[0][0])).toMatchObject({
      response_type: 'bos',
      id: 'message-id',
      created_at: createdAt.toISOString(),
    });
  });
});

describe('StreamService private_search visible resources', () => {
  it('treats shared smart folders as folders when all shared resources are exposed', async () => {
    const sharedResourcesService = {
      getAllSharedResources: jest.fn().mockResolvedValue([
        {
          id: 'smart-folder-id',
          name: 'Smart folder',
          resourceType: ResourceType.SMART_FOLDER,
        },
        {
          id: 'matched-doc-id',
          name: 'Matched doc',
          resourceType: ResourceType.DOC,
        },
      ]),
    };
    const service = createService({
      sharedResourcesService,
      resourcesService: {},
    });

    const result = await (service as any).getShareVisibleResources(
      {
        namespaceId: 'namespace-id',
      },
      [],
    );

    expect(result).toEqual([
      {
        id: 'smart-folder-id',
        name: 'Smart folder',
        type: 'folder',
      },
      {
        id: 'matched-doc-id',
        name: 'Matched doc',
        type: 'resource',
      },
    ]);
  });

  it('expands selected shared smart folders through shared resource children', async () => {
    const sharedResourcesService = {
      getAndValidateResource: jest.fn().mockResolvedValue({
        id: 'smart-folder-id',
        resourceType: ResourceType.SMART_FOLDER,
      }),
      getSharedResourceChildren: jest.fn().mockResolvedValue([
        {
          id: 'matched-doc-id',
          name: 'Matched doc',
          resourceType: ResourceType.DOC,
        },
      ]),
    };
    const resourcesService = {
      getChildren: jest.fn(),
    };
    const service = createService({
      sharedResourcesService,
      resourcesService,
    });

    const result = await (service as any).getShareVisibleResources(
      {
        namespaceId: 'namespace-id',
      },
      [
        {
          id: 'smart-folder-id',
          name: 'Smart folder',
          type: 'folder',
        },
      ],
    );

    expect(
      sharedResourcesService.getSharedResourceChildren,
    ).toHaveBeenCalledWith(
      {
        namespaceId: 'namespace-id',
      },
      'smart-folder-id',
    );
    expect(resourcesService.getChildren).not.toHaveBeenCalled();
    expect(result).toEqual([
      {
        id: 'smart-folder-id',
        name: 'Smart folder',
        type: 'folder',
        child_ids: ['matched-doc-id'],
      },
      {
        id: 'matched-doc-id',
        name: 'Matched doc',
        type: 'resource',
      },
    ]);
  });
});

describe('StreamService visible resource expansion gating', () => {
  const folderTool = {
    name: 'private_search',
    resources: [{ id: 'folder-id', name: 'Folder', type: 'folder' }],
  };

  const asUserMessage = (id: string) => ({
    id,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    parentId: null,
    message: { role: OpenAIMessageRole.USER, content: 'hello' },
    attrs: {},
  });

  function gatedService(mocks: Parameters<typeof createService>[0]) {
    const query = asUserMessage('query-id');
    const messagesService = {
      create: jest.fn().mockResolvedValue(query),
      findOne: jest.fn().mockResolvedValue(query),
      findAll: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue(query),
      updateDelta: jest.fn().mockResolvedValue({ message: {} }),
      setAnswerTiming: jest.fn().mockResolvedValue(undefined),
      indexFinalAssistant: jest.fn().mockResolvedValue(undefined),
      ...mocks.messagesService,
    };
    const service = createService({
      ...mocks,
      messagesService,
      conversationsService: {
        findOneForUserInNamespace: jest.fn().mockResolvedValue({}),
      },
    });
    jest
      .spyOn(service as any, 'resolveStreamParent')
      .mockResolvedValue(undefined);
    jest
      .spyOn(service as any, 'startRedisSession')
      .mockResolvedValue(undefined);
    jest.spyOn(service as any, 'getRedisClient').mockResolvedValue(null);
    jest.spyOn(service as any, 'isSessionCanceled').mockResolvedValue(false);
    return { service, messagesService };
  }

  async function runStream(
    mocks: Parameters<typeof createService>[0],
    body: Record<string, any>,
    mode: 'ask' | 'write' = 'ask',
  ) {
    const { service, messagesService } = gatedService(mocks);

    const observable = await service.createUserAgentStream(
      'user-id',
      'namespace-id',
      {
        conversation_id: 'conversation-id',
        query: 'hello',
        tools: [],
        ...body,
      } as any,
      'request-id',
      mode,
    );
    const chunks: any[] = [];
    await new Promise<void>((resolve) =>
      observable.subscribe({
        next: (event) => chunks.push(JSON.parse(event.data as string)),
        complete: resolve,
        error: resolve,
      }),
    );
    return { service, chunks, messagesService };
  }

  function wizardResponse() {
    return new Response('data: {"response_type":"done"}\n\n');
  }

  it('expands server-side for a core ask and passes it to the wizard', async () => {
    const resolveAgentTarget = jest.fn().mockResolvedValue({
      baseUrl: 'http://wizard',
      target: 'core',
    });
    const createAgentStream = jest.fn().mockResolvedValue(wizardResponse());
    const getVisibleResources = jest
      .fn()
      .mockResolvedValue([
        { id: 'expanded-id', name: 'Expanded', type: 'resource' },
      ]);
    await runStream(
      {
        wizardApiService: { resolveAgentTarget, createAgentStream },
        visibleResourcesService: { getVisibleResources },
      },
      { tools: [folderTool] },
    );

    expect(getVisibleResources).toHaveBeenCalledWith(
      'namespace-id',
      'user-id',
      folderTool.resources,
    );
    expect(createAgentStream).toHaveBeenCalledWith(
      'namespace-id',
      'ask',
      expect.objectContaining({
        tools: [
          expect.objectContaining({
            visible_resources: [
              { id: 'expanded-id', name: 'Expanded', type: 'resource' },
            ],
          }),
        ],
      }),
      'request-id',
      expect.any(AbortSignal),
      { baseUrl: 'http://wizard', target: 'core' },
      undefined,
    );
  });

  it('leaves an Agent 2.1 ask to the lazy resolver', async () => {
    const resolveAgentTarget = jest.fn().mockResolvedValue({
      baseUrl: 'http://wizard-pro',
      target: 'pro',
    });
    const createAgentStream = jest.fn().mockResolvedValue(wizardResponse());
    const getVisibleResources = jest.fn();
    await runStream(
      {
        wizardApiService: { resolveAgentTarget, createAgentStream },
        visibleResourcesService: { getVisibleResources },
      },
      { tools: [folderTool] },
    );

    expect(getVisibleResources).not.toHaveBeenCalled();
    const body = createAgentStream.mock.calls[0][2];
    expect(body.tools[0]).not.toHaveProperty('visible_resources');
    expect(createAgentStream).toHaveBeenCalledWith(
      'namespace-id',
      'ask',
      expect.anything(),
      'request-id',
      expect.any(AbortSignal),
      { baseUrl: 'http://wizard-pro', target: 'pro' },
      undefined,
    );
  });

  it('replaces a client-supplied list with the server expansion for a core ask', async () => {
    const clientResources = [
      { id: 'client-id', name: 'Client', type: 'resource' },
    ];
    const createAgentStream = jest.fn().mockResolvedValue(wizardResponse());
    const getVisibleResources = jest
      .fn()
      .mockResolvedValue([
        { id: 'server-id', name: 'Server', type: 'resource' },
      ]);
    await runStream(
      {
        wizardApiService: {
          resolveAgentTarget: jest
            .fn()
            .mockResolvedValue({ baseUrl: 'http://wizard', target: 'core' }),
          createAgentStream,
        },
        visibleResourcesService: { getVisibleResources },
      },
      {
        tools: [{ ...folderTool, visible_resources: clientResources }],
      },
    );

    const body = createAgentStream.mock.calls[0][2];
    expect(body.tools[0].visible_resources).toEqual([
      { id: 'server-id', name: 'Server', type: 'resource' },
    ]);
  });

  it('strips a client-supplied list from an Agent 2.1 ask', async () => {
    const createAgentStream = jest.fn().mockResolvedValue(wizardResponse());
    const getVisibleResources = jest.fn();
    await runStream(
      {
        wizardApiService: {
          resolveAgentTarget: jest
            .fn()
            .mockResolvedValue({ baseUrl: 'http://wizard-pro', target: 'pro' }),
          createAgentStream,
        },
        visibleResourcesService: { getVisibleResources },
      },
      {
        tools: [
          {
            ...folderTool,
            visible_resources: [
              { id: 'client-id', name: 'Client', type: 'resource' },
            ],
          },
        ],
      },
    );

    expect(getVisibleResources).not.toHaveBeenCalled();
    const body = createAgentStream.mock.calls[0][2];
    expect(body.tools[0]).not.toHaveProperty('visible_resources');
  });

  it('expands a write turn in openUserAgentStream without resolving a target', async () => {
    const resolveAgentTarget = jest.fn();
    const createAgentStream = jest.fn().mockResolvedValue(wizardResponse());
    const getVisibleResources = jest
      .fn()
      .mockResolvedValue([
        { id: 'expanded-id', name: 'Expanded', type: 'resource' },
      ]);
    await runStream(
      {
        wizardApiService: { resolveAgentTarget, createAgentStream },
        visibleResourcesService: { getVisibleResources },
      },
      { tools: [folderTool] },
      'write',
    );

    expect(resolveAgentTarget).not.toHaveBeenCalled();
    expect(getVisibleResources).toHaveBeenCalledWith(
      'namespace-id',
      'user-id',
      folderTool.resources,
    );
    const body = createAgentStream.mock.calls[0][2];
    expect(body.tools[0].visible_resources).toEqual([
      { id: 'expanded-id', name: 'Expanded', type: 'resource' },
    ]);
    expect(createAgentStream.mock.calls[0][5]).toBeUndefined();
  });

  it('resolves target on a share turn without expanding visible resources a second time', async () => {
    const resolveAgentTarget = jest.fn().mockResolvedValue({
      baseUrl: 'http://wizard-core',
      target: 'core',
    });
    const createAgentStream = jest.fn().mockResolvedValue(wizardResponse());
    const getVisibleResources = jest.fn();
    const sharedResourcesService = {
      getAndValidateResource: jest.fn().mockResolvedValue({
        id: 'folder-id',
        resourceType: ResourceType.SMART_FOLDER,
      }),
      getSharedResourceChildren: jest.fn().mockResolvedValue([]),
    };
    const shareTool = {
      name: 'private_search',
      resources: [{ id: 'folder-id', name: 'Folder', type: 'folder' }],
    };
    const service = createService({
      wizardApiService: { resolveAgentTarget, createAgentStream },
      visibleResourcesService: { getVisibleResources },
      sharedResourcesService,
      messagesService: {
        create: jest.fn().mockResolvedValue(asUserMessage('query-id')),
        findOne: jest.fn().mockResolvedValue(asUserMessage('query-id')),
        findAll: jest.fn().mockResolvedValue([]),
        update: jest.fn().mockResolvedValue(asUserMessage('query-id')),
        updateDelta: jest.fn().mockResolvedValue({ message: {} }),
        setAnswerTiming: jest.fn().mockResolvedValue(undefined),
        indexFinalAssistant: jest.fn().mockResolvedValue(undefined),
      },
    });
    jest
      .spyOn(service as any, 'resolveStreamParent')
      .mockResolvedValue(undefined);
    jest
      .spyOn(service as any, 'startRedisSession')
      .mockResolvedValue(undefined);
    jest.spyOn(service as any, 'getRedisClient').mockResolvedValue(null);
    jest.spyOn(service as any, 'isSessionCanceled').mockResolvedValue(false);

    const observable = await service.createShareAgentStream(
      {
        id: 'share-id',
        namespaceId: 'namespace-id',
        shareType: ShareType.ALL,
      } as any,
      {
        conversation_id: 'conversation-id',
        query: 'hello',
        tools: [shareTool],
      } as any,
      'request-id',
      'ask',
    );
    await new Promise<void>((resolve) =>
      observable.subscribe({ complete: resolve, error: resolve }),
    );

    expect(resolveAgentTarget).toHaveBeenCalledWith(
      'namespace-id',
      expect.objectContaining({ share_id: 'share-id' }),
    );
    expect(getVisibleResources).not.toHaveBeenCalled();
    expect(sharedResourcesService.getSharedResourceChildren).toHaveBeenCalled();
    expect(createAgentStream.mock.calls[0][2].tools).toEqual([
      {
        name: 'private_search',
        namespace_id: 'namespace-id',
        resources: [
          { id: 'folder-id', name: 'Folder', type: 'folder', child_ids: [] },
        ],
        visible_resources: [
          { id: 'folder-id', name: 'Folder', type: 'folder', child_ids: [] },
        ],
      },
    ]);
  });

  it('releases the turn when resolving the target fails', async () => {
    const resolveAgentTarget = jest
      .fn()
      .mockRejectedValue(
        new AppException('no credits', 'INSUFFICIENT_AGENT_CREDITS', 403),
      );
    const createAgentStream = jest.fn();
    const { service, chunks } = await runStream(
      {
        wizardApiService: { resolveAgentTarget, createAgentStream },
        visibleResourcesService: { getVisibleResources: jest.fn() },
      },
      { tools: [folderTool] },
    );

    expect(createAgentStream).not.toHaveBeenCalled();
    expect(chunks).toContainEqual(
      expect.objectContaining({
        response_type: 'error',
        code: 'INSUFFICIENT_AGENT_CREDITS',
        status: 403,
      }),
    );
    expect((service as any).agentStreamHooks.onStreamClosed).toHaveBeenCalled();
  });

  it('releases the turn when the server-side expansion fails', async () => {
    const createAgentStream = jest.fn();
    const { service, chunks } = await runStream(
      {
        wizardApiService: {
          resolveAgentTarget: jest
            .fn()
            .mockResolvedValue({ baseUrl: 'http://wizard', target: 'core' }),
          createAgentStream,
        },
        visibleResourcesService: {
          getVisibleResources: jest
            .fn()
            .mockRejectedValue(new Error('database down')),
        },
      },
      { tools: [folderTool] },
    );

    expect(createAgentStream).not.toHaveBeenCalled();
    expect(chunks).toContainEqual(
      expect.objectContaining({ response_type: 'error' }),
    );
    expect((service as any).agentStreamHooks.onStreamClosed).toHaveBeenCalled();
  });

  it('rejects the non-streaming open API turn with the preflight error', async () => {
    const notFound = new AppException(
      'Resource not found',
      'RESOURCE_NOT_FOUND',
      HttpStatus.NOT_FOUND,
    );
    const createAgentStream = jest.fn();
    const { service } = gatedService({
      wizardApiService: {
        resolveAgentTarget: jest
          .fn()
          .mockResolvedValue({ baseUrl: 'http://wizard', target: 'core' }),
        createAgentStream,
      },
      visibleResourcesService: {
        getVisibleResources: jest.fn().mockRejectedValue(notFound),
      },
    });

    const error = await service
      .chat(
        'user-id',
        'namespace-id',
        {
          conversation_id: 'conversation-id',
          query: 'hello',
          channel: 'open_api',
          tools: [folderTool],
        } as any,
        'request-id',
      )
      .then(
        () => {
          throw new Error('expected the chat to reject');
        },
        (reason: unknown) => reason,
      );

    expect(error).toBeInstanceOf(AppException);
    expect((error as AppException).code).toBe('RESOURCE_NOT_FOUND');
    expect((error as AppException).getStatus()).toBe(HttpStatus.NOT_FOUND);
    expect(createAgentStream).not.toHaveBeenCalled();
    expect((service as any).agentStreamHooks.onStreamClosed).toHaveBeenCalled();
  });

  it('leaves an in-stream wizard error to the chunk merge', async () => {
    const { service } = gatedService({
      wizardApiService: {
        resolveAgentTarget: jest
          .fn()
          .mockResolvedValue({ baseUrl: 'http://wizard', target: 'core' }),
        createAgentStream: jest
          .fn()
          .mockResolvedValue(
            new Response(
              'data: {"response_type":"error","message":"wizard failed"}\n\n',
            ),
          ),
      },
      visibleResourcesService: {
        getVisibleResources: jest.fn().mockResolvedValue([]),
      },
    });

    const chunks = await service.chat(
      'user-id',
      'namespace-id',
      {
        conversation_id: 'conversation-id',
        query: 'hello',
        channel: 'open_api',
        tools: [folderTool],
      } as any,
      'request-id',
    );

    const error = chunks.find((chunk: any) => chunk.response_type === 'error');
    expect(error).toMatchObject({
      response_type: 'error',
      message: 'wizard failed',
    });
    expect(error).not.toHaveProperty('status');
  });
});

describe('StreamService parent resolution', () => {
  const request = {
    conversation_id: 'conversation-id',
    query: 'hello',
    tools: [],
  };

  function serviceWith(messagesService: Record<string, jest.Mock>) {
    const service = createService({ messagesService });
    jest.spyOn(service as any, 'getRedisClient').mockResolvedValue(null);
    return service;
  }

  it('follows the latest message inside the conversation lock', async () => {
    const messagesService = {
      findLatest: jest.fn().mockResolvedValue({
        id: 'latest-id',
        conversationId: 'conversation-id',
        message: { role: 'assistant' },
      }),
      findOneInConversation: jest.fn(),
    };
    const service = serviceWith(messagesService);

    await expect(
      (service as any).resolveStreamParent(
        'namespace-id',
        request,
        'user-id',
        '',
        'latest',
      ),
    ).resolves.toBe('latest-id');

    expect(messagesService.findLatest).toHaveBeenCalledWith(
      'user-id',
      'conversation-id',
    );
    expect(messagesService.findOneInConversation).not.toHaveBeenCalled();
  });

  it('puts a new question beside a latest question whose reply never came', async () => {
    const answer = {
      id: 'answer-id',
      conversationId: 'conversation-id',
      message: { role: 'assistant' },
      attrs: {},
    };
    const messagesService = {
      findLatest: jest.fn().mockResolvedValue({
        id: 'unanswered-id',
        parentId: 'answer-id',
        conversationId: 'conversation-id',
        message: { role: 'user' },
        attrs: {},
      }),
      findOneInConversation: jest.fn().mockResolvedValue(answer),
    };
    const service = serviceWith(messagesService);

    await expect(
      (service as any).resolveStreamParent(
        'namespace-id',
        request,
        'user-id',
        '',
        'latest',
      ),
    ).resolves.toBe('answer-id');

    expect(messagesService.findOneInConversation).toHaveBeenCalledWith(
      'answer-id',
      'conversation-id',
      'user-id',
    );
  });

  it('starts a new root beside a first question whose reply never came', async () => {
    const messagesService = {
      findLatest: jest.fn().mockResolvedValue({
        id: 'unanswered-id',
        parentId: null,
        conversationId: 'conversation-id',
        message: { role: 'user' },
        attrs: {},
      }),
      findOneInConversation: jest.fn(),
    };
    const service = serviceWith(messagesService);

    await expect(
      (service as any).resolveStreamParent(
        'namespace-id',
        request,
        'user-id',
        '',
        'latest',
      ),
    ).resolves.toBeUndefined();

    expect(messagesService.findOneInConversation).not.toHaveBeenCalled();
  });

  it('keeps an explicit parent instead of replacing it with the latest message', async () => {
    const messagesService = {
      findLatest: jest.fn(),
      findOneInConversation: jest.fn().mockResolvedValue({
        id: 'parent-id',
        conversationId: 'conversation-id',
        message: { role: 'user' },
      }),
    };
    const service = serviceWith(messagesService);

    await expect(
      (service as any).resolveStreamParent(
        'namespace-id',
        { ...request, parent_message_id: 'parent-id' },
        'user-id',
        '',
        'explicit',
      ),
    ).resolves.toBe('parent-id');

    expect(messagesService.findLatest).not.toHaveBeenCalled();
  });

  it('rejects a normal reply while the latest message waits for a decision', async () => {
    const messagesService = {
      findLatest: jest.fn().mockResolvedValue({
        id: 'interrupt-id',
        conversationId: 'conversation-id',
        message: { role: 'assistant' },
        attrs: {
          tool_call: { interrupts: [{ id: 'call-1' }, { id: 'call-2' }] },
        },
      }),
    };
    const service = serviceWith(messagesService);

    const error = await (service as any)
      .resolveStreamParent('namespace-id', request, 'user-id', '', 'latest')
      .catch((e: unknown) => e);

    expect(error).toMatchObject({ code: 'PENDING_INTERRUPT' });
    expect(error.getResponse()).toMatchObject({
      code: 'pending_interrupt',
      message_id: 'interrupt-id',
      interrupt_count: 2,
    });
  });

  it('allows a decision to resume a pending interrupt', async () => {
    const messagesService = {
      findOneInConversation: jest.fn().mockResolvedValue({
        id: 'interrupt-id',
        conversationId: 'conversation-id',
        message: { role: 'assistant' },
        attrs: { tool_call: { interrupts: [{ id: 'call-1' }] } },
      }),
      hasChildren: jest.fn().mockResolvedValue(false),
    };
    const service = serviceWith(messagesService);

    await expect(
      (service as any).resolveStreamParent(
        'namespace-id',
        {
          ...request,
          parent_message_id: 'interrupt-id',
          tool_call: { decisions: [{ type: 'approve' }] },
        },
        'user-id',
        '',
        'explicit',
      ),
    ).resolves.toBe('interrupt-id');
  });

  it('does not join an in-memory session that is already streaming', async () => {
    const service = serviceWith({});
    (service as any).streamSessions.set(
      'user:user-id:namespace-id:conversation-id',
      {
        finished: false,
      },
    );

    await expect(
      (service as any).createAgentStream(
        'namespace-id',
        request,
        'request-id',
        'ask',
        'user-id',
      ),
    ).rejects.toMatchObject({ code: 'CONVERSATION_BUSY' });
  });

  function lockedServiceWith(messagesService: Record<string, jest.Mock>) {
    const service = createService({ messagesService });
    jest
      .spyOn(service, 'acquireConversationLock')
      .mockResolvedValue(jest.fn().mockResolvedValue(undefined));
    jest
      .spyOn(service as any, 'claimStreamActive')
      .mockResolvedValue(undefined);
    return service;
  }

  const interruptMessage = {
    id: 'interrupt-id',
    conversationId: 'conversation-id',
    message: { role: 'assistant' },
    attrs: { tool_call: { interrupts: [{ id: 'call-1' }] } },
  };
  const decisionRequest = {
    ...request,
    parent_message_id: 'interrupt-id',
    tool_call: { decisions: [{ type: 'reject', end_turn: true }] },
  };

  it('resumes an interrupt nobody has decided yet', async () => {
    const messagesService = {
      findOneInConversation: jest.fn().mockResolvedValue(interruptMessage),
      hasChildren: jest.fn().mockResolvedValue(false),
      update: jest.fn(),
    };
    const service = lockedServiceWith(messagesService);

    await expect(
      (service as any).resolveStreamParent(
        'namespace-id',
        decisionRequest,
        'user-id',
        '',
        'explicit',
      ),
    ).resolves.toBe('interrupt-id');
    expect(messagesService.hasChildren).toHaveBeenCalledWith(
      'interrupt-id',
      'conversation-id',
    );
    expect(messagesService.update).not.toHaveBeenCalled();
  });

  it('refuses to decide an interrupt that already has a reply', async () => {
    const service = lockedServiceWith({
      findOneInConversation: jest.fn().mockResolvedValue(interruptMessage),
      hasChildren: jest.fn().mockResolvedValue(true),
    });

    const error = await (service as any)
      .resolveStreamParent(
        'namespace-id',
        decisionRequest,
        'user-id',
        '',
        'explicit',
      )
      .catch((e: unknown) => e);

    expect(error).toMatchObject({ code: 'INTERRUPT_ALREADY_DECIDED' });
    expect(error.getStatus()).toBe(HttpStatus.CONFLICT);
    expect(error.getResponse()).toMatchObject({
      code: 'interrupt_already_decided',
      message_id: 'interrupt-id',
    });
  });

  it('sends an already decided interrupt to the web as an error chunk', async () => {
    const service = createService({
      conversationsService: {
        findOneForUserInNamespace: jest.fn().mockResolvedValue({}),
      },
      messagesService: {
        findOneInConversation: jest.fn().mockResolvedValue(interruptMessage),
        hasChildren: jest.fn().mockResolvedValue(true),
      },
    });
    jest
      .spyOn(service, 'acquireConversationLock')
      .mockResolvedValue(jest.fn().mockResolvedValue(undefined));

    const observable = await service.createUserAgentStream(
      'user-id',
      'namespace-id',
      decisionRequest as any,
      'request-id',
      'ask',
    );

    await expect(chunksOf(observable)).resolves.toEqual([
      expect.objectContaining({
        response_type: 'error',
        code: 'interrupt_already_decided',
        message_id: 'interrupt-id',
      }),
    ]);
  });

  describe('decisions that were not applied', () => {
    const decision = {
      id: 'decision-d',
      parentId: 'interrupt-id',
      conversationId: 'conversation-id',
      message: { role: 'user', content: '' },
      attrs: {
        tool_call: {
          decisions: [{ type: 'reject' }, { type: 'reject' }],
        },
      },
    };
    const failedReply = {
      id: 'failed-f',
      parentId: 'decision-d',
      conversationId: 'conversation-id',
      status: 'failed',
      message: { role: 'assistant', content: '' },
      attrs: { error_message: 'fetch failed' },
    };
    const toolResult = {
      id: 'tool-t',
      parentId: 'decision-d',
      status: 'success',
      message: { role: 'tool', content: 'rejected' },
      attrs: {},
    };

    function serviceWithMessages(
      messagesService: Record<string, jest.Mock>,
      lock?: Promise<unknown>,
    ) {
      const service = createService({ messagesService });
      jest
        .spyOn(service, 'acquireConversationLock')
        .mockImplementation(async () => {
          await lock;
          return jest.fn().mockResolvedValue(undefined);
        });
      jest
        .spyOn(service as any, 'claimStreamActive')
        .mockResolvedValue(undefined);
      return service;
    }

    const resolve = (
      service: StreamService,
      body: object,
      mode: 'latest' | 'explicit' = 'explicit',
    ) =>
      (service as any).resolveStreamParent(
        'namespace-id',
        { ...request, ...body },
        'user-id',
        '',
        mode,
      );
    const decisionsUnder = (parentId: string) => ({
      parent_message_id: parentId,
      tool_call: { decisions: [{ type: 'reject', end_turn: true }] },
    });

    it('refuses to resume a decision that already has a tool result', async () => {
      const update = jest.fn();
      const service = serviceWithMessages({
        findOneInConversation: jest.fn().mockResolvedValue(decision),
        findChildren: jest.fn().mockResolvedValue([toolResult]),
        update,
      });

      const error = await resolve(service, decisionsUnder('decision-d')).catch(
        (e: unknown) => e,
      );

      expect(error.getResponse()).toMatchObject({
        code: 'interrupt_already_decided',
        message_id: 'decision-d',
      });
      expect(update).not.toHaveBeenCalled();
    });

    it('resumes again a decision whose resume only left a failed reply', async () => {
      const stored = {
        ...decision,
        attrs: {
          tool_call: {
            decisions: [{ type: 'reject' }],
          },
        },
      };
      const service = serviceWithMessages({
        findOneInConversation: jest.fn().mockResolvedValue(stored),
        findChildren: jest.fn().mockResolvedValue([failedReply]),
        update: jest.fn((_id, _namespaceId, _conversationId, dto) =>
          Promise.resolve({ ...stored, attrs: dto.attrs }),
        ),
      });

      await expect(
        resolve(service, decisionsUnder('decision-d')),
      ).resolves.toBe('decision-d');
    });

    it('refuses a resume that waited behind another client resuming it', async () => {
      let release!: () => void;
      const lock = new Promise<void>((resolve) => (release = resolve));
      const children: object[] = [];
      const findChildren = jest.fn(() => Promise.resolve(children));
      const service = serviceWithMessages(
        {
          findOneInConversation: jest.fn().mockResolvedValue(decision),
          findChildren,
        },
        lock,
      );

      const parent = resolve(service, decisionsUnder('decision-d')).catch(
        (e: unknown) => e,
      );
      await Promise.resolve();
      // The other client's resume finishes while this request waits.
      children.push(toolResult);
      release();

      expect((await parent).getResponse()).toMatchObject({
        code: 'interrupt_already_decided',
      });
    });

    it.each([
      ['latest', {}, { findLatest: jest.fn().mockResolvedValue(failedReply) }],
      [
        'explicit',
        { parent_message_id: 'failed-f' },
        {
          findOneInConversation: jest.fn((id: string) =>
            Promise.resolve(id === 'failed-f' ? failedReply : decision),
          ),
        },
      ],
      [
        'explicit',
        { parent_message_id: 'answer-1', follow_latest: true },
        {
          findOneInConversation: jest.fn((id: string) =>
            Promise.resolve(
              id === 'answer-1'
                ? { id: 'answer-1', message: { role: 'assistant' }, attrs: {} }
                : decision,
            ),
          ),
          findLeafBelow: jest.fn().mockResolvedValue(failedReply),
        },
      ],
    ] as const)(
      'refuses a question (%s parent %j) under a decision that was not applied',
      async (mode, body, lookups) => {
        const update = jest.fn();
        const service = serviceWithMessages({
          findOneInConversation: jest.fn().mockResolvedValue(decision),
          findChildren: jest.fn().mockResolvedValue([failedReply]),
          update,
          ...lookups,
        });

        const error = await resolve(service, body, mode).catch(
          (e: unknown) => e,
        );

        expect(error.getResponse()).toMatchObject({
          code: 'decision_not_applied',
          message_id: 'decision-d',
          interrupt_count: 2,
        });
        expect(update).not.toHaveBeenCalled();
      },
    );

    it('refuses a question under a decision that has no result at all', async () => {
      const service = serviceWithMessages({
        findLatest: jest.fn().mockResolvedValue(decision),
        findChildren: jest.fn().mockResolvedValue([]),
      });

      const error = await resolve(service, {}, 'latest').catch(
        (e: unknown) => e,
      );

      expect(error).toMatchObject({ code: 'DECISION_NOT_APPLIED' });
    });

    it('allows a question once the decision was applied', async () => {
      const service = serviceWithMessages({
        findLatest: jest.fn().mockResolvedValue(failedReply),
        findOneInConversation: jest.fn().mockResolvedValue(decision),
        findChildren: jest.fn().mockResolvedValue([failedReply, toolResult]),
      });

      await expect(resolve(service, {}, 'latest')).resolves.toBe('failed-f');
    });

    const rejectDecisions = [
      {
        type: 'reject',
        message: '用户没有批准这个操作，而是发送了新的消息，请不要重试该操作。',
        end_turn: true,
      },
      {
        type: 'reject',
        message: '用户没有批准这个操作，而是发送了新的消息，请不要重试该操作。',
        end_turn: true,
      },
    ];

    function storedDecision(decisions: object[]) {
      return {
        id: 'decision-d',
        parentId: 'interrupt-id',
        conversationId: 'conversation-id',
        message: { role: 'user', content: '' },
        attrs: {
          composer: { content: '' },
          context: { edition: 'pro' },
          tool_call: { decisions },
        },
      };
    }

    it('overwrites the stored decisions of a decision that was not applied', async () => {
      const stored = storedDecision([{ type: 'approve' }, { type: 'approve' }]);
      const update = jest.fn(
        (_id: string, _namespaceId: string, _conversationId: string, dto) =>
          Promise.resolve({ ...stored, attrs: dto.attrs }),
      );
      const service = serviceWithMessages({
        findOneInConversation: jest.fn().mockResolvedValue(stored),
        findChildren: jest.fn().mockResolvedValue([]),
        update,
      });

      await expect(
        resolve(service, {
          parent_message_id: 'decision-d',
          tool_call: { decisions: rejectDecisions },
        }),
      ).resolves.toBe('decision-d');

      expect(update).toHaveBeenCalledWith(
        'decision-d',
        'namespace-id',
        'conversation-id',
        {
          attrs: {
            composer: { content: '' },
            context: { edition: 'pro' },
            tool_call: { decisions: rejectDecisions },
          },
        },
        false,
      );
    });

    it('refuses a decision whose stored decision count does not match the request', async () => {
      const stored = storedDecision([{ type: 'approve' }, { type: 'approve' }]);
      const update = jest.fn();
      const service = serviceWithMessages({
        findOneInConversation: jest.fn().mockResolvedValue(stored),
        findChildren: jest.fn().mockResolvedValue([]),
        update,
      });

      const error = await resolve(service, {
        parent_message_id: 'decision-d',
        tool_call: { decisions: [{ type: 'reject', end_turn: true }] },
      }).catch((e: unknown) => e);

      expect(error).toMatchObject({ code: 'INVALID_DECISIONS' });
      expect(error.getStatus()).toBe(HttpStatus.BAD_REQUEST);
      expect(error.getResponse()).toMatchObject({
        code: 'invalid_decisions',
        message_id: 'decision-d',
      });
      expect(update).not.toHaveBeenCalled();
      expect(stored.attrs.tool_call.decisions).toEqual([
        { type: 'approve' },
        { type: 'approve' },
      ]);
    });

    function unlockedServiceWith(messagesService: Record<string, jest.Mock>) {
      const service = createService({ messagesService });
      jest.spyOn(service as any, 'getRedisClient').mockResolvedValue(null);
      return service;
    }

    it('applies the request decisions without a conversation lock', async () => {
      const stored = storedDecision([{ type: 'approve' }, { type: 'approve' }]);
      const update = jest.fn(
        (_id: string, _namespaceId: string, _conversationId: string, dto) =>
          Promise.resolve({ ...stored, attrs: dto.attrs }),
      );
      const service = unlockedServiceWith({
        findOneInConversation: jest.fn().mockResolvedValue(stored),
        findChildren: jest.fn().mockResolvedValue([]),
        update,
      });

      await expect(
        resolve(service, {
          parent_message_id: 'decision-d',
          tool_call: { decisions: rejectDecisions },
        }),
      ).resolves.toBe('decision-d');

      expect(update).toHaveBeenCalledTimes(1);
      expect(update).toHaveBeenCalledWith(
        'decision-d',
        'namespace-id',
        'conversation-id',
        {
          attrs: {
            composer: { content: '' },
            context: { edition: 'pro' },
            tool_call: { decisions: rejectDecisions },
          },
        },
        false,
      );
    });

    it('runs the question guards without a conversation lock and does not write', async () => {
      const findOneInConversation = jest.fn().mockResolvedValue({
        id: 'answer-1',
        message: { role: 'assistant' },
        attrs: {},
      });
      const update = jest.fn();
      const service = unlockedServiceWith({ findOneInConversation, update });

      await expect(
        resolve(service, { parent_message_id: 'answer-1', query: 'hello' }),
      ).resolves.toBe('answer-1');

      expect(findOneInConversation).toHaveBeenCalledWith(
        'answer-1',
        'conversation-id',
        'user-id',
      );
      expect(update).not.toHaveBeenCalled();
    });

    it('refuses text under an unapplied decision without a conversation lock', async () => {
      const create = jest.fn();
      const update = jest.fn();
      const service = unlockedServiceWith({
        findOneInConversation: jest
          .fn()
          .mockResolvedValue(storedDecision(rejectDecisions)),
        findChildren: jest.fn().mockResolvedValue([]),
        create,
        update,
      });

      const error = await resolve(service, {
        parent_message_id: 'decision-d',
        query: 'more text',
      }).catch((e: unknown) => e);

      expect(error.getResponse()).toMatchObject({
        code: 'decision_not_applied',
        message_id: 'decision-d',
      });
      expect(create).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
    });

    it('refuses text under a failed empty reply of an unapplied decision', async () => {
      const service = unlockedServiceWith({
        findOneInConversation: jest.fn((id: string) =>
          Promise.resolve(id === 'failed-f' ? failedReply : decision),
        ),
        findChildren: jest.fn().mockResolvedValue([]),
        create: jest.fn(),
        update: jest.fn(),
      });

      const error = await resolve(service, {
        parent_message_id: 'failed-f',
        query: 'more text',
      }).catch((e: unknown) => e);

      expect(error.getResponse()).toMatchObject({
        code: 'decision_not_applied',
        message_id: 'decision-d',
      });
    });

    it('refuses text under a pending interrupt without a conversation lock', async () => {
      const service = unlockedServiceWith({
        findOneInConversation: jest.fn().mockResolvedValue(interruptMessage),
        create: jest.fn(),
        update: jest.fn(),
      });

      const error = await resolve(service, {
        parent_message_id: 'interrupt-id',
        query: 'more text',
      }).catch((e: unknown) => e);

      expect(error.getResponse()).toMatchObject({
        code: 'pending_interrupt',
        message_id: 'interrupt-id',
      });
    });

    it('rejects a question whose parent cannot be loaded without a lock', async () => {
      const service = unlockedServiceWith({
        findOneInConversation: jest.fn().mockResolvedValue(null),
        update: jest.fn(),
      });

      const error = await resolve(service, {
        parent_message_id: 'missing',
        query: 'hello',
      }).catch((e: unknown) => e);

      expect(error).toMatchObject({ code: 'PARENT_CONVERSATION_MISMATCH' });
    });

    it('follows the newest message below a stale parent without a lock', async () => {
      const raw = { id: 'question-1', message: { role: 'user' }, attrs: {} };
      const leaf = {
        id: 'answer-2',
        message: { role: 'assistant', content: '' },
        status: 'streaming',
        attrs: {},
      };
      const create = jest.fn();
      const update = jest.fn();
      const service = unlockedServiceWith({
        findOneInConversation: jest.fn().mockResolvedValue(raw),
        findLeafBelow: jest.fn().mockResolvedValue(leaf),
        create,
        update,
      });

      await expect(
        resolve(service, {
          parent_message_id: 'question-1',
          follow_latest: true,
          query: 'more text',
        }),
      ).resolves.toBe('answer-2');

      expect(create).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
    });

    it('keeps the raw parent when nothing sits below it without a lock', async () => {
      const raw = {
        id: 'answer-1',
        message: { role: 'assistant', content: 'hi' },
        attrs: {},
      };
      const service = unlockedServiceWith({
        findOneInConversation: jest.fn().mockResolvedValue(raw),
        findLeafBelow: jest.fn().mockResolvedValue(null),
        create: jest.fn(),
        update: jest.fn(),
      });

      await expect(
        resolve(service, {
          parent_message_id: 'answer-1',
          follow_latest: true,
          query: 'more text',
        }),
      ).resolves.toBe('answer-1');
    });

    it('refuses a followed leaf that is an unapplied decision without a lock', async () => {
      const raw = { id: 'answer-1', message: { role: 'assistant' }, attrs: {} };
      const create = jest.fn();
      const service = unlockedServiceWith({
        findOneInConversation: jest.fn().mockResolvedValue(raw),
        findLeafBelow: jest.fn().mockResolvedValue(decision),
        findChildren: jest.fn().mockResolvedValue([]),
        create,
        update: jest.fn(),
      });

      const error = await resolve(service, {
        parent_message_id: 'answer-1',
        follow_latest: true,
        query: 'more text',
      }).catch((e: unknown) => e);

      expect(error.getResponse()).toMatchObject({
        code: 'decision_not_applied',
        message_id: 'decision-d',
      });
      expect(create).not.toHaveBeenCalled();
    });

    it('ignores follow_latest for a decision resume without a lock', async () => {
      const stored = storedDecision([{ type: 'approve' }, { type: 'approve' }]);
      const findLeafBelow = jest.fn();
      const update = jest.fn(
        (_id: string, _namespaceId: string, _conversationId: string, dto) =>
          Promise.resolve({ ...stored, attrs: dto.attrs }),
      );
      const service = unlockedServiceWith({
        findOneInConversation: jest.fn().mockResolvedValue(stored),
        findChildren: jest.fn().mockResolvedValue([]),
        findLeafBelow,
        update,
      });

      await expect(
        resolve(service, {
          parent_message_id: 'decision-d',
          follow_latest: true,
          tool_call: { decisions: rejectDecisions },
        }),
      ).resolves.toBe('decision-d');

      expect(findLeafBelow).not.toHaveBeenCalled();
      expect(update).toHaveBeenCalledTimes(1);
    });

    it('refuses a decision resume while the conversation is streaming without a lock', async () => {
      const stored = storedDecision([{ type: 'approve' }, { type: 'approve' }]);
      const update = jest.fn();
      const service = unlockedServiceWith({
        findOneInConversation: jest.fn().mockResolvedValue(stored),
        findChildren: jest.fn().mockResolvedValue([]),
        update,
      });
      (service as any).streamSessions.set(
        'user:user-id:namespace-id:conversation-id',
        { finished: false },
      );

      const error = await resolve(service, {
        parent_message_id: 'decision-d',
        tool_call: { decisions: rejectDecisions },
      }).catch((e: unknown) => e);

      expect(error.getResponse()).toMatchObject({ code: 'conversation_busy' });
      expect(error.getStatus()).toBe(HttpStatus.CONFLICT);
      expect(update).not.toHaveBeenCalled();
      expect(stored.attrs.tool_call.decisions).toEqual([
        { type: 'approve' },
        { type: 'approve' },
      ]);
    });

    it('reserves the stream while a no-lock decision write is in flight', async () => {
      const stored = storedDecision([{ type: 'approve' }, { type: 'approve' }]);
      let releaseUpdate!: () => void;
      const update = jest.fn(
        () =>
          new Promise((resolve) => {
            releaseUpdate = () =>
              resolve({
                ...stored,
                attrs: {
                  ...stored.attrs,
                  tool_call: { decisions: rejectDecisions },
                },
              });
          }),
      );
      const service = unlockedServiceWith({
        findOneInConversation: jest.fn().mockResolvedValue(stored),
        findChildren: jest.fn().mockResolvedValue([]),
        update,
      });

      const first = resolve(service, {
        parent_message_id: 'decision-d',
        tool_call: { decisions: rejectDecisions },
      });
      await new Promise((done) => setImmediate(done));
      expect(update).toHaveBeenCalledTimes(1);

      const second = await resolve(service, {
        parent_message_id: 'decision-d',
        tool_call: { decisions: rejectDecisions },
      }).catch((e: unknown) => e);

      expect(second.getResponse()).toMatchObject({ code: 'conversation_busy' });
      expect(update).toHaveBeenCalledTimes(1);

      releaseUpdate();
      await expect(first).resolves.toBe('decision-d');
      expect(update).toHaveBeenCalledTimes(1);
    });

    it('releases the reservation when the no-lock decision write fails', async () => {
      const stored = storedDecision([{ type: 'approve' }, { type: 'approve' }]);
      const update = jest
        .fn()
        .mockRejectedValueOnce(new Error('db down'))
        .mockResolvedValue({
          ...stored,
          attrs: { ...stored.attrs, tool_call: { decisions: rejectDecisions } },
        });
      const service = unlockedServiceWith({
        findOneInConversation: jest.fn().mockResolvedValue(stored),
        findChildren: jest.fn().mockResolvedValue([]),
        update,
      });

      await expect(
        resolve(service, {
          parent_message_id: 'decision-d',
          tool_call: { decisions: rejectDecisions },
        }),
      ).rejects.toThrow('db down');
      await expect(
        resolve(service, {
          parent_message_id: 'decision-d',
          tool_call: { decisions: rejectDecisions },
        }),
      ).resolves.toBe('decision-d');
      expect(update).toHaveBeenCalledTimes(2);
    });

    it('ignores an expired stream reservation', async () => {
      const stored = storedDecision([{ type: 'approve' }, { type: 'approve' }]);
      const update = jest.fn().mockResolvedValue({
        ...stored,
        attrs: { ...stored.attrs, tool_call: { decisions: rejectDecisions } },
      });
      const service = unlockedServiceWith({
        findOneInConversation: jest.fn().mockResolvedValue(stored),
        findChildren: jest.fn().mockResolvedValue([]),
        update,
      });
      (service as any).pendingStreamReservations.set(
        'user:user-id:namespace-id:conversation-id',
        { token: 'stale-owner', reservedAt: Date.now() - 120_000 },
      );

      await expect(
        resolve(service, {
          parent_message_id: 'decision-d',
          tool_call: { decisions: rejectDecisions },
        }),
      ).resolves.toBe('decision-d');
      expect(update).toHaveBeenCalledTimes(1);
    });

    it('reserves a no-lock latest decision resume', async () => {
      const stored = storedDecision([{ type: 'approve' }, { type: 'approve' }]);
      let releaseUpdate!: () => void;
      const update = jest.fn(
        () =>
          new Promise((resolve) => {
            releaseUpdate = () =>
              resolve({
                ...stored,
                attrs: {
                  ...stored.attrs,
                  tool_call: { decisions: rejectDecisions },
                },
              });
          }),
      );
      const service = unlockedServiceWith({
        findLatest: jest.fn().mockResolvedValue(stored),
        findChildren: jest.fn().mockResolvedValue([]),
        update,
      });

      const first = resolve(
        service,
        { tool_call: { decisions: rejectDecisions } },
        'latest',
      );
      await new Promise((done) => setImmediate(done));
      expect(update).toHaveBeenCalledTimes(1);

      const second = await resolve(
        service,
        { tool_call: { decisions: rejectDecisions } },
        'latest',
      ).catch((e: unknown) => e);
      expect(second.getResponse()).toMatchObject({ code: 'conversation_busy' });
      expect(update).toHaveBeenCalledTimes(1);

      releaseUpdate();
      await expect(first).resolves.toBe('decision-d');
    });

    it('keeps the conversation usable after a synchronous stream start failure', async () => {
      const stored = { ...storedDecision(rejectDecisions), parentId: null };
      const service = unlockedServiceWith({
        findOneInConversation: jest.fn().mockResolvedValue(stored),
        findChildren: jest.fn().mockResolvedValue([]),
        findAll: jest.fn().mockResolvedValue([stored]),
        update: jest.fn(),
      });

      const error = await (service as any)
        .createAgentStream(
          'namespace-id',
          {
            conversation_id: 'conversation-id',
            query: '',
            parent_message_id: 'decision-d',
            tools: { broken: true },
            channel: 'mobile',
            tool_call: { decisions: rejectDecisions },
          },
          'request-id',
          'ask',
          'user-id',
        )
        .catch((failure: unknown) => failure);

      expect(error).toBeInstanceOf(TypeError);
      expect((service as any).streamSessions.size).toBe(0);
      expect((service as any).pendingStreamReservations.size).toBe(0);
      await expect(
        resolve(service, {
          parent_message_id: 'decision-d',
          tool_call: { decisions: rejectDecisions },
        }),
      ).resolves.toBe('decision-d');
    });

    it('clears the claimed stream key when the start fails synchronously', async () => {
      const stored = { ...storedDecision(rejectDecisions), parentId: null };
      const del = jest.fn().mockResolvedValue(1);
      const set = jest.fn().mockResolvedValue('OK');
      const service = createService({});
      (service as any).messagesService = {
        findOneInConversation: jest.fn().mockResolvedValue(stored),
        findChildren: jest.fn().mockResolvedValue([]),
        findAll: jest.fn().mockResolvedValue([stored]),
        update: jest.fn(),
      };
      jest
        .spyOn(service, 'acquireConversationLock')
        .mockResolvedValue(jest.fn().mockResolvedValue(undefined));
      (service as any).redisClient = { isOpen: true, del, set };

      const error = await (service as any)
        .createAgentStream(
          'namespace-id',
          {
            conversation_id: 'conversation-id',
            query: '',
            parent_message_id: 'decision-d',
            tools: { broken: true },
            channel: 'mobile',
            tool_call: { decisions: rejectDecisions },
          },
          'request-id',
          'ask',
          'user-id',
        )
        .catch((failure: unknown) => failure);
      await new Promise((done) => setImmediate(done));

      expect(error).toBeInstanceOf(TypeError);
      expect(set).toHaveBeenCalledWith(
        'wizard:stream:user:user-id:namespace-id:conversation-id:active',
        '1',
        { EX: expect.any(Number) },
      );
      expect(del).toHaveBeenCalledWith(
        'wizard:stream:user:user-id:namespace-id:conversation-id:active',
      );
      await expect(
        resolve(service, {
          parent_message_id: 'decision-d',
          tool_call: { decisions: rejectDecisions },
        }),
      ).resolves.toBe('decision-d');
    });

    it('clears the claimed stream key when the post-check refuses', async () => {
      const raw = {
        id: 'answer-1',
        parentId: null,
        message: { role: 'assistant', content: 'hi' },
        attrs: {},
      };
      const del = jest.fn().mockResolvedValue(1);
      const set = jest.fn().mockResolvedValue('OK');
      const service = createService({});
      (service as any).messagesService = {
        findOneInConversation: jest.fn().mockResolvedValue(raw),
        findAll: jest.fn().mockResolvedValue([raw]),
        create: jest.fn(),
      };
      jest
        .spyOn(service, 'acquireConversationLock')
        .mockResolvedValue(jest.fn().mockResolvedValue(undefined));
      (service as any).redisClient = { isOpen: true, del, set };
      (service as any).streamSessions.set(
        'user:user-id:namespace-id:conversation-id',
        { finished: false },
      );

      await expect(
        (service as any).createAgentStream(
          'namespace-id',
          {
            conversation_id: 'conversation-id',
            query: 'text',
            parent_message_id: 'answer-1',
            tools: [],
            channel: 'mobile',
          },
          'request-id',
          'ask',
          'user-id',
        ),
      ).rejects.toMatchObject({ code: 'CONVERSATION_BUSY' });
      await new Promise((done) => setImmediate(done));

      expect(del).toHaveBeenCalledWith(
        'wizard:stream:user:user-id:namespace-id:conversation-id:active',
      );
    });

    it('refuses a same-key text start while a decision write is reserved', async () => {
      const key = 'user:user-id:namespace-id:conversation-id';
      const stored = storedDecision([{ type: 'approve' }, { type: 'approve' }]);
      let releaseUpdate!: () => void;
      const update = jest.fn(
        () =>
          new Promise((resolve) => {
            releaseUpdate = () =>
              resolve({
                ...stored,
                attrs: {
                  ...stored.attrs,
                  tool_call: { decisions: rejectDecisions },
                },
              });
          }),
      );
      const raw = {
        id: 'answer-1',
        parentId: null,
        message: { role: 'assistant', content: 'hi' },
        attrs: {},
      };
      const service = unlockedServiceWith({
        findOneInConversation: jest.fn((id: string) =>
          Promise.resolve(id === 'decision-d' ? stored : raw),
        ),
        findChildren: jest.fn().mockResolvedValue([]),
        findAll: jest.fn().mockResolvedValue([raw]),
        create: jest.fn(),
        update,
      });

      const first = resolve(service, {
        parent_message_id: 'decision-d',
        tool_call: { decisions: rejectDecisions },
      });
      await new Promise((done) => setImmediate(done));
      expect(update).toHaveBeenCalledTimes(1);
      expect((service as any).pendingStreamReservations.has(key)).toBe(true);

      await expect(
        (service as any).createAgentStream(
          'namespace-id',
          {
            conversation_id: 'conversation-id',
            query: 'text',
            parent_message_id: 'answer-1',
            tools: [],
            channel: 'mobile',
          },
          'request-text',
          'ask',
          'user-id',
        ),
      ).rejects.toMatchObject({ code: 'CONVERSATION_BUSY' });
      expect((service as any).streamSessions.size).toBe(0);

      releaseUpdate();
      await expect(first).resolves.toBe('decision-d');
      expect(update).toHaveBeenCalledTimes(1);
    });

    it('refuses a prepared text start once a decision resume holds the reservation', async () => {
      const key = 'user:user-id:namespace-id:conversation-id';
      const stored = storedDecision([{ type: 'approve' }, { type: 'approve' }]);
      const interrupt = {
        id: 'interrupt-id',
        parentId: null,
        message: { role: 'assistant', content: 'ask' },
        attrs: {},
      };
      const raw = {
        id: 'answer-1',
        parentId: null,
        message: { role: 'assistant', content: 'hi' },
        attrs: {},
      };
      const update = jest.fn(
        (
          _id: string,
          _namespaceId: string,
          _conversationId: string,
          dto: { attrs: object },
        ) => Promise.resolve({ ...stored, attrs: dto.attrs }),
      );
      const wizardStream = jest.fn<Promise<Response>, unknown[]>(
        () => new Promise<Response>(() => {}),
      );
      const service = unlockedServiceWith({
        findOneInConversation: jest.fn((id: string) =>
          Promise.resolve(id === 'decision-d' ? stored : raw),
        ),
        findChildren: jest.fn().mockResolvedValue([]),
        findAll: jest.fn().mockResolvedValue([raw, interrupt, stored]),
        update,
        create: jest.fn().mockResolvedValue({
          id: 'question-1',
          parentId: 'answer-1',
          status: 'success',
          message: { role: 'user', content: 'text' },
          attrs: {},
          createdAt: new Date(),
        }),
      });
      jest
        .spyOn(service as any, 'agentHandler')
        .mockReturnValue(jest.fn().mockResolvedValue(undefined));
      (service as any).wizardApiService = {
        resolveAgentTarget: jest
          .fn()
          .mockResolvedValue({ baseUrl: 'http://wizard-pro', target: 'pro' }),
        createAgentStream: wizardStream,
      };

      const decision = await (service as any).createAgentStream(
        'namespace-id',
        {
          conversation_id: 'conversation-id',
          query: '',
          parent_message_id: 'decision-d',
          tools: [],
          channel: 'mobile',
          tool_call: { decisions: rejectDecisions },
        },
        'request-decision',
        'ask',
        'user-id',
      );
      const failure = await (service as any)
        .createAgentStream(
          'namespace-id',
          {
            conversation_id: 'conversation-id',
            query: 'text',
            parent_message_id: 'answer-1',
            tools: [],
            channel: 'mobile',
          },
          'request-text',
          'ask',
          'user-id',
        )
        .catch((error: unknown) => error);
      expect((failure as AppException).getResponse()).toMatchObject({
        code: 'conversation_busy',
      });
      decision.subscribe({});
      expect((service as any).streamSessions.has(key)).toBe(true);
      expect((service as any).pendingStreamReservations.has(key)).toBe(false);
      expect(update).toHaveBeenCalledTimes(1);

      await new Promise((done) => setImmediate(done));
      expect(wizardStream).toHaveBeenCalledTimes(1);
      expect(wizardStream.mock.calls[0][2]).toMatchObject({
        tool_call: { decisions: rejectDecisions },
      });
    });

    it('registers only the first of two prepared text starts', async () => {
      const key = 'user:user-id:namespace-id:conversation-id';
      const raw = {
        id: 'answer-1',
        parentId: null,
        message: { role: 'assistant', content: 'hi' },
        attrs: {},
      };
      const wizardStream = jest.fn<Promise<Response>, unknown[]>(
        () => new Promise<Response>(() => {}),
      );
      const service = unlockedServiceWith({
        findOneInConversation: jest.fn().mockResolvedValue(raw),
        findAll: jest.fn().mockResolvedValue([raw]),
        create: jest.fn().mockImplementation((...args: unknown[]) => {
          const body = args[3] as { message: { content: string } };
          return Promise.resolve({
            id: `question-${body.message.content}`,
            parentId: 'answer-1',
            status: 'success',
            message: { role: 'user', content: body.message.content },
            attrs: {},
            createdAt: new Date(),
          });
        }),
      });
      jest
        .spyOn(service as any, 'agentHandler')
        .mockReturnValue(jest.fn().mockResolvedValue(undefined));
      (service as any).wizardApiService = {
        resolveAgentTarget: jest
          .fn()
          .mockResolvedValue({ baseUrl: 'http://wizard-pro', target: 'pro' }),
        createAgentStream: wizardStream,
      };

      const first = await (service as any).createAgentStream(
        'namespace-id',
        {
          conversation_id: 'conversation-id',
          query: 'one',
          parent_message_id: 'answer-1',
          tools: [],
          channel: 'mobile',
        },
        'request-1',
        'ask',
        'user-id',
      );
      const failure = await (service as any)
        .createAgentStream(
          'namespace-id',
          {
            conversation_id: 'conversation-id',
            query: 'two',
            parent_message_id: 'answer-1',
            tools: [],
            channel: 'mobile',
          },
          'request-2',
          'ask',
          'user-id',
        )
        .catch((error: unknown) => error);
      first.subscribe({});
      expect((failure as AppException).getResponse()).toMatchObject({
        code: 'conversation_busy',
      });
      expect((service as any).streamSessions.has(key)).toBe(true);
      expect((service as any).streamSessions.size).toBe(1);

      await new Promise((done) => setImmediate(done));
      expect(wizardStream).toHaveBeenCalledTimes(1);
      expect(wizardStream.mock.calls[0][2]).toMatchObject({ query: 'one' });
    });

    it('does not release a newer reservation with a stale owner token', async () => {
      const key = 'user:user-id:namespace-id:conversation-id';
      const stored = storedDecision([{ type: 'approve' }, { type: 'approve' }]);
      let rejectUpdate!: (error: Error) => void;
      const update = jest.fn(
        () =>
          new Promise((_resolve, reject) => {
            rejectUpdate = reject;
          }),
      );
      const service = unlockedServiceWith({
        findOneInConversation: jest.fn().mockResolvedValue(stored),
        findChildren: jest.fn().mockResolvedValue([]),
        update,
      });

      const first = resolve(service, {
        parent_message_id: 'decision-d',
        tool_call: { decisions: rejectDecisions },
      });
      await new Promise((done) => setImmediate(done));
      const owner = (service as any).pendingStreamReservations.get(key);
      expect(owner?.token).toEqual(expect.any(String));
      const newer = { token: 'newer-owner', reservedAt: Date.now() };
      (service as any).pendingStreamReservations.set(key, newer);

      rejectUpdate(new Error('db down'));
      await expect(first).rejects.toThrow('db down');
      expect((service as any).pendingStreamReservations.get(key)).toEqual(
        newer,
      );
    });

    it('clears the claimed stream key when the lock release fails', async () => {
      const raw = {
        id: 'answer-1',
        parentId: null,
        message: { role: 'assistant', content: 'hi' },
        attrs: {},
      };
      const del = jest.fn().mockResolvedValue(1);
      const set = jest.fn().mockResolvedValue('OK');
      const service = createService({});
      (service as any).messagesService = {
        findOneInConversation: jest.fn().mockResolvedValue(raw),
        findAll: jest.fn().mockResolvedValue([raw]),
        create: jest.fn(),
      };
      jest
        .spyOn(service, 'acquireConversationLock')
        .mockResolvedValue(
          jest.fn().mockRejectedValue(new Error('lock release failed')),
        );
      (service as any).redisClient = { isOpen: true, del, set };

      await expect(
        (service as any).createAgentStream(
          'namespace-id',
          {
            conversation_id: 'conversation-id',
            query: 'text',
            parent_message_id: 'answer-1',
            tools: [],
            channel: 'mobile',
          },
          'request-id',
          'ask',
          'user-id',
        ),
      ).rejects.toThrow('lock release failed');
      await new Promise((done) => setImmediate(done));

      const activeKey =
        'wizard:stream:user:user-id:namespace-id:conversation-id:active';
      expect(set).toHaveBeenCalledWith(activeKey, '1', {
        EX: expect.any(Number),
      });
      expect(del).toHaveBeenCalledWith(activeKey);
    });

    it('does not clear another request key after a no-op claim', async () => {
      const key = 'user:user-id:namespace-id:conversation-id';
      const raw = {
        id: 'answer-1',
        parentId: null,
        message: { role: 'assistant', content: 'hi' },
        attrs: {},
      };
      let resolveFindAll!: (value: object[]) => void;
      const findAll = jest.fn(
        () =>
          new Promise<object[]>((resolve) => {
            resolveFindAll = resolve;
          }),
      );
      const del = jest.fn().mockResolvedValue(1);
      const service = createService({});
      (service as any).messagesService = {
        findOneInConversation: jest.fn().mockResolvedValue(raw),
        findAll,
        create: jest.fn(),
      };
      (service as any).streamSessions.set(key, { finished: false });

      const pending = (service as any)
        .createAgentStream(
          'namespace-id',
          {
            conversation_id: 'conversation-id',
            query: 'text',
            parent_message_id: 'answer-1',
            tools: [],
            channel: 'mobile',
          },
          'request-id',
          'ask',
          'user-id',
        )
        .catch((error: unknown) => error);
      await new Promise((done) => setImmediate(done));
      // Redis recovered after this request's claim was a no-op.
      (service as any).redisClient = { isOpen: true, del, set: jest.fn() };
      resolveFindAll([raw]);

      const error = await pending;
      expect(error).toMatchObject({ code: 'CONVERSATION_BUSY' });
      await new Promise((done) => setImmediate(done));
      expect(del).not.toHaveBeenCalled();
    });

    it('ignores an expired reservation on a text start', async () => {
      const key = 'user:user-id:namespace-id:conversation-id';
      const raw = {
        id: 'answer-1',
        parentId: null,
        message: { role: 'assistant', content: 'hi' },
        attrs: {},
      };
      const service = unlockedServiceWith({
        findOneInConversation: jest.fn().mockResolvedValue(raw),
        findAll: jest.fn().mockResolvedValue([raw]),
        create: jest.fn(),
      });
      (service as any).pendingStreamReservations.set(key, {
        token: 'expired-owner',
        reservedAt: Date.now() - 120_000,
      });

      await expect(
        (service as any).createAgentStream(
          'namespace-id',
          {
            conversation_id: 'conversation-id',
            query: 'text',
            parent_message_id: 'answer-1',
            tools: [],
            channel: 'mobile',
          },
          'request-id',
          'ask',
          'user-id',
        ),
      ).resolves.toBeDefined();
      expect((service as any).pendingStreamReservations.has(key)).toBe(false);
    });

    it('refuses a locked decision resume while a foreign reservation is pending', async () => {
      const key = 'user:user-id:namespace-id:conversation-id';
      const stored = storedDecision([{ type: 'approve' }, { type: 'approve' }]);
      const update = jest.fn();
      const service = serviceWithMessages({
        findOneInConversation: jest.fn().mockResolvedValue(stored),
        findChildren: jest.fn().mockResolvedValue([]),
        update,
      });
      (service as any).pendingStreamReservations.set(key, {
        token: 'foreign-owner',
        reservedAt: Date.now(),
      });

      const error = await resolve(service, {
        parent_message_id: 'decision-d',
        tool_call: { decisions: rejectDecisions },
      }).catch((e: unknown) => e);

      expect(error.getResponse()).toMatchObject({ code: 'conversation_busy' });
      expect(update).not.toHaveBeenCalled();
    });

    it('ignores an expired reservation on a locked decision resume', async () => {
      const key = 'user:user-id:namespace-id:conversation-id';
      const stored = storedDecision([{ type: 'approve' }, { type: 'approve' }]);
      const update = jest.fn().mockResolvedValue({
        ...stored,
        attrs: { ...stored.attrs, tool_call: { decisions: rejectDecisions } },
      });
      const service = serviceWithMessages({
        findOneInConversation: jest.fn().mockResolvedValue(stored),
        findChildren: jest.fn().mockResolvedValue([]),
        update,
      });
      (service as any).pendingStreamReservations.set(key, {
        token: 'expired-owner',
        reservedAt: Date.now() - 120_000,
      });

      await expect(
        resolve(service, {
          parent_message_id: 'decision-d',
          tool_call: { decisions: rejectDecisions },
        }),
      ).resolves.toBe('decision-d');
      expect(update).toHaveBeenCalledTimes(1);
    });

    it('releases the reservation when the stream cannot be created', async () => {
      const stored = storedDecision(rejectDecisions);
      const service = unlockedServiceWith({
        findOneInConversation: jest.fn().mockResolvedValue(stored),
        findChildren: jest.fn().mockResolvedValue([]),
        findAll: jest.fn().mockRejectedValue(new Error('db down')),
        update: jest.fn(),
      });

      await expect(
        (service as any).createAgentStream(
          'namespace-id',
          {
            conversation_id: 'conversation-id',
            query: '',
            parent_message_id: 'decision-d',
            tools: [],
            channel: 'mobile',
            tool_call: { decisions: rejectDecisions },
          },
          'request-id',
          'ask',
          'user-id',
        ),
      ).rejects.toThrow('db down');
      expect((service as any).pendingStreamReservations.size).toBe(0);
    });

    it('refuses a decision resume while the conversation is streaming under the lock', async () => {
      const stored = storedDecision([{ type: 'approve' }, { type: 'approve' }]);
      const update = jest.fn();
      const service = serviceWithMessages({
        findOneInConversation: jest.fn().mockResolvedValue(stored),
        findChildren: jest.fn().mockResolvedValue([]),
        update,
      });
      (service as any).streamSessions.set(
        'user:user-id:namespace-id:conversation-id',
        { finished: false },
      );

      const error = await resolve(service, {
        parent_message_id: 'decision-d',
        tool_call: { decisions: rejectDecisions },
      }).catch((e: unknown) => e);

      expect(error.getResponse()).toMatchObject({ code: 'conversation_busy' });
      expect(update).not.toHaveBeenCalled();
    });

    it('refuses a decided resume without a conversation lock and does not write', async () => {
      const update = jest.fn();
      const service = unlockedServiceWith({
        findOneInConversation: jest
          .fn()
          .mockResolvedValue(storedDecision(rejectDecisions)),
        findChildren: jest.fn().mockResolvedValue([toolResult]),
        update,
      });

      const error = await resolve(service, {
        parent_message_id: 'decision-d',
        tool_call: { decisions: rejectDecisions },
      }).catch((e: unknown) => e);

      expect(error.getResponse()).toMatchObject({
        code: 'interrupt_already_decided',
        message_id: 'decision-d',
      });
      expect(update).not.toHaveBeenCalled();
    });

    it('refuses a decided interrupt without a conversation lock and does not write', async () => {
      const interrupt = {
        id: 'interrupt-id',
        conversationId: 'conversation-id',
        message: { role: 'assistant' },
        attrs: { tool_call: { interrupts: [{ id: 'call-1' }] } },
      };
      const update = jest.fn();
      const service = unlockedServiceWith({
        findOneInConversation: jest.fn().mockResolvedValue(interrupt),
        hasChildren: jest.fn().mockResolvedValue(true),
        update,
      });

      const error = await resolve(service, {
        parent_message_id: 'interrupt-id',
        tool_call: { decisions: rejectDecisions },
      }).catch((e: unknown) => e);

      expect(error.getResponse()).toMatchObject({
        code: 'interrupt_already_decided',
        message_id: 'interrupt-id',
      });
      expect(update).not.toHaveBeenCalled();
    });

    it('rejects a decision whose parent cannot be loaded without a lock', async () => {
      const service = unlockedServiceWith({
        findOneInConversation: jest.fn().mockResolvedValue(null),
        update: jest.fn(),
      });

      const error = await resolve(service, {
        parent_message_id: 'missing',
        tool_call: { decisions: rejectDecisions },
      }).catch((e: unknown) => e);

      expect(error).toMatchObject({ code: 'PARENT_CONVERSATION_MISMATCH' });
      expect(error.getStatus()).toBe(HttpStatus.BAD_REQUEST);
    });

    it('does not write a decision whose stored decisions match the request', async () => {
      const stored = storedDecision(rejectDecisions);
      const update = jest.fn();
      const service = serviceWithMessages({
        findOneInConversation: jest.fn().mockResolvedValue(stored),
        findChildren: jest.fn().mockResolvedValue([]),
        update,
      });

      await expect(
        resolve(service, {
          parent_message_id: 'decision-d',
          tool_call: { decisions: rejectDecisions },
        }),
      ).resolves.toBe('decision-d');

      expect(update).not.toHaveBeenCalled();
    });

    it('overwrites an unapplied decision resolved as the latest message', async () => {
      const stored = storedDecision([{ type: 'approve' }]);
      const update = jest.fn(
        (_id: string, _namespaceId: string, _conversationId: string, dto) =>
          Promise.resolve({ ...stored, attrs: dto.attrs }),
      );
      const service = serviceWithMessages({
        findLatest: jest.fn().mockResolvedValue(stored),
        findChildren: jest.fn().mockResolvedValue([]),
        update,
      });

      await expect(
        resolve(
          service,
          { tool_call: { decisions: [{ type: 'reject', end_turn: true }] } },
          'latest',
        ),
      ).resolves.toBe('decision-d');

      expect(update).toHaveBeenCalledWith(
        'decision-d',
        'namespace-id',
        'conversation-id',
        {
          attrs: {
            composer: { content: '' },
            context: { edition: 'pro' },
            tool_call: { decisions: [{ type: 'reject', end_turn: true }] },
          },
        },
        false,
      );
    });

    it('keeps the in-memory parent in sync with the saved attrs', async () => {
      const stored = storedDecision([{ type: 'approve' }, { type: 'approve' }]);
      const update = jest.fn(
        (_id: string, _namespaceId: string, _conversationId: string, dto) =>
          Promise.resolve({
            ...stored,
            attrs: { ...dto.attrs, saved_marker: true },
          }),
      );
      const service = serviceWithMessages({
        findOneInConversation: jest.fn().mockResolvedValue(stored),
        findChildren: jest.fn().mockResolvedValue([]),
        update,
      });

      await resolve(service, {
        parent_message_id: 'decision-d',
        tool_call: { decisions: rejectDecisions },
      });

      expect(stored.attrs).toEqual({
        composer: { content: '' },
        context: { edition: 'pro' },
        tool_call: { decisions: rejectDecisions },
        saved_marker: true,
      });
    });

    it('overwrites an unapplied decision in a share stream', async () => {
      const stored = {
        ...storedDecision([{ type: 'approve' }, { type: 'approve' }]),
        parentId: null,
      };
      const update = jest.fn(
        (_id: string, _namespaceId: string, _conversationId: string, dto) =>
          Promise.resolve({ ...stored, attrs: dto.attrs }),
      );
      const messagesService = {
        findOneInConversation: jest.fn().mockResolvedValue(stored),
        findChildren: jest.fn().mockResolvedValue([]),
        findAll: jest.fn().mockResolvedValue([stored]),
        update,
      };
      const service = createService({ messagesService });
      jest
        .spyOn(service, 'acquireConversationLock')
        .mockResolvedValue(jest.fn().mockResolvedValue(undefined));
      jest
        .spyOn(service as any, 'claimStreamActive')
        .mockResolvedValue(undefined);

      await service.createShareAgentStream(
        {
          id: 'share-id',
          namespaceId: 'namespace-id',
          shareType: ShareType.ALL,
        } as any,
        {
          conversation_id: 'conversation-id',
          parent_message_id: 'decision-d',
          query: 'hello',
          tools: [],
          tool_call: { decisions: rejectDecisions },
        } as any,
        'request-id',
        'ask',
      );

      expect(update).toHaveBeenCalledWith(
        'decision-d',
        'namespace-id',
        'conversation-id',
        {
          attrs: {
            composer: { content: '' },
            context: { edition: 'pro' },
            tool_call: { decisions: rejectDecisions },
          },
        },
        false,
      );
    });
  });

  describe('follow_latest', () => {
    const stale = {
      id: 'answer-1',
      conversationId: 'conversation-id',
      message: { role: 'assistant' },
      attrs: {},
    };
    const followRequest = {
      ...request,
      parent_message_id: 'answer-1',
      follow_latest: true,
    };

    function serviceFollowing(leaf: object | null, lock?: Promise<unknown>) {
      const messagesService = {
        findOneInConversation: jest.fn().mockResolvedValue(stale),
        findLeafBelow: jest.fn().mockResolvedValue(leaf),
      };
      const service = createService({ messagesService });
      jest
        .spyOn(service, 'acquireConversationLock')
        .mockImplementation(async () => {
          await lock;
          return jest.fn().mockResolvedValue(undefined);
        });
      jest
        .spyOn(service as any, 'claimStreamActive')
        .mockResolvedValue(undefined);
      return { service, messagesService };
    }

    const resolve = (service: StreamService, body: object) =>
      (service as any).resolveStreamParent(
        'namespace-id',
        body,
        'user-id',
        '',
        'explicit',
      );

    it('continues from the newest message below a stale parent', async () => {
      const { service, messagesService } = serviceFollowing({
        id: 'answer-2',
        message: { role: 'assistant' },
        attrs: {},
      });

      await expect(resolve(service, followRequest)).resolves.toBe('answer-2');
      expect(messagesService.findLeafBelow).toHaveBeenCalledWith(
        'answer-1',
        'conversation-id',
        'user-id',
      );
    });

    it('waits for the running reply before looking for the newest message', async () => {
      let release!: () => void;
      const lock = new Promise<void>((resolve) => (release = resolve));
      const { service, messagesService } = serviceFollowing(
        { id: 'answer-2', message: { role: 'assistant' }, attrs: {} },
        lock,
      );

      const parent = resolve(service, followRequest);
      await Promise.resolve();
      expect(messagesService.findLeafBelow).not.toHaveBeenCalled();
      release();

      await expect(parent).resolves.toBe('answer-2');
    });

    it('refuses a question below a newest message that waits for a decision', async () => {
      const { service } = serviceFollowing({
        id: 'interrupt-2',
        message: { role: 'assistant' },
        attrs: { tool_call: { interrupts: [{}, {}] } },
      });

      const error = await resolve(service, followRequest).catch(
        (e: unknown) => e,
      );

      expect(error.getResponse()).toMatchObject({
        code: 'pending_interrupt',
        message_id: 'interrupt-2',
        interrupt_count: 2,
      });
    });

    it('keeps the parent when the newest message is an unanswered question', async () => {
      const { service } = serviceFollowing({
        id: 'question-2',
        message: { role: 'user' },
        attrs: {},
      });

      await expect(resolve(service, followRequest)).resolves.toBe('answer-1');
    });

    it('keeps the given parent without the flag', async () => {
      const { service, messagesService } = serviceFollowing({
        id: 'answer-2',
        message: { role: 'assistant' },
        attrs: {},
      });

      await expect(
        resolve(service, { ...followRequest, follow_latest: undefined }),
      ).resolves.toBe('answer-1');
      expect(messagesService.findLeafBelow).not.toHaveBeenCalled();
    });
  });

  it('finds the parent of a share stream without a user id', async () => {
    const messagesService = {
      findOneInConversation: jest.fn().mockResolvedValue({
        id: 'parent-id',
        conversationId: 'conversation-id',
        message: { role: 'assistant' },
      }),
    };
    const service = lockedServiceWith(messagesService);

    await expect(
      (service as any).resolveStreamParent(
        'namespace-id',
        { ...request, parent_message_id: 'parent-id' },
        '',
        'share-id',
        'explicit',
      ),
    ).resolves.toBe('parent-id');

    expect(messagesService.findOneInConversation).toHaveBeenCalledWith(
      'parent-id',
      'conversation-id',
      '',
    );
  });

  it('rejects a parent outside the conversation', async () => {
    const service = lockedServiceWith({
      findOneInConversation: jest.fn().mockResolvedValue(null),
    });

    await expect(
      (service as any).resolveStreamParent(
        'namespace-id',
        { ...request, parent_message_id: 'other-parent-id' },
        'user-id',
        '',
        'explicit',
      ),
    ).rejects.toMatchObject({ code: 'PARENT_CONVERSATION_MISMATCH' });
  });

  async function chunksOf(observable: Observable<MessageEvent>) {
    const chunks: any[] = [];
    await new Promise<void>((resolve, reject) =>
      observable.subscribe({
        next: (event) => chunks.push(JSON.parse(event.data as string)),
        complete: resolve,
        error: reject,
      }),
    );
    return chunks;
  }

  const pending = new AppException(
    'This conversation is waiting for a tool decision',
    'PENDING_INTERRUPT',
    HttpStatus.CONFLICT,
    { message_id: 'interrupt-id', interrupt_count: 2 },
  );

  it('turns a share stream setup failure into an error chunk', async () => {
    const service = createService({});
    jest
      .spyOn(service as any, 'createAgentStream')
      .mockRejectedValue(new Error('setup failed'));

    const observable = await service.createShareAgentStream(
      { namespaceId: 'namespace-id', id: 'share-id' } as any,
      { ...request, parent_message_id: 'parent-id' } as any,
      'request-id',
      'ask',
    );

    await expect(chunksOf(observable)).resolves.toEqual([
      { response_type: 'error', message: 'system.errors.wizardRequestFailed' },
    ]);
  });

  it('sends a pending decision to the web as a parseable error chunk', async () => {
    const service = createService({
      conversationsService: {
        findOneForUserInNamespace: jest.fn().mockResolvedValue({}),
      },
    });
    jest.spyOn(service as any, 'createAgentStream').mockRejectedValue(pending);

    const observable = await service.createUserAgentStream(
      'user-id',
      'namespace-id',
      { ...request } as any,
      'request-id',
      'ask',
    );

    await expect(chunksOf(observable)).resolves.toEqual([
      {
        response_type: 'error',
        code: 'pending_interrupt',
        message: 'This conversation is waiting for a tool decision',
        message_id: 'interrupt-id',
        interrupt_count: 2,
      },
    ]);
  });

  it('keeps throwing a pending decision for the Open API', async () => {
    const service = createService({
      conversationsService: {
        findOneForUserInNamespace: jest.fn().mockResolvedValue({}),
      },
    });
    jest.spyOn(service as any, 'createAgentStream').mockRejectedValue(pending);

    await expect(
      service.chat('user-id', 'namespace-id', { ...request } as any, 'req'),
    ).rejects.toBe(pending);
  });
});

describe('StreamService redis stream replay', () => {
  it('sends stopped data when abort rejects the active stream', async () => {
    const service = createService({});
    (service as any).messagesService = { stopRunning: jest.fn() };
    const client = {
      expire: jest.fn(),
      incr: jest.fn().mockResolvedValue(1),
      sendCommand: jest.fn(),
      set: jest.fn(),
    };
    const subscriber = {
      closed: false,
      complete: jest.fn(),
      next: jest.fn(),
    };
    jest
      .spyOn(service as any, 'getRedisClient')
      .mockResolvedValue(client as any);
    jest
      .spyOn(service as any, 'startRedisSession')
      .mockResolvedValue(undefined);
    jest
      .spyOn(service as any, 'stream')
      .mockImplementation((...args: unknown[]) => {
        const signal = args[5] as AbortSignal | undefined;
        return new Promise<void>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('aborted')));
        });
      });

    const session = (service as any).startAgentSession(
      'stream-key',
      'namespace-id',
      { conversation_id: 'conversation-id' },
      'request-id',
      'ask',
      'user-id',
      '',
      undefined,
      [],
    );
    session.subscribers.add(subscriber);
    await Promise.resolve();

    await (service as any).stopSession(session);

    expect(subscriber.next).toHaveBeenCalledWith({
      data: expect.stringContaining('"response_type":"stopped"'),
    });
    expect(client.sendCommand).toHaveBeenCalled();
  });

  it('clears stale cancel state before starting a new stream session', async () => {
    const service = createService({});
    const client = {
      del: jest.fn(),
      exists: jest.fn().mockResolvedValue(0),
      set: jest.fn().mockResolvedValue('OK'),
    };
    const subscriber = {
      subscribe: jest.fn(),
    };
    jest
      .spyOn(service as any, 'getRedisClient')
      .mockResolvedValue(client as any);
    jest
      .spyOn(service as any, 'getRedisSubscriber')
      .mockResolvedValue(subscriber as any);

    await (service as any).startRedisSession({ key: 'stream-key' });

    expect(client.set).toHaveBeenCalledWith(
      'wizard:stream:stream-key:active',
      '1',
      { NX: true, EX: 3600 },
    );
    expect(client.del).toHaveBeenCalledWith([
      'wizard:stream:stream-key:events',
      'wizard:stream:stream-key:seq',
      'wizard:stream:stream-key:cancel',
    ]);
    expect(subscriber.subscribe).toHaveBeenCalledWith(
      'wizard:stream:stream-key:control',
      expect.any(Function),
    );
  });

  it('stores stream data with a server-side event id', async () => {
    const service = createService({});
    const client = {
      expire: jest.fn(),
      incr: jest.fn().mockResolvedValue(1),
      sendCommand: jest.fn(),
    };
    jest
      .spyOn(service as any, 'getRedisClient')
      .mockResolvedValue(client as any);
    const subscriber = {
      closed: false,
      next: jest.fn(),
    };

    await (service as any).sendSessionData(
      {
        finished: false,
        key: 'stream-key',
        subscribers: new Set([subscriber]),
      },
      JSON.stringify({
        response_type: 'delta',
        message: { content: 'hello' },
      }),
    );

    expect(client.sendCommand.mock.calls[0][0]).toEqual([
      'XADD',
      'wizard:stream:stream-key:events',
      'MAXLEN',
      '~',
      '10000',
      '1-1',
      'data',
      expect.any(String),
    ]);
    const payload = JSON.parse(subscriber.next.mock.calls[0][0].data);
    expect(payload).toMatchObject({
      event_id: '1-1',
      attrs: { stream_event_id: '1-1' },
    });
  });

  it('replays redis events with event_id and completes on terminal data', async () => {
    const service = createService({});
    const client = {
      exists: jest.fn().mockResolvedValue(1),
      isOpen: true,
      quit: jest.fn(),
      sendCommand: jest
        .fn()
        .mockResolvedValue([
          [
            'wizard:stream:stream-key:events',
            [['1-0', ['data', '{"response_type":"done"}']]],
          ],
        ]),
    };
    jest
      .spyOn(service as any, 'createRedisConnection')
      .mockResolvedValue(client as any);
    const subscriber = {
      closed: false,
      complete: jest.fn(),
      error: jest.fn(),
      next: jest.fn(),
    };

    await (service as any).resumeRedisStream(
      'stream-key',
      undefined,
      subscriber,
    );

    expect(subscriber.next).toHaveBeenCalledWith({
      data: '{"response_type":"done","event_id":"1-0"}',
    });
    expect(client.sendCommand.mock.calls[0][0]).toEqual([
      'XREAD',
      'BLOCK',
      '15000',
      'STREAMS',
      'wizard:stream:stream-key:events',
      '0-0',
    ]);
    expect(subscriber.complete).toHaveBeenCalledTimes(1);
    expect(client.quit).toHaveBeenCalledTimes(1);
  });
});

describe('StreamService citations on a chat-only share', () => {
  const citations = [
    { title: 'Secret roadmap', snippet: 'Q4 slip', link: 'resource-id' },
  ];

  it.each(['bos', 'delta'] as const)(
    'withholds %s citations from the visitor while keeping them stored',
    async (responseType) => {
      const stored: Record<string, any>[] = [];
      const service = createService({});
      (service as any).messagesService = {
        create: jest.fn().mockImplementation((_ns, _c, _u, dto) => {
          stored.push(dto.attrs);
          return { id: 'message-id', createdAt: new Date(), message: {} };
        }),
        updateDelta: jest.fn().mockImplementation((_id, chunk) => {
          stored.push(chunk.attrs);
          return { message: {} };
        }),
      };
      const sent: string[] = [];
      const handler = service.agentHandler(
        'namespace-id',
        'conversation-id',
        '',
        (data: string) => {
          sent.push(data);
          return Promise.resolve();
        },
        true,
      );

      await handler(
        JSON.stringify({
          response_type: responseType,
          role: 'assistant',
          message: {},
          attrs: { citations },
        }),
        { messageId: 'message-id' } as any,
      );

      const payload = JSON.parse(sent[0]);
      expect(payload.attrs?.citations).toBeUndefined();
      expect(sent[0]).not.toContain('Secret roadmap');
      // The assistant's own record keeps them.
      expect(stored[0]?.citations).toEqual(citations);
    },
  );

  it('leaves citations intact on a share that grants resources', async () => {
    const service = createService({});
    (service as any).messagesService = {
      updateDelta: jest.fn().mockResolvedValue({ message: {} }),
    };
    const sent: string[] = [];
    const handler = service.agentHandler(
      'namespace-id',
      'conversation-id',
      '',
      (data: string) => {
        sent.push(data);
        return Promise.resolve();
      },
      false,
    );

    await handler(
      JSON.stringify({
        response_type: 'delta',
        message: {},
        attrs: { citations },
      }),
      { messageId: 'message-id' } as any,
    );

    expect(JSON.parse(sent[0]).attrs.citations).toEqual(citations);
  });

  it('passes the chat-only flag through from a chat-only share', async () => {
    const service = createService({ sharedResourcesService: {} as any });
    const createAgentStream = jest
      .spyOn(service as any, 'createAgentStream')
      .mockResolvedValue({} as any);

    await service.createShareAgentStream(
      {
        id: 'share-id',
        namespaceId: 'namespace-id',
        shareType: 'chat_only',
      } as any,
      { conversation_id: 'conversation-id', tools: [] } as any,
      'request-id',
      'ask',
    );

    expect(createAgentStream).toHaveBeenCalledWith(
      'namespace-id',
      expect.anything(),
      'request-id',
      'ask',
      '',
      'share-id',
      true,
      undefined,
      'explicit',
      {},
      expect.any(Number),
    );
  });
});

describe('StreamService agent stream hooks', () => {
  const userStream = {
    namespaceId: 'namespace-id',
    streamId: 'user:user-id:namespace-id:conversation-id',
    shareId: undefined,
  };
  const shareStream = {
    namespaceId: 'namespace-id',
    streamId: 'share:share-id:namespace-id:conversation-id',
    shareId: 'share-id',
  };

  const createHookedService = (message: Record<string, any>) => {
    const hooks = {
      onCallCompleted: jest.fn(),
      onStreamClosed: jest.fn(),
      onStreamCompleted: jest.fn(),
    };
    hooks.onCallCompleted.mockResolvedValue(undefined);
    hooks.onStreamClosed.mockResolvedValue(undefined);
    const service = new StreamService(
      { get: jest.fn() } as any,
      {} as any,
      {
        updateDelta: jest.fn().mockResolvedValue({ message: {} }),
        update: jest.fn().mockResolvedValue({ message: {}, ...message }),
        indexFinalAssistant: jest.fn().mockResolvedValue(undefined),
      } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { mint: jest.fn(() => 'share-access-token') } as any,
      hooks as any,
    );
    return { service, hooks };
  };

  const eos = async (
    service: StreamService,
    agentStream: AgentStream | undefined,
  ) => {
    const handler = service.agentHandler(
      'namespace-id',
      'conversation-id',
      'user-id',
      jest.fn().mockResolvedValue(undefined),
      false,
      agentStream,
    );
    await handler(JSON.stringify({ response_type: 'eos', role: 'assistant' }), {
      messageId: 'message-id',
    } as any);
  };

  it('reports the finished message tokens on eos', async () => {
    const { service, hooks } = createHookedService({
      id: 'message-id',
      inputTokenCached: 12032,
      inputTokenUncached: 162,
      outputToken: 15,
    });

    await eos(service, userStream);

    expect(hooks.onCallCompleted).toHaveBeenCalledWith(
      userStream,
      'message-id',
      {
        inputTokenCached: 12032,
        inputTokenUncached: 162,
        outputToken: 15,
      },
    );
  });

  it('hands the hook the share a stream was opened through', async () => {
    // The share travels as its own field; nothing downstream has to parse it
    // back out of the stream key.
    const { service, hooks } = createHookedService({
      id: 'message-id',
      inputTokenCached: 0,
      inputTokenUncached: 100,
      outputToken: 5,
    });

    await eos(service, shareStream);

    expect(hooks.onCallCompleted).toHaveBeenCalledWith(
      expect.objectContaining({ shareId: 'share-id' }),
      'message-id',
      expect.anything(),
    );
  });

  it('does not report a message that burned no tokens', async () => {
    const { service, hooks } = createHookedService({
      id: 'message-id',
      inputTokenCached: 0,
      inputTokenUncached: 0,
      outputToken: 0,
    });

    await eos(service, userStream);

    expect(hooks.onCallCompleted).not.toHaveBeenCalled();
  });

  it('does not report without a stream', async () => {
    const { service, hooks } = createHookedService({
      id: 'message-id',
      inputTokenCached: 0,
      inputTokenUncached: 100,
      outputToken: 5,
    });

    await eos(service, undefined);

    expect(hooks.onCallCompleted).not.toHaveBeenCalled();
  });

  it('indexes only the final assistant after done', async () => {
    const { service, hooks } = createHookedService({
      id: 'message-id',
      inputTokenCached: 0,
      inputTokenUncached: 100,
      outputToken: 5,
    });
    hooks.onStreamCompleted = jest.fn().mockResolvedValue(undefined);
    const handler = service.agentHandler(
      'namespace-id',
      'conversation-id',
      'user-id',
      jest.fn().mockResolvedValue(undefined),
      false,
      userStream,
    );

    await handler(JSON.stringify({ response_type: 'eos' }), {
      messageId: 'message-id',
    } as any);
    await handler(JSON.stringify({ response_type: 'done' }), {
      parentId: 'message-id',
    } as any);

    expect((service as any).messagesService.update).toHaveBeenCalledWith(
      'message-id',
      'namespace-id',
      'conversation-id',
      { status: MessageStatus.SUCCESS },
      false,
    );
    expect(
      (service as any).messagesService.indexFinalAssistant,
    ).toHaveBeenCalledWith(
      'message-id',
      'namespace-id',
      'conversation-id',
      expect.any(Function),
    );
    const callback = (service as any).messagesService.indexFinalAssistant.mock
      .calls[0][3];
    await callback(undefined);
    expect(hooks.onStreamCompleted).toHaveBeenCalledWith(
      userStream,
      'conversation-id',
      'message-id',
      undefined,
    );
  });
});

describe('trusted upstream billing metadata', () => {
  it('initializes billing before SSE callbacks and never forwards headers', async () => {
    const stream: AgentStream = { namespaceId: 'n', streamId: 's' };
    const payload = 'data: {"response_type":"done"}\n\n';
    const response = new Response(payload, {
      headers: { 'X-Omnibox-Billing': 'private-price' },
    });
    const started = jest.fn((context: AgentStream, upstream: Response) => {
      expect(upstream.headers.get('X-Omnibox-Billing')).toBe('private-price');
      context.billing = { edition: 'basic' };
    });
    const service = new StreamService(
      { get: jest.fn() } as never,
      {
        resolveAgentTarget: jest
          .fn()
          .mockResolvedValue({ baseUrl: 'http://wizard', target: 'pro' }),
        createAgentStream: jest.fn().mockResolvedValue(response),
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { mint: jest.fn(() => 'share-access-token') } as never,
      {
        onStreamStarted: started,
        onCallCompleted: jest.fn(),
        onStreamClosed: jest.fn(),
      },
    );
    const callback = jest.fn((data: string) => {
      expect(stream.billing).toEqual({ edition: 'basic' });
      expect(data).not.toContain('private-price');
      return Promise.resolve();
    });
    await service.stream(
      'n',
      'ask',
      {} as never,
      'r',
      callback,
      undefined,
      stream,
    );
    expect(started).toHaveBeenCalledTimes(1);
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it('cancels an upstream response when billing validation fails', async () => {
    const response = new Response('data: {}\n\n');
    const cancel = jest.spyOn(response.body!, 'cancel');
    const failure = new Error('invalid pricing');
    const service = new StreamService(
      { get: jest.fn() } as never,
      {
        resolveAgentTarget: jest
          .fn()
          .mockResolvedValue({ baseUrl: 'http://wizard', target: 'pro' }),
        createAgentStream: jest.fn().mockResolvedValue(response),
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { mint: jest.fn(() => 'share-access-token') } as never,
      {
        onStreamStarted: jest.fn().mockRejectedValue(failure),
        onCallCompleted: jest.fn(),
        onStreamClosed: jest.fn(),
      },
    );
    const callback = jest.fn();
    await expect(
      service.stream('n', 'ask', {} as never, 'r', callback, undefined, {
        namespaceId: 'n',
        streamId: 's',
      }),
    ).rejects.toBe(failure);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(callback).not.toHaveBeenCalled();
  });
});

describe('persisted query receipts', () => {
  it('accepts and completes turns before the response is subscribed', async () => {
    const service = createService({});
    const saved = {
      id: 'query-id',
      createdAt: new Date(),
      parentId: null,
      message: { role: 'user', content: 'hello' },
    };
    const create = jest.fn().mockResolvedValue(saved);
    (service as any).messagesService = {
      create,
      findOne: jest.fn().mockResolvedValue(saved),
      indexFinalAssistant: jest.fn().mockResolvedValue(undefined),
    };
    const stream = jest
      .spyOn(service, 'stream')
      .mockImplementation(async (_ns, _mode, body, _req, callback) => {
        expect(body.approval_mode).toBe('auto_approve');
        expect(body.query_persisted).toBe(true);
        await callback(JSON.stringify({ response_type: 'done' }));
      });

    const observable = await (service as any).createAgentStream(
      'ns',
      {
        query: 'hello',
        conversation_id: 'conv',
        tools: [],
        channel: 'web',
        approval_mode: 'auto_approve',
      },
      'req',
      'ask',
      'user',
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(create).toHaveBeenCalledTimes(1);
    expect(stream).toHaveBeenCalledTimes(1);
    expect((service as any).streamSessions.size).toBe(0);

    const events: string[] = [];
    await new Promise<void>((resolve, reject) =>
      observable.subscribe({
        next: (event: { data: string }) =>
          events.push(JSON.parse(event.data).response_type),
        complete: resolve,
        error: reject,
      }),
    );
    expect(events).toEqual(['bos', 'delta', 'eos', 'done']);
  });

  it('sends a complete user receipt before contacting Wizard and persists enrichment on that same row', async () => {
    const service = createService({});
    const saved = {
      id: 'query-id',
      createdAt: new Date('2026-09-12T02:30:00Z'),
      parentId: null,
      message: { role: 'user', content: 'hello' },
      attrs: { user_context: { created_at: '2026-09-12T10:30:00+08:00' } },
    };
    const create = jest.fn().mockResolvedValue(saved);
    const update = jest.fn().mockResolvedValue(saved);
    (service as any).messagesService = {
      create,
      update,
      findOne: jest.fn().mockResolvedValue(saved),
      indexFinalAssistant: jest.fn().mockResolvedValue(undefined),
    };
    const events: any[] = [];
    jest
      .spyOn(service, 'stream')
      .mockImplementation(async (_ns, _mode, body, _req, callback) => {
        expect(events.map((e) => e.response_type)).toEqual([
          'bos',
          'delta',
          'eos',
        ]);
        expect(events[1].message.content).toBe('hello');
        expect(body.query_persisted).toBe(true);
        expect(body.messages).toEqual([saved]);
        await callback(
          JSON.stringify({
            response_type: 'query_attrs',
            attrs: {
              user_context: saved.attrs.user_context,
              context: { resources: [] },
            },
          }),
        );
        await callback(JSON.stringify({ response_type: 'done' }));
      });
    const observable = await (service as any).createAgentStream(
      'ns',
      { query: 'hello', conversation_id: 'conv', tools: [] },
      'req',
      'ask',
      'user',
    );
    await new Promise<void>((resolve, reject) =>
      observable.subscribe({
        next: (event: any) => events.push(JSON.parse(event.data)),
        complete: resolve,
        error: reject,
      }),
    );
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][3].attrs.user_context).toEqual({
      lang: '简体中文',
    });
    expect(update).toHaveBeenCalledWith(
      'query-id',
      'ns',
      'conv',
      expect.objectContaining({
        attrs: expect.objectContaining({ context: { resources: [] } }),
      }),
    );
    expect(events.map((e) => e.response_type)).toEqual([
      'bos',
      'delta',
      'eos',
      'done',
    ]);
  });

  it('reuses a historical user query for regeneration and supplies its original UTC time', async () => {
    const service = createService({});
    const query = {
      id: 'query-id',
      createdAt: new Date('2025-01-01T00:00:00Z'),
      parentId: null,
      message: { role: 'user', content: 'hello' },
    };
    const create = jest.fn();
    (service as any).messagesService = {
      findAll: jest.fn().mockResolvedValue([query]),
      findOneInConversation: jest.fn().mockResolvedValue(query),
      create,
    };
    jest.spyOn(service, 'stream').mockImplementation((_ns, _mode, body) => {
      expect(body.messages[0].attrs?.user_context?.created_at).toBe(
        '2025-01-01T00:00:00.000Z',
      );
      return Promise.resolve();
    });
    const observable = await (service as any).createAgentStream(
      'ns',
      {
        query: 'hello',
        parent_message_id: 'query-id',
        conversation_id: 'conv',
        tools: [],
      },
      'req',
      'ask',
      'user',
    );
    await new Promise<void>((resolve, reject) =>
      observable.subscribe({ complete: resolve, error: reject }),
    );
    expect(create).not.toHaveBeenCalled();
  });

  it('records the messaging channel on the user message', async () => {
    const service = createService({});
    const create = jest.fn().mockResolvedValue({
      id: 'query-id',
      parentId: null,
      message: { role: 'user', content: 'hello' },
      attrs: {},
    });
    (service as any).messagesService = { create, findOne: jest.fn() };
    jest.spyOn(service, 'stream').mockResolvedValue(undefined);

    const observable = await (service as any).createAgentStream(
      'ns',
      {
        query: 'hello',
        conversation_id: 'conv',
        tools: [],
        source_channel: 'qq',
      },
      'req',
      'ask',
      'user',
    );
    await new Promise<void>((resolve, reject) =>
      observable.subscribe({ complete: resolve, error: reject }),
    );

    expect(create.mock.calls[0][3].attrs.user_context).toEqual({
      lang: '简体中文',
      channel: 'qq',
    });
  });

  it('saves a decision as one message under the interrupt it resumes', async () => {
    const service = createService({});
    const interrupt = {
      id: 'interrupt-id',
      createdAt: new Date('2026-09-12T02:30:00Z'),
      parentId: null,
      message: { role: 'assistant', content: '' },
      attrs: { tool_call: { interrupts: [{ id: 'call-1' }] } },
    };
    const decision = {
      id: 'decision-id',
      parentId: 'interrupt-id',
      message: { role: 'user', content: '/reject' },
      attrs: {},
    };
    const create = jest.fn().mockResolvedValue(decision);
    (service as any).messagesService = {
      create,
      findOne: jest.fn(),
      findOneInConversation: jest.fn().mockResolvedValue(interrupt),
      hasChildren: jest.fn().mockResolvedValue(false),
      findAll: jest.fn().mockResolvedValue([interrupt]),
    };
    jest.spyOn(service, 'stream').mockImplementation((_ns, _mode, body) => {
      expect(body.messages.map((message) => message.id)).toEqual([
        'interrupt-id',
        'decision-id',
      ]);
      return Promise.resolve();
    });

    const observable = await (service as any).createAgentStream(
      'ns',
      {
        query: '/reject',
        conversation_id: 'conv',
        parent_message_id: 'interrupt-id',
        tools: [],
        source_channel: 'qq',
        tool_call: { decisions: [{ type: 'reject' }] },
      },
      'req',
      'ask',
      'user',
    );
    await new Promise<void>((resolve, reject) =>
      observable.subscribe({ complete: resolve, error: reject }),
    );

    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][3].parentId).toBe('interrupt-id');
    expect(create.mock.calls[0][3].message.content).toBe('/reject');
    expect(create.mock.calls[0][3].attrs.user_context).toEqual({
      lang: '简体中文',
      channel: 'qq',
    });
    expect((service as any).pendingStreamReservations.size).toBe(0);
  });
});

describe('StreamService composer images', () => {
  const image = {
    attachment_id: '6ba7b810-9dad-41d1-80b4-00c04fd430c8',
    url: '/api/v1/namespaces/client-ns/conversations/client-conversation/attachments/client-attachment',
    name: 'image.jpg',
  };

  function serviceWithMessages() {
    const service = createService({});
    const create = jest.fn().mockResolvedValue({
      id: 'query-id',
      parentId: null,
      createdAt: new Date('2026-11-16T00:00:00.000Z'),
      message: { role: 'user', content: 'hello' },
      attrs: {},
    });
    (service as any).messagesService = {
      create,
      findOne: jest.fn().mockResolvedValue({ attrs: {} }),
      indexFinalAssistant: jest.fn().mockResolvedValue(undefined),
    };
    return { service, create };
  }

  async function run(service: StreamService, body: Record<string, unknown>) {
    const observable = await (service as any).createAgentStream(
      'namespace-id',
      {
        query: 'hello',
        conversation_id: 'conversation-id',
        tools: [],
        ...body,
      },
      'req',
      'ask',
      'user-id',
    );
    await new Promise<void>((resolve, reject) =>
      observable.subscribe({ complete: resolve, error: reject }),
    );
  }

  it('stores text and image display parts and forwards the images to the wizard', async () => {
    const { service, create } = serviceWithMessages();
    const wizardRequests: Record<string, any>[] = [];
    jest.spyOn(service, 'stream').mockImplementation((_ns, _mode, request) => {
      wizardRequests.push(request);
      return Promise.resolve();
    });

    await run(service, { images: [image] });

    expect(create.mock.calls[0][3].attrs.composer).toEqual({
      display_parts: [
        { type: 'text', text: 'hello' },
        {
          type: 'image',
          attachment_id: image.attachment_id,
          name: image.name,
          preview_url: `/api/v1/namespaces/namespace-id/conversations/conversation-id/attachments/${image.attachment_id}`,
        },
      ],
    });
    expect(wizardRequests[0].images).toEqual([image]);
  });

  it('does not write a composer without images', async () => {
    const { service, create } = serviceWithMessages();
    jest.spyOn(service, 'stream').mockResolvedValue(undefined);

    await run(service, {});

    expect(create.mock.calls[0][3].attrs).not.toHaveProperty('composer');
  });
});

describe('StreamService cancellation extensions', () => {
  it('stops the browser stream without aborting negotiated usage settlement', async () => {
    const service = createService({}) as any;
    const multi = {
      hSet: jest.fn().mockReturnThis(),
      hDel: jest.fn().mockReturnThis(),
      publish: jest.fn().mockReturnThis(),
      exec: jest.fn().mockResolvedValue([]),
    };
    service.redisClient = {
      isOpen: true,
      hGet: jest.fn().mockResolvedValue('submission-queue'),
      multi: jest.fn().mockReturnValue(multi),
    };
    service.messagesService = { stopRunning: jest.fn() };
    jest.spyOn(service, 'markSessionCanceled').mockResolvedValue(undefined);
    jest.spyOn(service, 'sendSessionData').mockResolvedValue(undefined);
    jest.spyOn(service, 'completeSession').mockImplementation(() => undefined);
    const session = {
      controller: new AbortController(),
      steerToken: 'token',
      steerStopSupported: true,
      handlerContext: {},
    };

    await service.stopSession(session);

    expect(multi.hSet).toHaveBeenCalledWith(
      'wizard:steer:token',
      'stopped',
      '1',
    );
    expect(multi.publish).toHaveBeenCalledWith('submission-queue:wake', 'stop');
    expect(session.controller.signal.aborted).toBe(false);
    expect(service.sendSessionData).toHaveBeenCalledWith(
      session,
      JSON.stringify({ response_type: 'stopped' }),
    );
    expect(service.completeSession).toHaveBeenCalledWith(session);
  });

  it.each(['local', 'remote'])(
    'awaits deployment cancellation for a %s stream',
    async (location) => {
      const service = createService({}) as any;
      let finish!: () => void;
      const extension = jest.fn(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      );
      service.agentStreamHooks.onCancellationRequested = extension;
      service.messagesService = {
        stopRunning: jest.fn().mockResolvedValue(undefined),
      };
      jest.spyOn(service, 'markSessionCanceled').mockResolvedValue(undefined);
      jest.spyOn(service, 'getRedisClient').mockResolvedValue(null);
      jest.spyOn(service, 'sendSessionData').mockResolvedValue(undefined);
      jest
        .spyOn(service, 'completeSession')
        .mockImplementation(() => undefined);
      const controller = new AbortController();
      const result =
        location === 'local'
          ? service.stopSession({
              key: 'key',
              namespaceId: 'space',
              conversationId: 'conversation',
              userId: 'user',
              controller,
              handlerContext: {},
            })
          : service.cancelAgentStream('key', 'space', 'conversation', 'user');
      expect(extension).toHaveBeenCalledWith('user', 'conversation');
      expect(service.messagesService.stopRunning).not.toHaveBeenCalled();
      expect(controller.signal.aborted).toBe(false);
      finish();
      await result;
      expect(service.messagesService.stopRunning).toHaveBeenCalledWith(
        'space',
        'conversation',
        'user',
        ...(location === 'local' ? [undefined, undefined] : []),
      );
      expect(controller.signal.aborted).toBe(location === 'local');
    },
  );
});

describe('StreamService failed streams', () => {
  const start = (service: any) =>
    service.startAgentSession(
      'stream-key',
      'namespace-id',
      { conversation_id: 'conversation-id' },
      'request-id',
      'ask',
      'user-id',
      '',
      undefined,
      [],
    );
  const setup = (hook: jest.Mock) => {
    const service = createService({}) as any;
    service.agentStreamHooks.onCancellationRequested = hook;
    jest.spyOn(service, 'startRedisSession').mockResolvedValue(undefined);
    jest.spyOn(service, 'getRedisClient').mockResolvedValue(null);
    // An invalid request fails the turn before contacting Wizard, through the
    // same error path an upstream `terminated` takes.
    service.i18n = { t: (key: string) => key };
    const subscriber = { closed: false, complete: jest.fn(), next: jest.fn() };
    return { service, subscriber };
  };

  it.each([
    ['succeeds', jest.fn().mockResolvedValue(undefined)],
    ['fails', jest.fn().mockRejectedValue(new Error('Database unavailable'))],
  ])(
    'cancels deployment work when a turn fails and the hook %s',
    async (_name, hook) => {
      const { service, subscriber } = setup(hook);
      const session = start(service);
      session.subscribers.add(subscriber);
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(hook).toHaveBeenCalledTimes(1);
      expect(hook).toHaveBeenCalledWith('user-id', 'conversation-id');
      expect(subscriber.next).toHaveBeenCalledWith({
        data: expect.stringContaining('"response_type":"error"'),
      });
      expect(subscriber.complete).toHaveBeenCalled();
    },
  );

  it('does not call the hook for a share visitor stream', async () => {
    const hook = jest.fn().mockResolvedValue(undefined);
    const { service } = setup(hook);
    service.startAgentSession(
      'stream-key',
      'namespace-id',
      { conversation_id: 'conversation-id', query: 'hi' },
      'request-id',
      'ask',
      '',
      'share-id',
      undefined,
      [],
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(hook).not.toHaveBeenCalled();
  });
});

it('returns a stopped Bot Open API reply when Web cancels the same conversation', async () => {
  const rows = {
    user: { id: 'query', role: OpenAIMessageRole.USER, content: 'hello' },
    assistant: {
      id: 'answer',
      role: OpenAIMessageRole.ASSISTANT,
      content: 'Partial',
    },
  };
  const conversation = { id: 'conv' };
  const messages = {
    create: jest.fn().mockImplementation((_ns, _conv, _user, input) => ({
      id: rows[input.message.role as keyof typeof rows].id,
      message: input.message,
      createdAt: new Date(),
    })),
    findOne: jest.fn().mockResolvedValue({ attrs: {} }),
    updateDelta: jest.fn().mockResolvedValue({ message: rows.assistant }),
    stopRunning: jest.fn().mockResolvedValue(undefined),
  };
  const conversations = {
    findOneForUserInNamespace: jest.fn().mockResolvedValue(conversation),
  };
  const service = createService({
    messagesService: messages,
    conversationsService: conversations,
  });
  jest
    .spyOn(service as any, 'resolveStreamParent')
    .mockResolvedValue(undefined);
  let markPartialSent!: () => void;
  const partialSent = new Promise<void>((resolve) => {
    markPartialSent = resolve;
  });
  jest
    .spyOn(service, 'stream')
    .mockImplementation(async (_ns, _mode, _body, _req, emit, signal) => {
      await emit(JSON.stringify({ response_type: 'bos', role: 'assistant' }));
      await emit(
        JSON.stringify({
          response_type: 'delta',
          message: { content: 'Partial' },
        }),
      );
      await new Promise<void>((resolve) => {
        signal!.addEventListener('abort', () => resolve(), { once: true });
        markPartialSent();
      });
    });
  const openService = new OpenWizardService(
    {} as any,
    service,
    messages as any,
    conversations as any,
    { t: jest.fn() } as any,
  );
  const bot = new OpenWizardController({} as any, openService, {} as any);
  const web = new WizardController({} as any, service, {} as any);

  const reply = bot.ask({ namespaceId: 'ns' } as any, 'user', 'run', {
    conversation_id: conversation.id,
    source_channel: 'qq',
    query: 'hello',
    tools: [],
  });
  await partialSent;
  await expect(web.cancel('user', 'ns', conversation.id)).resolves.toEqual({
    success: true,
  });
  await expect(reply).resolves.toMatchObject({
    conversation_id: conversation.id,
    status: 'stopped',
    messages: [
      { id: 'query', role: 'user' },
      { id: 'answer', role: 'assistant', message: { content: 'Partial' } },
    ],
  });
  expect(messages.stopRunning).toHaveBeenCalledWith(
    'ns',
    'conv',
    'user',
    'answer',
    { id: 'run', queryId: 'query' },
  );
});

describe('StreamService.chat() never receives the SSE heartbeat', () => {
  const saved = {
    id: 'query-id',
    createdAt: new Date('2026-09-12T02:30:00Z'),
    parentId: null,
    message: { role: 'user', content: 'hello' },
  };

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('collects only wizard chunks for the non-streaming open API', async () => {
    const service = createService({
      conversationsService: {
        findOneForUserInNamespace: jest.fn().mockResolvedValue({}),
      },
    });
    (service as any).messagesService = {
      create: jest.fn().mockResolvedValue(saved),
      update: jest.fn().mockResolvedValue(saved),
      findOne: jest.fn().mockResolvedValue(saved),
      indexFinalAssistant: jest.fn().mockResolvedValue(undefined),
    };
    jest
      .spyOn(service, 'stream')
      .mockImplementation(async (_ns, _mode, _body, _req, callback) => {
        await new Promise((resolve) => setTimeout(resolve, 40_000));
        await callback(JSON.stringify({ response_type: 'done' }));
      });
    const chunks = service.chat(
      'user',
      'ns',
      { query: 'hello', conversation_id: 'conv', tools: [] } as any,
      'req',
    );
    await jest.advanceTimersByTimeAsync(40_000);
    expect((await chunks).map((chunk: any) => chunk.response_type)).toEqual([
      'bos',
      'delta',
      'eos',
      'done',
    ]);
  });
});

describe('StreamService agent handler error finalization', () => {
  function handlerWithMessages() {
    const service = createService({});
    const messagesService = {
      findOne: jest.fn().mockResolvedValue({ attrs: {} }),
      create: jest.fn(),
      updateDelta: jest.fn().mockResolvedValue({ message: {} }),
      update: jest.fn().mockResolvedValue({ message: {} }),
    };
    (service as any).messagesService = messagesService;
    const send = jest.fn().mockResolvedValue(undefined);
    const handler = service.agentHandler(
      'namespace-id',
      'conversation-id',
      'user-id',
      send,
    );
    return { handler, messagesService, send };
  }

  it('publishes the answer phase but not private context on live deltas', async () => {
    const { handler, send } = handlerWithMessages();

    await handler(
      JSON.stringify({
        response_type: 'delta',
        message: {},
        attrs: {
          context: { answer_phase: 'process', checkpoint: 'private' },
        },
      }),
      {
        messageId: 'message-id',
        message: { role: OpenAIMessageRole.ASSISTANT },
      },
    );

    expect(JSON.parse(send.mock.calls[0][0])).toEqual({
      response_type: 'delta',
      id: 'message-id',
      message: {},
      attrs: { answer_phase: 'process' },
    });
  });
  it.each(['next reply', 'stop'])(
    'bills interrupted usage on the original reply once after %s',
    async (transition) => {
      const service = createService({}) as any;
      const oldRow = {
        id: 'old-reply',
        inputTokenCached: 80,
        inputTokenUncached: 20,
        outputToken: 30,
      };
      const settle = jest.fn().mockResolvedValue(oldRow);
      service.messagesService = { settleInterruptedUsage: settle };
      const charge = jest.fn().mockResolvedValue(undefined);
      service.agentStreamHooks.onCallCompleted = charge;
      const send = jest.fn();
      const stream = { streamId: 'run' };
      const handler = service.agentHandler(
        'namespace',
        'conversation',
        'user',
        send,
        false,
        stream,
      );
      const context = {
        messageId: 'old-reply',
        message: { role: OpenAIMessageRole.ASSISTANT },
        stopped: false,
      };
      const pending = {
        response_type: 'delta',
        message: {},
        attrs: { context: { pending_usage_call_id: 'interrupted' } },
      };
      const settled = {
        response_type: 'delta',
        message: {},
        attrs: {
          context: { settled_usage_call_id: 'interrupted' },
          usage: {
            prompt_tokens: 100,
            completion_tokens: 30,
            prompt_tokens_details: { cached_tokens: 80 },
          },
        },
      };
      if (transition === 'stop') context.stopped = true;
      await handler(JSON.stringify(pending), context);
      if (transition === 'stop') {
        await handler(
          JSON.stringify({ response_type: 'bos', role: 'assistant' }),
          context,
        );
        await handler(
          JSON.stringify({
            ...pending,
            attrs: { context: { pending_usage_call_id: 'untracked' } },
          }),
          context,
        );
        await handler(
          JSON.stringify({
            ...settled,
            attrs: {
              ...settled.attrs,
              context: { settled_usage_call_id: 'untracked' },
            },
          }),
          context,
        );
      } else {
        context.messageId = 'new-reply';
      }
      await handler(JSON.stringify(settled), context);
      await handler(JSON.stringify(settled), context);
      expect(settle).toHaveBeenCalledTimes(1);
      expect(settle).toHaveBeenCalledWith('old-reply', settled.attrs.usage);
      expect(charge).toHaveBeenCalledTimes(1);
      expect(charge).toHaveBeenCalledWith(
        context.stopped ? { ...stream, settledAfterStop: true } : stream,
        'old-reply',
        {
          inputTokenCached: 80,
          inputTokenUncached: 20,
          outputToken: 30,
        },
      );
      expect(send).not.toHaveBeenCalled();
    },
  );

  it('marks an open tool message as a failed tool call', async () => {
    const { handler, messagesService, send } = handlerWithMessages();

    await handler(JSON.stringify({ response_type: 'error', message: 'boom' }), {
      messageId: 'message-id',
      message: { role: OpenAIMessageRole.TOOL },
    });

    expect(messagesService.updateDelta).toHaveBeenCalledWith('message-id', {
      response_type: 'delta',
      message: {},
      attrs: {
        error_message: 'boom',
        tool_call: { status: 'failed', error: 'boom' },
      },
    });
    expect(messagesService.update).toHaveBeenCalledWith(
      'message-id',
      'namespace-id',
      'conversation-id',
      { status: MessageStatus.FAILED },
      false,
    );
    expect(JSON.parse(send.mock.calls[0][0])).toEqual({
      response_type: 'error',
      id: 'message-id',
      message: 'boom',
    });
  });

  it('leaves the attrs of an open assistant message alone', async () => {
    const { handler, messagesService } = handlerWithMessages();

    await handler(JSON.stringify({ response_type: 'error', message: 'boom' }), {
      messageId: 'message-id',
      message: { role: OpenAIMessageRole.ASSISTANT },
    });

    expect(messagesService.updateDelta).toHaveBeenCalledWith('message-id', {
      response_type: 'delta',
      message: {},
      attrs: { error_message: 'boom' },
    });
    expect(messagesService.update).toHaveBeenCalledWith(
      'message-id',
      'namespace-id',
      'conversation-id',
      { status: MessageStatus.FAILED },
      false,
    );
  });

  function sequencedHandler() {
    const result = handlerWithMessages();
    let created = 0;
    result.messagesService.create.mockImplementation(
      (_namespaceId, _conversationId, _userId, dto) => {
        created += 1;
        const id =
          created === 1
            ? 'assistant-id'
            : created === 2
              ? 'tool-id'
              : `synthetic-tool-${created}`;
        return Promise.resolve({
          id,
          parentId: dto.parentId,
          createdAt: new Date('2026-11-03T00:00:00.000Z'),
          message: dto.message,
        });
      },
    );
    result.messagesService.update.mockImplementation(
      (id, _namespaceId, _conversationId, changes) =>
        Promise.resolve({ id, message: {}, status: changes.status }),
    );
    return result;
  }

  it('links an old-wizard failed tool message to its pending tool call', async () => {
    const { handler, messagesService, send } = sequencedHandler();
    const context = {};

    await handler(
      JSON.stringify({
        response_type: 'bos',
        role: OpenAIMessageRole.ASSISTANT,
      }),
      context,
    );
    await handler(
      JSON.stringify({
        response_type: 'delta',
        message: {
          role: OpenAIMessageRole.ASSISTANT,
          tool_calls: [
            {
              id: 'call_1',
              type: 'function',
              function: { name: 'read_resource', arguments: '{}' },
            },
          ],
        },
      }),
      context,
    );
    await handler(
      JSON.stringify({
        response_type: 'eos',
        role: OpenAIMessageRole.ASSISTANT,
      }),
      context,
    );
    await handler(
      JSON.stringify({ response_type: 'bos', role: OpenAIMessageRole.TOOL }),
      context,
    );
    await handler(
      JSON.stringify({
        response_type: 'error',
        message: 'Unknown function: read_resource',
      }),
      context,
    );

    expect(messagesService.updateDelta).toHaveBeenLastCalledWith('tool-id', {
      response_type: 'delta',
      message: { tool_call_id: 'call_1' },
      attrs: {
        error_message: 'Unknown function: read_resource',
        tool_call: {
          status: 'failed',
          error: 'Unknown function: read_resource',
        },
      },
    });
    expect(messagesService.update).toHaveBeenLastCalledWith(
      'tool-id',
      'namespace-id',
      'conversation-id',
      { status: MessageStatus.FAILED },
      false,
    );
    expect(messagesService.create).toHaveBeenCalledTimes(2);
    expect(JSON.parse(send.mock.calls.at(-1)![0])).toEqual({
      response_type: 'error',
      id: 'tool-id',
      message: 'Unknown function: read_resource',
    });
  });

  it('chains failed rows for the remaining unmatched tool calls', async () => {
    const { handler, messagesService } = sequencedHandler();
    const context = {};

    await handler(
      JSON.stringify({
        response_type: 'bos',
        role: OpenAIMessageRole.ASSISTANT,
      }),
      context,
    );
    await handler(
      JSON.stringify({
        response_type: 'delta',
        message: {
          role: OpenAIMessageRole.ASSISTANT,
          tool_calls: [
            {
              id: 'call_1',
              type: 'function',
              function: { name: 'read_resource', arguments: '{}' },
            },
            {
              id: 'call_2',
              type: 'function',
              function: { name: 'read_resource', arguments: '{}' },
            },
            {
              id: 'call_3',
              type: 'function',
              function: { name: 'read_resource', arguments: '{}' },
            },
          ],
        },
      }),
      context,
    );
    await handler(
      JSON.stringify({ response_type: 'bos', role: OpenAIMessageRole.TOOL }),
      context,
    );
    await handler(
      JSON.stringify({ response_type: 'error', message: 'boom' }),
      context,
    );

    expect(messagesService.updateDelta).toHaveBeenLastCalledWith('tool-id', {
      response_type: 'delta',
      message: { tool_call_id: 'call_1' },
      attrs: {
        error_message: 'boom',
        tool_call: { status: 'failed', error: 'boom' },
      },
    });
    expect(messagesService.create).toHaveBeenCalledTimes(4);
    expect(messagesService.create).toHaveBeenNthCalledWith(
      3,
      'namespace-id',
      'conversation-id',
      'user-id',
      {
        message: {
          role: OpenAIMessageRole.TOOL,
          tool_call_id: 'call_2',
        },
        parentId: 'tool-id',
        status: MessageStatus.FAILED,
        attrs: { tool_call: { status: 'failed', error: 'boom' } },
      },
      false,
    );
    expect(messagesService.create).toHaveBeenNthCalledWith(
      4,
      'namespace-id',
      'conversation-id',
      'user-id',
      {
        message: {
          role: OpenAIMessageRole.TOOL,
          tool_call_id: 'call_3',
        },
        parentId: 'synthetic-tool-3',
        status: MessageStatus.FAILED,
        attrs: { tool_call: { status: 'failed', error: 'boom' } },
      },
      false,
    );
    expect(messagesService.update).toHaveBeenLastCalledWith(
      'tool-id',
      'namespace-id',
      'conversation-id',
      { status: MessageStatus.FAILED },
      false,
    );
  });

  it('opens an assistant message before failing when only a query is open', async () => {
    const { handler, messagesService, send } = handlerWithMessages();
    messagesService.create = jest.fn().mockResolvedValue({
      id: 'new-message-id',
      parentId: 'parent-id',
      createdAt: new Date('2026-07-10T08:00:00.000Z'),
      message: { role: OpenAIMessageRole.ASSISTANT },
    });

    await handler(JSON.stringify({ response_type: 'error', message: 'boom' }), {
      queryId: 'query-id',
      parentId: 'parent-id',
    });

    expect(messagesService.create).toHaveBeenCalledWith(
      'namespace-id',
      'conversation-id',
      'user-id',
      {
        message: { role: OpenAIMessageRole.ASSISTANT },
        parentId: 'parent-id',
        attrs: { turn_id: 'query-id' },
      },
      false,
    );
    expect(messagesService.updateDelta).toHaveBeenCalledWith('new-message-id', {
      response_type: 'delta',
      message: {},
      attrs: { error_message: 'boom' },
    });
    expect(messagesService.update).toHaveBeenCalledWith(
      'new-message-id',
      'namespace-id',
      'conversation-id',
      { status: MessageStatus.FAILED },
      false,
    );
    expect(JSON.parse(send.mock.calls.at(-1)![0])).toEqual({
      response_type: 'error',
      id: 'new-message-id',
      message: 'boom',
    });
  });
});

test('live BOS carries the same run identity used for persisted cancellation', async () => {
  const service = createService({});
  (service as any).messagesService = {
    findOne: jest.fn().mockResolvedValue({ attrs: {} }),
    create: jest.fn().mockResolvedValue({
      id: 'tool',
      parentId: 'decision',
      createdAt: new Date(),
      message: { role: 'tool' },
    }),
  };
  const send = jest.fn().mockResolvedValue(undefined);
  await service.agentHandler(
    'n',
    'c',
    'u',
    send,
  )(JSON.stringify({ response_type: 'bos', role: 'tool' }), {
    queryId: 'decision',
    runId: 'retry-run',
  });
  expect(JSON.parse(send.mock.calls[0][0]).attrs.turn_run_id).toBe('retry-run');
  expect(
    (service as any).messagesService.create.mock.calls[0][3].attrs,
  ).toMatchObject({ turn_id: 'decision', turn_run_id: 'retry-run' });
});

describe('StreamService persisted error codes', () => {
  const reviewCases = [
    [
      'content_review_rejected',
      '本次请求未通过模型服务的安全审核，请修改相关内容后重试，或新建对话。',
    ],
    [
      'content_filter_input',
      '输入内容或对话上下文可能包含敏感信息，请调整后重试。',
    ],
    [
      'content_filter_output',
      'AI 生成的内容可能包含敏感信息，请重新生成或换个方式提问。',
    ],
    ['content_filter_unknown', '内容未通过审核，请调整后重试。'],
  ];
  it.each(reviewCases)(
    'persists the error code from an error chunk (%s)',
    async (code, message) => {
      const service = createService({});
      const deltaAttrs: Record<string, unknown>[] = [];
      (service as any).messagesService = {
        updateDelta: jest.fn().mockImplementation((_id, chunk) => {
          deltaAttrs.push(chunk.attrs);
          return { message: {} };
        }),
        update: jest.fn().mockResolvedValue(undefined),
      };
      const sent: string[] = [];
      const handler = service.agentHandler(
        'namespace-id',
        'conversation-id',
        '',
        (data: string) => {
          sent.push(data);
          return Promise.resolve();
        },
        false,
      );

      await handler(
        JSON.stringify({
          response_type: 'error',
          code,
          message,
        }),
        { messageId: 'message-id' } as any,
      );

      expect(deltaAttrs).toEqual([
        {
          error_message: message,
          error_code: code,
        },
      ]);
      expect(JSON.parse(sent[0])).toMatchObject({
        response_type: 'error',
        id: 'message-id',
        code,
      });
    },
  );

  it('persists only the message when the error chunk has no code', async () => {
    const service = createService({});
    const deltaAttrs: Record<string, unknown>[] = [];
    (service as any).messagesService = {
      updateDelta: jest.fn().mockImplementation((_id, chunk) => {
        deltaAttrs.push(chunk.attrs);
        return { message: {} };
      }),
      update: jest.fn().mockResolvedValue(undefined),
    };
    const handler = service.agentHandler(
      'namespace-id',
      'conversation-id',
      '',
      jest.fn().mockResolvedValue(undefined),
      false,
    );

    await handler(
      JSON.stringify({ response_type: 'error', message: 'fetch failed' }),
      { messageId: 'message-id' } as any,
    );

    expect(deltaAttrs).toEqual([{ error_message: 'fetch failed' }]);
  });

  describe('replay of a saved failed message', () => {
    const failedMessage = (attrs: Record<string, unknown>) => ({
      id: 'message-id',
      parentId: null,
      conversationId: 'conversation-id',
      status: MessageStatus.FAILED,
      createdAt: new Date('2026-07-10T08:00:00.000Z'),
      message: { role: 'assistant', content: '' },
      attrs,
    });

    function replayableService() {
      const service = createService({});
      jest.spyOn(service as any, 'getRedisClient').mockResolvedValue(null);
      return service;
    }

    function session() {
      return {
        key: 'stream-key',
        namespaceId: 'namespace-id',
        finished: false,
        events: [] as string[],
        subscribers: [] as unknown[],
      };
    }

    it.each(reviewCases)(
      'replays the persisted error code (%s)',
      async (code, message) => {
        const service = replayableService();
        const target = session();

        await (service as any).sendSavedMessage(
          target,
          failedMessage({
            error_message: message,
            error_code: code,
          }),
          false,
        );

        expect(JSON.parse(target.events[target.events.length - 1])).toEqual({
          response_type: 'error',
          id: 'message-id',
          code,
          message,
        });
      },
    );

    it('replays a legacy row that only has an error message', async () => {
      const service = replayableService();
      const target = session();

      await (service as any).sendSavedMessage(
        target,
        failedMessage({ error_message: 'fetch failed' }),
        false,
      );

      expect(JSON.parse(target.events[target.events.length - 1])).toEqual({
        response_type: 'error',
        id: 'message-id',
        message: 'fetch failed',
      });
    });
  });

  describe('replay of a saved message context', () => {
    const savedMessage = () => ({
      id: 'message-id',
      parentId: 'parent-id',
      conversationId: 'conversation-id',
      status: MessageStatus.SUCCESS,
      createdAt: new Date('2026-11-11T08:00:00.000Z'),
      message: { role: 'assistant', content: 'answer' },
      attrs: {
        answer_timing: { started_at: '2026-11-11T08:00:00.000Z' },
        citations: [{ title: 'citation' }],
        usage: { prompt_tokens: 10 },
        compact: { status: 'compacted' },
        context: {
          provider: 'agent_pro',
          answer_phase: 'answer',
          call: { chain_id: 'chain-1' },
          checkpoint: { context_snapshot: { version: 1 } },
        },
      },
    });

    function replayableService() {
      const service = createService({});
      jest.spyOn(service as any, 'getRedisClient').mockResolvedValue(null);
      return service;
    }

    function session() {
      return {
        key: 'stream-key',
        namespaceId: 'namespace-id',
        userId: 'user-id',
        finished: false,
        events: [] as string[],
        subscribers: [] as unknown[],
      };
    }

    it('drops context from replay chunks and leaves the stored attrs alone', async () => {
      const service = replayableService();
      const target = session();
      const saved = savedMessage();

      await (service as any).sendSavedMessage(target, saved, false);

      const chunks = target.events.map((event) => JSON.parse(event));
      expect(chunks.map((chunk) => chunk.response_type)).toEqual([
        'bos',
        'delta',
        'eos',
      ]);
      for (const chunk of chunks.slice(0, 2)) {
        expect(chunk.attrs).toEqual({
          answer_phase: 'answer',
          answer_timing: saved.attrs.answer_timing,
          citations: saved.attrs.citations,
          usage: saved.attrs.usage,
          compact: saved.attrs.compact,
        });
        expect('context' in chunk.attrs).toBe(false);
      }
      expect(chunks[2]).not.toHaveProperty('attrs');

      expect(saved.attrs.context).toEqual({
        answer_phase: 'answer',
        provider: 'agent_pro',
        call: { chain_id: 'chain-1' },
        checkpoint: { context_snapshot: { version: 1 } },
      });
      expect(saved.attrs.citations).toEqual([{ title: 'citation' }]);
    });

    it('drops context for chat-only replay and keeps the other filters', async () => {
      const service = replayableService();
      const target = session();

      await (service as any).sendSavedMessage(target, savedMessage(), true);

      const [bos, delta] = target.events.map((event) => JSON.parse(event));
      for (const chunk of [bos, delta]) {
        expect(chunk.attrs).toEqual({
          answer_phase: 'answer',
          answer_timing: { started_at: '2026-11-11T08:00:00.000Z' },
          usage: { prompt_tokens: 10 },
          compact: { status: 'compacted' },
        });
        expect('context' in chunk.attrs).toBe(false);
        expect('citations' in chunk.attrs).toBe(false);
      }
    });
  });
});

describe('StreamService first content token trace', () => {
  function handlerFixture() {
    const rows = new Map<string, Record<string, any>>();
    let sequence = 0;
    const messagesService = {
      findOne: jest.fn().mockResolvedValue({ attrs: {} }),
      create: jest.fn(
        (_n: string, conversationId: string, _u: string, dto: any) => {
          const row: Record<string, any> = {
            id: `message-${++sequence}`,
            conversationId,
            parentId: dto.parentId ?? null,
            createdAt: new Date(),
            status: MessageStatus.PENDING,
            message: { ...dto.message },
            attrs: dto.attrs ?? null,
            inputTokenCached: 0,
            inputTokenUncached: 0,
            outputToken: 0,
          };
          rows.set(row.id, row);
          return Promise.resolve(row);
        },
      ),
      updateDelta: jest.fn((id: string, delta: any) => {
        const row = rows.get(id)!;
        row.message.content = `${row.message.content ?? ''}${delta.message.content ?? ''}`;
        if (delta.message.reasoning_content) {
          row.message.reasoning_content = `${row.message.reasoning_content ?? ''}${delta.message.reasoning_content}`;
        }
        if (delta.message.tool_calls) {
          row.message.tool_calls = delta.message.tool_calls;
        }
        return Promise.resolve(row);
      }),
      update: jest.fn((id: string, _n: string, _c: string, dto: any) => {
        const row = rows.get(id)!;
        Object.assign(row, dto);
        return Promise.resolve(row);
      }),
      indexFinalAssistant: jest.fn().mockResolvedValue(undefined),
    };
    const traceService = {
      emitTraceEvents: jest.fn().mockResolvedValue(undefined),
    };
    const service = createService({ messagesService, traceService });
    let now = 1000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const context: Record<string, any> = {
      runId: 'run-id',
      queryId: 'query-id',
      queryReceivedAt: 1000,
      channel: 'web',
      mode: 'ask',
    };
    const handler = service.agentHandler(
      'namespace-id',
      'conversation-id',
      'user-id',
      jest.fn().mockResolvedValue(undefined),
    );
    const emitAt = async (at: number, chunk: Record<string, any>) => {
      now = at;
      await handler(JSON.stringify(chunk), context);
    };
    const events = () =>
      traceService.emitTraceEvents.mock.calls
        .flatMap(([list]) => list)
        .filter((event: any) => event.name === 'chat_first_content_token');
    return { rows, traceService, context, emitAt, events };
  }

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('reports the query to first content token timing for a single round', async () => {
    const { rows, traceService, emitAt, events } = handlerFixture();

    await emitAt(1100, {
      response_type: 'bos',
      role: OpenAIMessageRole.ASSISTANT,
    });
    await emitAt(1200, {
      response_type: 'delta',
      message: { content: 'answer' },
    });
    await emitAt(1300, { response_type: 'eos' });
    await emitAt(1400, { response_type: 'done' });

    expect(traceService.emitTraceEvents).toHaveBeenCalledTimes(1);
    const reported = events();
    expect(reported).toHaveLength(1);
    expect(reported[0].props).toEqual({
      schema_version: 1,
      conversation_id: 'conversation-id',
      request_id: 'run-id',
      query_message_id: 'query-id',
      answer_message_id: rows.get('message-1')!.id,
      channel: 'web',
      mode: 'ask',
      query_received_at: 1000,
      first_content_token_at: 1200,
      first_content_token_latency_ms: 200,
      source: 'server',
    });
  });

  it('uses the final round content token across a tool round', async () => {
    const { emitAt, events } = handlerFixture();

    await emitAt(1100, {
      response_type: 'bos',
      role: OpenAIMessageRole.ASSISTANT,
    });
    await emitAt(1200, {
      response_type: 'delta',
      message: { content: 'early answer' },
    });
    await emitAt(1250, {
      response_type: 'delta',
      message: { tool_calls: [{ id: 'call-1' }] },
    });
    await emitAt(1300, { response_type: 'eos' });
    await emitAt(1400, {
      response_type: 'bos',
      role: OpenAIMessageRole.TOOL,
    });
    await emitAt(1500, {
      response_type: 'delta',
      message: { content: 'tool output' },
    });
    await emitAt(1600, { response_type: 'eos' });
    await emitAt(1700, {
      response_type: 'bos',
      role: OpenAIMessageRole.ASSISTANT,
    });
    await emitAt(1800, {
      response_type: 'delta',
      message: { reasoning_content: 'thinking' },
    });
    await emitAt(1900, {
      response_type: 'delta',
      message: { content: 'final answer' },
    });
    await emitAt(2000, { response_type: 'eos' });
    await emitAt(2100, { response_type: 'done' });

    const reported = events();
    expect(reported).toHaveLength(1);
    expect(reported[0].props.first_content_token_at).toBe(1900);
    expect(reported[0].props.first_content_token_latency_ms).toBe(900);
  });

  it('does not report when only an earlier round has content', async () => {
    const { emitAt, events } = handlerFixture();

    await emitAt(1100, {
      response_type: 'bos',
      role: OpenAIMessageRole.ASSISTANT,
    });
    await emitAt(1200, {
      response_type: 'delta',
      message: { content: 'early answer' },
    });
    await emitAt(1300, { response_type: 'eos' });
    await emitAt(1400, {
      response_type: 'bos',
      role: OpenAIMessageRole.ASSISTANT,
    });
    await emitAt(1500, {
      response_type: 'delta',
      message: { reasoning_content: 'thinking' },
    });
    await emitAt(1600, { response_type: 'eos' });
    await emitAt(1700, { response_type: 'done' });

    expect(events()).toHaveLength(0);
  });

  it('ignores content on a trailing tool message', async () => {
    const { emitAt, events } = handlerFixture();

    await emitAt(1100, {
      response_type: 'bos',
      role: OpenAIMessageRole.ASSISTANT,
    });
    await emitAt(1200, {
      response_type: 'delta',
      message: { content: 'partial answer' },
    });
    await emitAt(1300, { response_type: 'eos' });
    await emitAt(1400, {
      response_type: 'bos',
      role: OpenAIMessageRole.TOOL,
    });
    await emitAt(1500, {
      response_type: 'delta',
      message: { content: 'tool output' },
    });
    await emitAt(1600, { response_type: 'eos' });
    await emitAt(1700, { response_type: 'done' });

    expect(events()).toHaveLength(0);
  });

  it('ignores reasoning content before the answer body', async () => {
    const { emitAt, events } = handlerFixture();

    await emitAt(1100, {
      response_type: 'bos',
      role: OpenAIMessageRole.ASSISTANT,
    });
    await emitAt(1200, {
      response_type: 'delta',
      message: { reasoning_content: 'thinking' },
    });
    await emitAt(1300, {
      response_type: 'delta',
      message: { content: 'answer' },
    });
    await emitAt(1400, { response_type: 'eos' });
    await emitAt(1500, { response_type: 'done' });

    const reported = events();
    expect(reported).toHaveLength(1);
    expect(reported[0].props.first_content_token_at).toBe(1300);
  });

  it('does not report an assistant round without content', async () => {
    const { emitAt, events } = handlerFixture();

    await emitAt(1100, {
      response_type: 'bos',
      role: OpenAIMessageRole.ASSISTANT,
    });
    await emitAt(1200, {
      response_type: 'delta',
      message: { reasoning_content: 'thinking' },
    });
    await emitAt(1300, { response_type: 'eos' });
    await emitAt(1400, { response_type: 'done' });

    expect(events()).toHaveLength(0);
  });

  it('does not report a failed run that still receives done', async () => {
    const { traceService, emitAt, events } = handlerFixture();

    await emitAt(1100, {
      response_type: 'bos',
      role: OpenAIMessageRole.ASSISTANT,
    });
    await emitAt(1200, {
      response_type: 'delta',
      message: { content: 'partial answer' },
    });
    await emitAt(1300, { response_type: 'error', message: 'boom' });
    await emitAt(1400, { response_type: 'done' });

    expect(events()).toHaveLength(0);
    // The error trace path is independent of the new event.
    expect(
      traceService.emitTraceEvents.mock.calls
        .flatMap(([list]) => list)
        .filter((event: any) => event.name === 'chat_error'),
    ).toHaveLength(1);
  });

  it('does not report an interrupted run', async () => {
    const { emitAt, events } = handlerFixture();

    await emitAt(1100, {
      response_type: 'bos',
      role: OpenAIMessageRole.ASSISTANT,
    });
    await emitAt(1200, {
      response_type: 'delta',
      message: { content: 'partial answer' },
      attrs: { tool_call: { interrupts: [{ id: 'interrupt-id' }] } },
    });
    await emitAt(1300, { response_type: 'eos' });
    await emitAt(1400, { response_type: 'done' });

    expect(events()).toHaveLength(0);
  });

  it('reports only once when done arrives twice', async () => {
    const { emitAt, events } = handlerFixture();

    await emitAt(1100, {
      response_type: 'bos',
      role: OpenAIMessageRole.ASSISTANT,
    });
    await emitAt(1200, {
      response_type: 'delta',
      message: { content: 'answer' },
    });
    await emitAt(1300, { response_type: 'eos' });
    await emitAt(1400, { response_type: 'done' });
    await emitAt(1500, { response_type: 'done' });

    expect(events()).toHaveLength(1);
  });

  it('does not report without a query received timestamp', async () => {
    const { traceService, context, emitAt, events } = handlerFixture();
    delete context.queryReceivedAt;

    await emitAt(1100, {
      response_type: 'bos',
      role: OpenAIMessageRole.ASSISTANT,
    });
    await emitAt(1200, {
      response_type: 'delta',
      message: { content: 'answer' },
    });
    await emitAt(1300, { response_type: 'eos' });
    await emitAt(1400, { response_type: 'done' });

    expect(events()).toHaveLength(0);
    expect(traceService.emitTraceEvents).not.toHaveBeenCalled();
  });

  it('does not report a truncated stream that never receives eos', async () => {
    const { emitAt, events } = handlerFixture();

    await emitAt(1100, {
      response_type: 'bos',
      role: OpenAIMessageRole.ASSISTANT,
    });
    await emitAt(1200, {
      response_type: 'delta',
      message: { content: 'answer' },
    });
    await emitAt(1300, { response_type: 'done' });

    expect(events()).toHaveLength(0);
  });
});

describe('server-owned conversation delivery', () => {
  const service = createService({});
  it('replays a finished session to a late subscriber', () => {
    const subscriber = { next: jest.fn(), complete: jest.fn() };
    (service as any).attachSession(
      { finished: true, events: ['saved', 'done'] },
      subscriber,
    );
    expect(subscriber.next.mock.calls).toEqual([
      [{ data: 'saved' }],
      [{ data: 'done' }],
    ]);
    expect(subscriber.complete).toHaveBeenCalledTimes(1);
  });
  it('keeps a running session when the last reader closes', () => {
    const session = {
      finished: false,
      events: [],
      subscribers: new Set(),
      controller: new AbortController(),
    };
    const detach = (service as any).attachSession(session, { next: jest.fn() });
    detach();
    expect(session.subscribers.size).toBe(0);
    expect(session.controller.signal.aborted).toBe(false);
  });
});

describe('conversation submission admission', () => {
  const requestId = '14edee90-e083-48c6-ab81-ceb94c77ae03';
  const job = {
    userId: 'u',
    namespaceId: 'n',
    conversationId: 'c',
    body: {
      query: 'Continue',
      tools: [],
      client_request_id: requestId,
    },
  };
  const request = {
    ...job.body,
    conversation_id: 'c',
    channel: AgentRequestChannel.OPEN_API,
  };
  const fingerprint = submissionFingerprint({
    client_request_id: requestId,
    query: request.query,
    images: [],
    tools: [],
    conversation_id: 'c',
    channel: request.channel,
  });

  function expiredReceipt(existing: Record<string, unknown>) {
    const findSubmitted = jest.fn().mockResolvedValue(existing);
    const service = createService({
      conversationsService: { findOneForUserInNamespace: jest.fn() },
      messagesService: { findSubmitted },
    });
    const redis = {
      eval: jest.fn((_script, { arguments: args }) =>
        args[7] === 'false' ? null : args[7],
      ),
    };
    jest
      .spyOn(service as any, 'submissionQueue')
      .mockResolvedValue(
        new ConversationSubmissions(redis as any, 'submissions'),
      );
    return {
      service,
      findSubmitted,
      process: jest.spyOn(service as any, 'processSubmission'),
      redis,
    };
  }

  it.each([undefined, 'earlier-run'])(
    'replays a persisted request after its receipt expires (run %s)',
    async (originalRun) => {
      const { service, findSubmitted, process, redis } = expiredReceipt({
        id: 'stored-message',
        status: MessageStatus.SUCCESS,
        message: { content: job.body.query },
        attrs: {
          turn_run_id: originalRun,
          submission_fingerprint: fingerprint,
        },
      });
      await expect(
        service.submitConversationMessage('n', 'c', 'u', request),
      ).resolves.toEqual({
        id: 'stored-message',
        run_id: originalRun ?? requestId,
        client_request_id: requestId,
        disposition: originalRun ? 'steered' : 'started',
      });
      expect(findSubmitted).toHaveBeenCalledWith('u', 'c', requestId);
      expect(redis.eval).toHaveBeenCalledTimes(1);
      expect(process).not.toHaveBeenCalled();
    },
  );

  it('never queues a stopped steer after its receipt expires, even without a persisted delta', async () => {
    const { service, process } = expiredReceipt({
      id: 'stopped-message',
      status: MessageStatus.STOPPED,
      message: { role: 'user' },
      attrs: {
        turn_run_id: 'stopped-run',
        submission_fingerprint: fingerprint,
      },
    });
    await expect(
      service.submitConversationMessage('n', 'c', 'u', request),
    ).resolves.toEqual({
      id: 'stopped-message',
      run_id: 'stopped-run',
      client_request_id: requestId,
      disposition: 'failed',
      error: 'Message was stopped',
    });
    expect(process).not.toHaveBeenCalled();
  });

  it('serializes the behavior context and client platform into the queued job', async () => {
    const behavior = {
      action_id: '11111111-1111-4111-8111-111111111111',
      action_type: 'ai_conversation',
      action_started_at: new Date().toISOString(),
      origin_platform: 'ios',
      user_id: 'u',
      task_ids: [],
    };
    const service = createService({
      conversationsService: { findOneForUserInNamespace: jest.fn() },
      messagesService: {
        findSubmitted: jest.fn().mockResolvedValue(undefined),
      },
    });
    const add = jest.fn(() =>
      Promise.resolve({
        disposition: 'queued',
        client_request_id: requestId,
        query: request.query,
      }),
    );
    jest
      .spyOn(service as any, 'submissionQueue')
      .mockResolvedValue({ key: () => 'scope', add });
    const process = jest
      .spyOn(service as any, 'processSubmission')
      .mockImplementation(() => undefined);
    await behaviorContext.run(behavior, () =>
      service.submitConversationMessage(
        'n',
        'c',
        'u',
        { ...request, approval_mode: 'auto_approve' },
        undefined,
        false,
        'ios',
      ),
    );
    expect(process).toHaveBeenCalled();
    const [key, job, payload] = add.mock.calls[0] as unknown as [
      string,
      ConversationSubmission,
      string,
    ];
    expect(key).toBe('scope');
    expect(job.behavior).toEqual(behavior);
    expect(job.platform).toBe('ios');
    expect(job.body.approval_mode).toBe('auto_approve');
    const parsed = JSON.parse(payload) as Record<string, unknown>;
    expect(parsed.behavior).toEqual(behavior);
    expect(typeof parsed.submission_fingerprint).toBe('string');
  });

  it('rejects changed tools under the same ID and text after the receipt expires', async () => {
    const { service, process } = expiredReceipt({
      id: 'stored-message',
      status: MessageStatus.SUCCESS,
      message: { role: 'user', content: request.query },
      attrs: { submission_fingerprint: fingerprint },
    });
    await expect(
      service.submitConversationMessage('n', 'c', 'u', {
        ...request,
        tools: [{ name: 'web_search' }],
      }),
    ).rejects.toMatchObject({ status: HttpStatus.CONFLICT });
    expect(process).not.toHaveBeenCalled();
  });

  it.each([
    ['the current BOS frame', fingerprint, 'error', fingerprint],
    ['a legacy BOS frame', undefined, 'ready', fingerprint],
    [
      'a legacy BOS frame during a Redis interruption',
      undefined,
      'error',
      undefined,
    ],
    ['a legacy BOS frame with no Redis reply', undefined, 'timeout', undefined],
  ])(
    'persists Steer BOS from %s',
    async (_case, digest, redisState, expected) => {
      const create = jest.fn().mockResolvedValue({
        id: 'steered-message',
        createdAt: new Date(),
        message: { role: 'user' },
      });
      const service = createService({
        messagesService: { create, findOne: jest.fn().mockResolvedValue({}) },
      });
      const evalCommand = jest
        .fn()
        .mockResolvedValue(
          JSON.stringify({ submission_fingerprint: fingerprint }),
        );
      if (redisState === 'error') {
        evalCommand.mockRejectedValue(new Error('Redis reconnecting'));
      }
      if (redisState === 'timeout') {
        evalCommand.mockImplementation(
          ({ signal }: { signal: AbortSignal }) =>
            // The caller must continue after its own deadline even if Redis never responds.
            new Promise(() => expect(signal).toBeDefined()),
        );
      }
      (service as any).redisClient = { eval: evalCommand };
      (service as any).streamSessions.set('active-stream', {
        steerToken: 'active-token',
      });
      await service.agentHandler('n', 'c', 'u', jest.fn(), false, {
        streamId: 'active-stream',
      } as AgentStream)(
        JSON.stringify({
          response_type: 'bos',
          role: 'user',
          attrs: {
            composer: {
              client_request_id: requestId,
              submission_fingerprint: digest,
            },
          },
        }),
        { canSteer: true, queryId: 'initial-message', runId: 'active-run' },
      );
      // The inbox is read for every steered row to attribute its behavior.
      expect(evalCommand).toHaveBeenCalledTimes(1);
      expect(create.mock.calls[0][3].attrs).toMatchObject({
        client_request_id: requestId,
        composer: { client_request_id: requestId },
        turn_run_id: 'active-run',
      });
      expect(create.mock.calls[0][3].attrs.submission_fingerprint).toBe(
        expected,
      );
      expect(create.mock.calls[0][3].attrs.composer).not.toHaveProperty(
        'submission_fingerprint',
      );
    },
  );
  function setup(active: boolean, target?: string) {
    const service = createService({
      conversationsService: { findOneForUserInNamespace: jest.fn() },
      messagesService: { findSubmitted: jest.fn() },
    });
    jest.spyOn(service as any, 'getRedisClient').mockResolvedValue({
      get: jest.fn().mockResolvedValue(target),
      exists: jest.fn().mockResolvedValue(active ? 1 : 0),
      eval: jest.fn().mockResolvedValue(0),
    });
    const start = jest
      .spyOn(service as any, 'openUserAgentStream')
      .mockResolvedValue(
        new Observable((subscriber) => {
          subscriber.next({
            data: JSON.stringify({
              response_type: 'bos',
              role: 'user',
              id: 'persisted',
              attrs: { client_request_id: requestId },
            }),
          });
        }),
      );
    const steer = jest.spyOn(service, 'submitSteer');
    return {
      deliver: (input: typeof job = job) =>
        (service as any).deliverConversationMessage(input),
      start,
      steer,
    };
  }
  it('rejects an approval raised after enqueue and delivers the original message on retry', async () => {
    const service = createService({
      conversationsService: { findOneForUserInNamespace: jest.fn() },
      messagesService: {
        findSubmitted: jest.fn(),
        findOneInConversation: jest
          .fn()
          .mockResolvedValueOnce({ attrs: { turn_id: 'original' } })
          .mockResolvedValueOnce({ attrs: { edition: 'pro', level: 'low' } }),
      },
    });
    jest.spyOn(service as any, 'getRedisClient').mockResolvedValue({
      get: jest.fn(),
      exists: jest.fn(),
      eval: jest.fn(),
    });
    const start = jest
      .spyOn(service as any, 'openUserAgentStream')
      .mockRejectedValueOnce(
        new AppException('Approval pending', 'PENDING_INTERRUPT', 409, {
          message_id: 'approval',
          interrupt_count: 2,
        }),
      )
      .mockResolvedValueOnce(
        of({ data: JSON.stringify({ response_type: 'done' }) }),
      )
      .mockResolvedValueOnce(
        of({
          data: JSON.stringify({
            response_type: 'bos',
            role: 'user',
            id: 'persisted',
            attrs: { client_request_id: requestId },
          }),
        }),
      );
    const queue = {
      process: jest.fn((_key, deliver) =>
        deliver({ ...job, checkpointDelivery: true }),
      ),
    };
    await (service as any).processSubmission(queue, 'scope');
    await expect(queue.process.mock.results[0].value).resolves.toBeUndefined();
    expect(start.mock.calls[1][2]).toEqual(
      expect.objectContaining({
        parent_message_id: 'approval',
        edition: 'pro',
        level: 'low',
        tool_call: {
          decisions: Array.from({ length: 2 }, () =>
            expect.objectContaining({ type: 'reject', end_turn: true }),
          ),
        },
      }),
    );
    expect(start.mock.calls[1][3]).not.toBe(requestId);
    await (service as any).processSubmission(queue, 'scope');
    await expect(queue.process.mock.results[1].value).resolves.toMatchObject({
      disposition: 'started',
      client_request_id: requestId,
    });
  });

  describe('ended approval reporting', () => {
    const approvalJob = {
      userId: 'u',
      namespaceId: 'n',
      conversationId: 'c',
      body: {
        query: 'Continue',
        tools: [],
        client_request_id: requestId,
      },
    };
    const pendingInterrupt = () =>
      new AppException('Approval pending', 'PENDING_INTERRUPT', 409, {
        message_id: 'approval',
        interrupt_count: 2,
      });

    function rejectionService(
      approval: { attrs: Record<string, unknown> } = {
        attrs: { edition: 'pro' },
      },
    ) {
      const service = createService({
        messagesService: {
          findOneInConversation: jest
            .fn()
            .mockResolvedValueOnce(approval)
            .mockResolvedValueOnce({ attrs: { edition: 'pro' } }),
        },
      });
      const record = jest
        .spyOn(service as any, 'recordEndedApproval')
        .mockResolvedValue(undefined);
      const start = jest.spyOn(service as any, 'openUserAgentStream');
      return { service, record, start };
    }

    it('records the rejected approval after its reject reaches terminal done', async () => {
      const { service, record, start } = rejectionService();
      start.mockResolvedValue(of({ data: '{"response_type":"done"}' }));

      await expect(
        (service as any).rejectQueuedApproval(approvalJob, pendingInterrupt()),
      ).resolves.toBeUndefined();

      expect(start).toHaveBeenCalledTimes(1);
      expect(record).toHaveBeenCalledWith(approvalJob, 'approval');
    });

    it('records nothing when the reject stream ends in an error', async () => {
      const { service, record, start } = rejectionService();
      start.mockResolvedValue(
        of({ data: '{"response_type":"error","message":"reject failed"}' }),
      );

      await expect(
        (service as any).rejectQueuedApproval(approvalJob, pendingInterrupt()),
      ).rejects.toThrow('reject failed');
      expect(record).not.toHaveBeenCalled();
    });

    it.each(['INTERRUPT_ALREADY_DECIDED', 'CONVERSATION_BUSY'])(
      'records nothing when the resume is refused as %s',
      async (code) => {
        const { service, record, start } = rejectionService();
        start.mockRejectedValue(new AppException('refused', code, 409));

        await expect(
          (service as any).rejectQueuedApproval(
            approvalJob,
            pendingInterrupt(),
          ),
        ).resolves.toBeUndefined();
        expect(record).not.toHaveBeenCalled();
      },
    );

    it('rethrows unexpected failures without recording', async () => {
      const { service, record, start } = rejectionService();
      start.mockRejectedValue(new AppException('broken', 'WIZARD_ERROR', 500));

      await expect(
        (service as any).rejectQueuedApproval(approvalJob, pendingInterrupt()),
      ).rejects.toMatchObject({ code: 'WIZARD_ERROR' });
      expect(record).not.toHaveBeenCalled();
    });

    function replayService(
      decision: Record<string, unknown>,
      parent?: Record<string, unknown>,
    ) {
      const findOne = jest.fn().mockResolvedValueOnce(decision);
      if (parent !== undefined) findOne.mockResolvedValueOnce(parent);
      const service = createService({
        messagesService: { findOneInConversation: findOne },
      });
      const record = jest
        .spyOn(service as any, 'recordEndedApproval')
        .mockResolvedValue(undefined);
      const start = jest.spyOn(service as any, 'openUserAgentStream');
      return { service, record, start, findOne };
    }

    const replayError = () =>
      new AppException('Decision not applied', 'DECISION_NOT_APPLIED', 409, {
        message_id: 'decision-1',
        interrupt_count: 1,
      });
    const rejectDecision = {
      parentId: 'approval-a',
      attrs: {
        edition: 'pro',
        tool_call: { decisions: [{ type: 'reject', end_turn: true }] },
      },
    };
    const approvalParent = {
      id: 'approval-a',
      message: { role: OpenAIMessageRole.ASSISTANT },
      attrs: { tool_call: { interrupts: [{ name: 'edit_resource' }] } },
    };

    it('records the parent approval when a replayed decision reaches done', async () => {
      const { service, record, start, findOne } = replayService(
        rejectDecision,
        approvalParent,
      );
      start.mockResolvedValue(of({ data: '{"response_type":"done"}' }));

      await expect(
        (service as any).rejectQueuedApproval(approvalJob, replayError()),
      ).resolves.toBeUndefined();

      expect(start).toHaveBeenCalledTimes(1);
      expect(record).toHaveBeenCalledTimes(1);
      expect(record).toHaveBeenCalledWith(approvalJob, 'approval-a');
      expect(record).not.toHaveBeenCalledWith(approvalJob, 'decision-1');
      expect(findOne).toHaveBeenCalledWith('approval-a', 'c', 'u');
      // The parent is verified before the replay starts.
      expect(findOne.mock.invocationCallOrder[1]).toBeLessThan(
        start.mock.invocationCallOrder[0],
      );
    });

    it('records nothing when the replayed decision ends in an error', async () => {
      const { service, record, start } = replayService(
        rejectDecision,
        approvalParent,
      );
      start.mockResolvedValue(
        of({ data: '{"response_type":"error","message":"resume failed"}' }),
      );

      await expect(
        (service as any).rejectQueuedApproval(approvalJob, replayError()),
      ).rejects.toThrow('resume failed');
      expect(record).not.toHaveBeenCalled();
    });

    it('retries before replaying when the parent lookup fails', async () => {
      const { service, record, start, findOne } = replayService(rejectDecision);
      findOne.mockRejectedValueOnce(new Error('database unavailable'));
      start.mockResolvedValue(of({ data: '{"response_type":"done"}' }));

      await expect(
        (service as any).rejectQueuedApproval(approvalJob, replayError()),
      ).rejects.toThrow('database unavailable');
      // The decision is still unapplied: the queue retry re-enters this path.
      expect(start).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
    });

    it('replays without recording when the parent is null', async () => {
      const { service, record, start } = replayService(rejectDecision);
      start.mockResolvedValue(of({ data: '{"response_type":"done"}' }));

      await expect(
        (service as any).rejectQueuedApproval(approvalJob, replayError()),
      ).resolves.toBeUndefined();
      expect(start).toHaveBeenCalledTimes(1);
      expect(record).not.toHaveBeenCalled();
    });

    it.each([
      [
        'a user message',
        { message: { role: OpenAIMessageRole.USER }, attrs: {} },
      ],
      [
        'an assistant message without interrupts',
        { message: { role: OpenAIMessageRole.ASSISTANT }, attrs: {} },
      ],
    ])(
      'replays without recording when the parent is %s',
      async (_name, parent) => {
        const { service, record, start } = replayService(
          rejectDecision,
          parent,
        );
        start.mockResolvedValue(of({ data: '{"response_type":"done"}' }));

        await expect(
          (service as any).rejectQueuedApproval(approvalJob, replayError()),
        ).resolves.toBeUndefined();
        expect(start).toHaveBeenCalledTimes(1);
        expect(record).not.toHaveBeenCalled();
      },
    );

    it('keeps the reject result when recording fails', async () => {
      const { service, start } = rejectionService();
      start.mockResolvedValue(of({ data: '{"response_type":"done"}' }));
      jest
        .spyOn(service as any, 'submissionQueue')
        .mockRejectedValue(new Error('Redis down'));

      await expect(
        (service as any).rejectQueuedApproval(approvalJob, pendingInterrupt()),
      ).resolves.toBeUndefined();
    });

    it('stores the id on the submission record of the job scope', async () => {
      const service = createService({
        messagesService: {
          findOneInConversation: jest
            .fn()
            .mockResolvedValueOnce({ attrs: { turn_id: 'original' } })
            .mockResolvedValueOnce({ attrs: { edition: 'pro' } }),
        },
      });
      jest
        .spyOn(service as any, 'openUserAgentStream')
        .mockResolvedValue(of({ data: '{"response_type":"done"}' }));
      const store = {
        hGet: jest.fn().mockResolvedValue(null),
        hSet: jest.fn().mockResolvedValue(1),
      };
      const queue = new ConversationSubmissions(store as any, 'submissions');
      jest.spyOn(service as any, 'submissionQueue').mockResolvedValue(queue);

      await (service as any).rejectQueuedApproval(
        approvalJob,
        pendingInterrupt(),
      );

      const key = queue.key(getStreamKey('n', 'c', 'u'));
      expect(store.hGet).toHaveBeenCalledWith(
        key + ':' + requestId,
        'ended_approvals',
      );
      expect(store.hSet).toHaveBeenCalledWith(
        key + ':' + requestId,
        'ended_approvals',
        JSON.stringify(['approval']),
      );
    });

    it('reads ended approvals for a submission and treats failures as empty', async () => {
      const service = createService({});
      const store = {
        hGet: jest
          .fn()
          .mockResolvedValueOnce(JSON.stringify(['approval']))
          .mockRejectedValueOnce(new Error('Redis down')),
      };
      const queue = new ConversationSubmissions(store as any, 'submissions');
      const queueSpy = jest
        .spyOn(service as any, 'submissionQueue')
        .mockResolvedValue(queue);

      await expect(
        service.submissionEndedApprovals('n', 'c', 'u', requestId),
      ).resolves.toEqual(['approval']);
      await expect(
        service.submissionEndedApprovals('n', 'c', 'u', requestId),
      ).resolves.toEqual([]);
      await expect(
        service.submissionEndedApprovals('n', 'c', 'u', undefined),
      ).resolves.toEqual([]);
      expect(store.hGet).toHaveBeenCalledWith(
        queue.key(getStreamKey('n', 'c', 'u')) + ':' + requestId,
        'ended_approvals',
      );
      queueSpy.mockResolvedValue(undefined);
      await expect(
        service.submissionEndedApprovals('n', 'c', 'u', requestId),
      ).resolves.toEqual([]);
    });
  });

  it.each(['reject', 'approve'])(
    'only resumes a rejected end-turn decision after an interrupted resume (%s)',
    async (type) => {
      const decisions = [{ type, end_turn: true }];
      const service = createService({
        messagesService: {
          findOneInConversation: jest.fn().mockResolvedValue({
            attrs: { tool_call: { decisions }, edition: 'pro' },
          }),
        },
      });
      const start = jest
        .spyOn(service as any, 'openUserAgentStream')
        .mockResolvedValue(of({ data: '{"response_type":"done"}' }));
      await (service as any).rejectQueuedApproval(
        job,
        new AppException('Decision not applied', 'DECISION_NOT_APPLIED', 409, {
          message_id: 'decision',
          interrupt_count: 1,
        }),
      );
      if (type === 'reject') {
        expect(start.mock.calls[0][2]).toMatchObject({
          parent_message_id: 'decision',
          tool_call: { decisions },
        });
      } else {
        expect(start).not.toHaveBeenCalled();
      }
    },
  );
  it('leaves early input queued while a running turn negotiates steer', async () => {
    const { deliver, start } = setup(true);
    await expect(deliver()).resolves.toBeUndefined();
    expect(start).not.toHaveBeenCalled();
  });
  it('starts a detached turn with the same request id after definite closure', async () => {
    const { deliver, steer } = setup(false, 'old');
    steer.mockRejectedValue(new AppException('closed', 'STEER_CLOSED', 409));
    await expect(deliver()).resolves.toMatchObject({
      disposition: 'started',
      id: 'persisted',
      run_id: requestId,
    });
  });
  it('does not create a second turn on an ambiguous delivery error', async () => {
    const { deliver, steer, start } = setup(false, 'old');
    steer.mockRejectedValue(new Error('network'));
    await expect(deliver()).rejects.toThrow('network');
    expect(start).not.toHaveBeenCalled();
  });
});

describe('paused resume behavior collection', () => {
  const row = (
    id: string,
    role: OpenAIMessageRole,
    attrs: Record<string, unknown>,
  ) => ({ id, message: { role }, attrs }) as any;
  it('collects every paused initiating action across chained pauses', () => {
    const rows = [
      row('pause-1', OpenAIMessageRole.ASSISTANT, {
        behavior_action_id: 'action-a',
        turn_run_id: 'run-1',
        answer_timing: { status: 'paused' },
      }),
      row('decision-1', OpenAIMessageRole.USER, {
        turn_run_id: undefined,
      }),
      row('pause-2', OpenAIMessageRole.ASSISTANT, {
        behavior_action_id: 'action-d1',
        turn_run_id: 'run-2',
        answer_timing: { status: 'paused' },
      }),
      row('steered-pause', OpenAIMessageRole.ASSISTANT, {
        behavior_action_id: 'steered-action',
        turn_run_id: 'run-2',
        answer_timing: { status: 'paused' },
      }),
      row('steered-user', OpenAIMessageRole.USER, {
        behavior_action_id: 'steered-action',
        client_request_id: 'steer-request',
        turn_run_id: 'run-2',
      }),
      row('completed', OpenAIMessageRole.ASSISTANT, {
        behavior_action_id: 'completed-action',
        turn_run_id: 'run-2',
        answer_timing: { status: 'complete' },
      }),
      row('current', OpenAIMessageRole.ASSISTANT, {
        behavior_action_id: 'current-action',
        turn_run_id: 'run-2',
        answer_timing: { status: 'paused' },
      }),
    ];
    expect(
      collectPausedResumeBehaviors(rows, 'user', 'current-action').map(
        (behavior) => behavior.action_id,
      ),
    ).toEqual(['action-a', 'action-d1']);
  });

  it('collects a pause under a decision user row that has no turn_run_id', () => {
    const rows = [
      row('pause', OpenAIMessageRole.ASSISTANT, {
        behavior_action_id: 'action',
        turn_run_id: 'run',
        answer_timing: { status: 'paused' },
      }),
      row('decision', OpenAIMessageRole.USER, {}),
    ];
    expect(
      collectPausedResumeBehaviors(rows, 'user').map(
        (behavior) => behavior.action_id,
      ),
    ).toEqual(['action']);
  });
});

describe('queue behavior attribution', () => {
  const runBehavior = {
    action_id: '11111111-1111-4111-8111-111111111111',
    action_type: 'ai_conversation',
    action_started_at: new Date().toISOString(),
    origin_platform: 'ios',
    user_id: 'u',
    task_ids: [],
  };
  const steeredBehavior = {
    action_id: '22222222-2222-4222-8222-222222222222',
    action_type: 'ai_conversation',
    action_started_at: new Date().toISOString(),
    origin_platform: 'ios',
    user_id: 'u',
    task_ids: [],
  };
  const secondSteeredBehavior = {
    ...steeredBehavior,
    action_id: '33333333-3333-4333-8333-333333333333',
  };
  const requestId = '14edee90-e083-48c6-ab81-ceb94c77ae03';
  const secondRequestId = '24edee90-e083-48c6-ab81-ceb94c77ae04';
  const job = {
    userId: 'u',
    namespaceId: 'n',
    conversationId: 'c',
    behavior: runBehavior,
    platform: 'ios',
    body: {
      query: 'Continue',
      tools: [],
      client_request_id: requestId,
    },
  };
  function answerTiming() {
    return {
      value: {
        version: 1 as const,
        answer_id: 'answer',
        run_id: 'run',
        status: 'running' as const,
        started_at: new Date().toISOString(),
      },
      previousDurationMs: 0,
      startedAtMonotonic: performance.now(),
    };
  }
  function handlerService() {
    let created = 0;
    const create = jest.fn(
      (
        _namespaceId: string,
        _conversationId: string,
        _userId: string,
        input: any,
      ) =>
        Promise.resolve({
          id: `${input.message.role}-${++created}`,
          parentId: input.parentId,
          createdAt: new Date(),
          message: { role: input.message.role },
        }),
    );
    const update = jest.fn((id: string): any =>
      Promise.resolve({
        id,
        message: { role: 'assistant', content: 'answer' },
        attrs: {},
      }),
    );
    const updateDelta = jest.fn((id: string) =>
      Promise.resolve({
        id,
        message: { role: 'assistant' },
        attrs: {},
      }),
    );
    const setAnswerTiming = jest.fn((id: string, timing: unknown) =>
      Promise.resolve({
        id,
        message: { role: 'assistant' },
        attrs: { answer_timing: timing },
      }),
    );
    const finalizeAnswerTiming = jest.fn((id: string, timing: unknown) =>
      Promise.resolve({
        id,
        message: { role: 'assistant' },
        attrs: { answer_timing: timing },
      }),
    );
    const behaviorService = {
      result: jest.fn((...args: unknown[]) => {
        void args;
        return Promise.resolve(undefined);
      }),
    };
    const service = createService({
      messagesService: {
        create,
        update,
        updateDelta,
        setAnswerTiming,
        finalizeAnswerTiming,
        findOne: jest.fn().mockResolvedValue({}),
        indexFinalAssistant: jest.fn().mockResolvedValue(undefined),
      },
      behaviorService,
    });
    (service as any).streamSessions.set('active-stream', {
      steerToken: 'active-token',
    });
    (service as any).redisClient = {
      eval: jest.fn((_options, _script, params) => {
        const id = params.arguments[0];
        return JSON.stringify({
          submission_fingerprint: 'fingerprint',
          behavior:
            id === secondRequestId ? secondSteeredBehavior : steeredBehavior,
        });
      }),
      hSet: jest.fn(),
    };
    return {
      service,
      create,
      update,
      updateDelta,
      setAnswerTiming,
      finalizeAnswerTiming,
      behaviorService,
    };
  }
  function handlerOf(service: StreamService) {
    return behaviorContext.run(runBehavior, () =>
      service.agentHandler('n', 'c', 'u', jest.fn(), false, {
        streamId: 'active-stream',
      } as AgentStream),
    );
  }
  async function steer(
    handler: (data: string, context: any) => Promise<void>,
    context: Record<string, unknown>,
    id: string,
    answer = 'answer',
  ) {
    await handler(
      JSON.stringify({
        response_type: 'bos',
        role: OpenAIMessageRole.USER,
        attrs: { composer: { client_request_id: id } },
      }),
      context,
    );
    await handler(
      JSON.stringify({
        response_type: 'bos',
        role: OpenAIMessageRole.ASSISTANT,
      }),
      context,
    );
    await handler(
      JSON.stringify({
        response_type: 'delta',
        message: { content: answer },
      }),
      context,
    );
    await handler(JSON.stringify({ response_type: 'eos' }), context);
  }
  it('re-enters the queued behavior context for deferred delivery', async () => {
    const service = createService({});
    const seen: unknown[] = [];
    jest
      .spyOn(service as any, 'deliverConversationMessage')
      .mockImplementation(() => {
        seen.push(behaviorContext.getStore());
        return Promise.resolve({
          disposition: 'started',
          client_request_id: requestId,
        });
      });
    const queue = {
      process: jest.fn((_key: string, deliver: (input: unknown) => unknown) =>
        deliver(job),
      ),
    };
    await (service as any).processSubmission(queue, 'scope');
    expect(seen).toEqual([runBehavior]);
    await (service as any).processSubmission(
      {
        process: jest.fn((_key: string, deliver) =>
          deliver({ ...job, behavior: undefined }),
        ),
      },
      'scope',
    );
    expect(seen).toEqual([runBehavior, undefined]);
  });
  it('stamps the queue-started assistant row and completes the run behavior', async () => {
    const { service, create, behaviorService } = handlerService();
    const context: Record<string, unknown> = {
      queryId: 'initial',
      runId: 'run',
      parentId: 'initial',
      answerTiming: answerTiming(),
    };
    const handler = handlerOf(service);
    await handler(
      JSON.stringify({
        response_type: 'bos',
        role: OpenAIMessageRole.ASSISTANT,
      }),
      context,
    );
    await handler(
      JSON.stringify({
        response_type: 'delta',
        message: { content: 'answer' },
      }),
      context,
    );
    await handler(JSON.stringify({ response_type: 'eos' }), context);
    await handler(JSON.stringify({ response_type: 'done' }), context);
    expect(create.mock.calls[0][3].attrs.behavior_action_id).toBe(
      runBehavior.action_id,
    );
    expect(behaviorService.result).toHaveBeenCalledWith(runBehavior, 'success');
  });
  it('attributes a steered deferred delivery to the steered action', async () => {
    const { service, create, finalizeAnswerTiming, behaviorService } =
      handlerService();
    const context: Record<string, unknown> = {
      canSteer: true,
      queryId: 'initial',
      runId: 'run',
      parentId: 'initial',
      answerTiming: answerTiming(),
    };
    const handler = handlerOf(service);
    await steer(handler, context, requestId);
    await handler(JSON.stringify({ response_type: 'done' }), context);
    const rows = create.mock.calls.map((call) => call[3].attrs);
    expect(rows[0].behavior_action_id).toBe(steeredBehavior.action_id);
    expect(rows[1].behavior_action_id).toBe(steeredBehavior.action_id);
    expect(rows[0].client_request_id).toBe(requestId);
    expect(finalizeAnswerTiming).toHaveBeenCalledWith(
      'assistant-2',
      expect.objectContaining({ status: 'complete' }),
    );
    expect(behaviorService.result).toHaveBeenCalledWith(
      steeredBehavior,
      'success',
    );
    expect(behaviorService.result).toHaveBeenCalledWith(runBehavior, 'success');
  });
  it('completes both steered actions in a two-steer run', async () => {
    const { service, create, finalizeAnswerTiming, behaviorService } =
      handlerService();
    const context: Record<string, unknown> = {
      canSteer: true,
      queryId: 'initial',
      runId: 'run',
      parentId: 'initial',
      answerTiming: answerTiming(),
    };
    const handler = handlerOf(service);
    await steer(handler, context, requestId);
    await steer(handler, context, secondRequestId);
    await handler(JSON.stringify({ response_type: 'done' }), context);
    const rows = create.mock.calls.map((call) => call[3].attrs);
    expect(rows.map((attrs) => attrs.behavior_action_id)).toEqual([
      steeredBehavior.action_id,
      steeredBehavior.action_id,
      secondSteeredBehavior.action_id,
      secondSteeredBehavior.action_id,
    ]);
    expect(
      finalizeAnswerTiming.mock.calls.slice(0, 2).map((call) => call[0]),
    ).toEqual(['assistant-2', 'assistant-4']);
    expect(
      finalizeAnswerTiming.mock.calls
        .slice(0, 2)
        .map((call) => (call[1] as { status: string }).status),
    ).toEqual(['complete', 'complete']);
    expect(behaviorService.result).toHaveBeenCalledWith(
      steeredBehavior,
      'success',
    );
    expect(behaviorService.result).toHaveBeenCalledWith(
      secondSteeredBehavior,
      'success',
    );
  });
  it('attributes two direct steers delivered in one batch to their own turns', async () => {
    const { service, create, finalizeAnswerTiming, behaviorService } =
      handlerService();
    const context: Record<string, unknown> = {
      canSteer: true,
      queryId: 'initial',
      runId: 'run',
      parentId: 'initial',
      answerTiming: answerTiming(),
    };
    const handler = handlerOf(service);
    for (const id of [requestId, secondRequestId]) {
      await handler(
        JSON.stringify({
          response_type: 'bos',
          role: OpenAIMessageRole.USER,
          attrs: { composer: { client_request_id: id } },
        }),
        context,
      );
    }
    for (const answer of ['first answer', 'second answer']) {
      await handler(
        JSON.stringify({
          response_type: 'bos',
          role: OpenAIMessageRole.ASSISTANT,
        }),
        context,
      );
      await handler(
        JSON.stringify({
          response_type: 'delta',
          message: { content: answer },
        }),
        context,
      );
      await handler(JSON.stringify({ response_type: 'eos' }), context);
    }
    await handler(JSON.stringify({ response_type: 'done' }), context);

    const rows = create.mock.calls.map((call) => call[3].attrs);
    expect(rows.map((attrs) => attrs.behavior_action_id)).toEqual([
      steeredBehavior.action_id,
      secondSteeredBehavior.action_id,
      steeredBehavior.action_id,
      secondSteeredBehavior.action_id,
    ]);
    expect(
      finalizeAnswerTiming.mock.calls.map((call) => call[0]).slice(0, 2),
    ).toEqual(['assistant-3', 'assistant-4']);
    expect(behaviorService.result).toHaveBeenCalledWith(
      steeredBehavior,
      'success',
    );
    expect(behaviorService.result).toHaveBeenCalledWith(
      secondSteeredBehavior,
      'success',
    );
  });
  it('closes an interrupted steer before attributing the next steer', async () => {
    const { service, create, finalizeAnswerTiming, behaviorService } =
      handlerService();
    const context: Record<string, unknown> = {
      canSteer: true,
      queryId: 'initial',
      runId: 'run',
      parentId: 'initial',
      answerTiming: answerTiming(),
    };
    const handler = handlerOf(service);
    // steer1's model call is armed but has produced no content when steer2
    // arrives.
    await handler(
      JSON.stringify({
        response_type: 'bos',
        role: OpenAIMessageRole.USER,
        attrs: { composer: { client_request_id: requestId } },
      }),
      context,
    );
    await handler(
      JSON.stringify({
        response_type: 'bos',
        role: OpenAIMessageRole.ASSISTANT,
      }),
      context,
    );
    await handler(
      JSON.stringify({
        response_type: 'bos',
        role: OpenAIMessageRole.USER,
        attrs: { composer: { client_request_id: secondRequestId } },
      }),
      context,
    );
    await handler(
      JSON.stringify({
        response_type: 'bos',
        role: OpenAIMessageRole.ASSISTANT,
      }),
      context,
    );
    await handler(
      JSON.stringify({ response_type: 'delta', message: { content: '火星' } }),
      context,
    );
    await handler(JSON.stringify({ response_type: 'eos' }), context);
    await handler(JSON.stringify({ response_type: 'done' }), context);

    const rows = create.mock.calls.map((call) => call[3].attrs);
    expect(rows.map((attrs) => attrs.behavior_action_id)).toEqual([
      steeredBehavior.action_id,
      steeredBehavior.action_id,
      secondSteeredBehavior.action_id,
      secondSteeredBehavior.action_id,
    ]);
    // The interrupted empty turn is finalized on its own row; the second
    // steer's answer row is finalized when it closes.
    expect(finalizeAnswerTiming).toHaveBeenCalledWith(
      'assistant-2',
      expect.objectContaining({ status: 'complete' }),
    );
    expect(finalizeAnswerTiming).toHaveBeenCalledWith(
      'assistant-4',
      expect.objectContaining({ status: 'complete' }),
    );
    expect(behaviorService.result).toHaveBeenCalledWith(
      steeredBehavior,
      'success',
    );
    expect(behaviorService.result).toHaveBeenCalledWith(
      secondSteeredBehavior,
      'success',
    );
  });
  it('fails a tool-call steered turn when the run errors', async () => {
    const {
      service,
      update,
      setAnswerTiming,
      finalizeAnswerTiming,
      behaviorService,
    } = handlerService();
    update.mockResolvedValueOnce({
      id: 'assistant-2',
      message: {
        role: 'assistant',
        content: 'partial',
        tool_calls: [{ id: 'tool' }],
      },
      attrs: {},
    } as any);
    const context: Record<string, unknown> = {
      canSteer: true,
      queryId: 'initial',
      runId: 'run',
      parentId: 'initial',
      answerTiming: answerTiming(),
    };
    const handler = handlerOf(service);
    await steer(handler, context, requestId);
    await handler(
      JSON.stringify({ response_type: 'error', message: 'boom' }),
      context,
    );
    expect(behaviorService.result).toHaveBeenCalledWith(
      steeredBehavior,
      'failed',
    );
    expect(behaviorService.result).not.toHaveBeenCalledWith(
      steeredBehavior,
      'success',
    );
    // The closed SUCCESS row takes the failed timing through the closed-row
    // finalizer, not setAnswerTiming (which requires a FAILED row).
    expect(finalizeAnswerTiming).toHaveBeenCalledWith(
      'assistant-2',
      expect.objectContaining({ status: 'failed' }),
    );
    expect(setAnswerTiming).not.toHaveBeenCalledWith(
      'assistant-2',
      expect.objectContaining({ status: 'failed' }),
    );
  });
  it('finalizes the initial turn row at the run outcome after an eos-first steer', async () => {
    const { service, create, update, finalizeAnswerTiming, behaviorService } =
      handlerService();
    const context: Record<string, unknown> = {
      canSteer: true,
      queryId: 'initial',
      runId: 'run',
      parentId: 'initial',
      answerTiming: answerTiming(),
    };
    const handler = handlerOf(service);
    // The armed initial turn's assistant row is closed by its eos BEFORE the
    // steer user row arrives; the timer must remember that closed row.
    update.mockResolvedValueOnce({
      id: 'assistant-1',
      message: { role: 'assistant', content: '' },
      attrs: { behavior_action_id: runBehavior.action_id },
    } as any);
    await handler(
      JSON.stringify({
        response_type: 'bos',
        role: OpenAIMessageRole.ASSISTANT,
      }),
      context,
    );
    await handler(JSON.stringify({ response_type: 'eos' }), context);
    await handler(
      JSON.stringify({
        response_type: 'bos',
        role: OpenAIMessageRole.USER,
        attrs: { composer: { client_request_id: requestId } },
      }),
      context,
    );
    await handler(
      JSON.stringify({
        response_type: 'bos',
        role: OpenAIMessageRole.ASSISTANT,
      }),
      context,
    );
    await handler(
      JSON.stringify({ response_type: 'delta', message: { content: '地球' } }),
      context,
    );
    await handler(JSON.stringify({ response_type: 'eos' }), context);
    // The steered eos finalized its own row; the initial row still waits.
    expect(finalizeAnswerTiming).not.toHaveBeenCalledWith(
      'assistant-1',
      expect.anything(),
    );
    await handler(JSON.stringify({ response_type: 'done' }), context);

    expect(finalizeAnswerTiming).toHaveBeenCalledWith(
      'assistant-1',
      expect.objectContaining({ status: 'complete' }),
    );
    expect(
      create.mock.calls.map((call) => call[3].attrs.behavior_action_id),
    ).toEqual([
      runBehavior.action_id,
      steeredBehavior.action_id,
      steeredBehavior.action_id,
    ]);
    expect(finalizeAnswerTiming).toHaveBeenCalledWith(
      'assistant-3',
      expect.objectContaining({ status: 'complete' }),
    );
    expect(behaviorService.result).toHaveBeenCalledWith(
      steeredBehavior,
      'success',
    );
    expect(behaviorService.result).toHaveBeenCalledWith(runBehavior, 'success');
  });
  it('finalizes the initial turn row as failed when the run errors after a steer', async () => {
    const { service, update, finalizeAnswerTiming, behaviorService } =
      handlerService();
    const context: Record<string, unknown> = {
      canSteer: true,
      queryId: 'initial',
      runId: 'run',
      parentId: 'initial',
      answerTiming: answerTiming(),
    };
    const handler = handlerOf(service);
    update.mockResolvedValueOnce({
      id: 'assistant-1',
      message: { role: 'assistant', content: '' },
      attrs: { behavior_action_id: runBehavior.action_id },
    } as any);
    await handler(
      JSON.stringify({
        response_type: 'bos',
        role: OpenAIMessageRole.ASSISTANT,
      }),
      context,
    );
    await handler(JSON.stringify({ response_type: 'eos' }), context);
    await handler(
      JSON.stringify({
        response_type: 'bos',
        role: OpenAIMessageRole.USER,
        attrs: { composer: { client_request_id: requestId } },
      }),
      context,
    );
    await handler(
      JSON.stringify({ response_type: 'error', message: 'boom' }),
      context,
    );
    expect(finalizeAnswerTiming).toHaveBeenCalledWith(
      'assistant-1',
      expect.objectContaining({ status: 'failed' }),
    );
    expect(behaviorService.result).toHaveBeenCalledWith(runBehavior, 'failed');
  });
  it('finalizes the initial turn row before the stop stamps stopped_runs', async () => {
    const { service, update, finalizeAnswerTiming } = handlerService();
    const context: Record<string, unknown> = {
      canSteer: true,
      queryId: 'initial',
      runId: 'run',
      parentId: 'initial',
      answerTiming: answerTiming(),
    };
    const handler = handlerOf(service);
    update.mockResolvedValueOnce({
      id: 'assistant-1',
      message: { role: 'assistant', content: '' },
      attrs: { behavior_action_id: runBehavior.action_id },
    } as any);
    // Real order: the initial assistant row is eos-closed, then the steer
    // user frame arrives, then the save-driven stop.
    await handler(
      JSON.stringify({
        response_type: 'bos',
        role: OpenAIMessageRole.ASSISTANT,
      }),
      context,
    );
    await handler(JSON.stringify({ response_type: 'eos' }), context);
    await handler(
      JSON.stringify({
        response_type: 'bos',
        role: OpenAIMessageRole.USER,
        attrs: { composer: { client_request_id: requestId } },
      }),
      context,
    );
    const stopRunning = jest.fn().mockResolvedValue(null);
    (service as any).messagesService.stopRunning = stopRunning;
    jest.spyOn(service as any, 'getRedisClient').mockResolvedValue(null);
    const session = {
      key: 'k',
      namespaceId: 'n',
      conversationId: 'c',
      userId: 'u',
      shareId: '',
      subscribers: new Set(),
      events: [],
      controller: new AbortController(),
      handlerContext: context,
      finished: false,
    };
    await (service as any).stopSession(session);
    expect(finalizeAnswerTiming).toHaveBeenCalledWith(
      'assistant-1',
      expect.objectContaining({ status: 'stopped' }),
    );
    // The finalizer must run before stopRunning records stopped_runs; the
    // closed-row finalizer refuses a stopped run.
    expect(finalizeAnswerTiming.mock.invocationCallOrder[0]).toBeLessThan(
      stopRunning.mock.invocationCallOrder[0],
    );
  });
  it('settles the initiating action when a decision resume completes', async () => {
    const { service, behaviorService } = handlerService();
    const decisionBehavior = {
      ...runBehavior,
      action_id: '44444444-4444-4444-8444-444444444444',
    };
    const initiatingBehavior = {
      ...runBehavior,
      action_id: '55555555-5555-4555-8555-555555555555',
    };
    const handler = behaviorContext.run(decisionBehavior, () =>
      service.agentHandler('n', 'c', 'u', jest.fn(), false, {
        streamId: 'active-stream',
      } as AgentStream),
    );
    const context: Record<string, unknown> = {
      queryId: 'decision',
      runId: 'run-2',
      parentId: 'approval',
      answerTiming: answerTiming(),
      resumeBehaviors: [initiatingBehavior],
    };
    await handler(
      JSON.stringify({
        response_type: 'bos',
        role: OpenAIMessageRole.ASSISTANT,
      }),
      context,
    );
    await handler(
      JSON.stringify({ response_type: 'delta', message: { content: 'done' } }),
      context,
    );
    await handler(JSON.stringify({ response_type: 'eos' }), context);
    await handler(JSON.stringify({ response_type: 'done' }), context);

    expect(behaviorService.result).toHaveBeenCalledWith(
      initiatingBehavior,
      'success',
    );
    expect(behaviorService.result).toHaveBeenCalledWith(
      decisionBehavior,
      'success',
    );
    expect(
      behaviorService.result.mock.calls.filter(
        (call) =>
          (call[0] as { action_id?: string }).action_id ===
          decisionBehavior.action_id,
      ),
    ).toHaveLength(1);
  });
  it('settles the initiating action as failed when the decision resume errors', async () => {
    const { service, behaviorService } = handlerService();
    const decisionBehavior = {
      ...runBehavior,
      action_id: '44444444-4444-4444-8444-444444444444',
    };
    const initiatingBehavior = {
      ...runBehavior,
      action_id: '55555555-5555-4555-8555-555555555555',
    };
    const handler = behaviorContext.run(decisionBehavior, () =>
      service.agentHandler('n', 'c', 'u', jest.fn(), false, {
        streamId: 'active-stream',
      } as AgentStream),
    );
    const context: Record<string, unknown> = {
      queryId: 'decision',
      runId: 'run-2',
      parentId: 'approval',
      answerTiming: answerTiming(),
      resumeBehaviors: [initiatingBehavior],
    };
    await handler(
      JSON.stringify({
        response_type: 'bos',
        role: OpenAIMessageRole.ASSISTANT,
      }),
      context,
    );
    await handler(
      JSON.stringify({ response_type: 'error', message: 'boom' }),
      context,
    );
    expect(behaviorService.result).toHaveBeenCalledWith(
      initiatingBehavior,
      'failed',
    );
  });
  it('settles the initiating action as cancelled when the decision run stops', async () => {
    const { service, behaviorService } = handlerService();
    const initiatingBehavior = {
      ...runBehavior,
      action_id: '55555555-5555-4555-8555-555555555555',
    };
    const context: Record<string, unknown> = {
      behavior: runBehavior,
      answerTiming: answerTiming(),
      resumeBehaviors: [initiatingBehavior],
    };
    (service as any).messagesService.stopRunning = jest
      .fn()
      .mockResolvedValue(null);
    jest.spyOn(service as any, 'getRedisClient').mockResolvedValue(null);
    const session = {
      key: 'k',
      namespaceId: 'n',
      conversationId: 'c',
      userId: 'u',
      shareId: '',
      subscribers: new Set(),
      events: [],
      controller: new AbortController(),
      handlerContext: context,
      finished: false,
    };
    await (service as any).stopSession(session);
    expect(behaviorService.result).toHaveBeenCalledWith(
      initiatingBehavior,
      'cancelled',
    );
  });
  it('cancels a steered behavior when the run stops', async () => {
    const { service, finalizeAnswerTiming, behaviorService } = handlerService();
    const context: Record<string, unknown> = {
      behavior: runBehavior,
      answerTiming: answerTiming(),
      pendingSteered: new Map([
        [
          steeredBehavior.action_id,
          { behavior: steeredBehavior, lastAssistantRowId: 'assistant-9' },
        ],
      ]),
    };
    (service as any).messagesService.stopRunning = jest
      .fn()
      .mockResolvedValue(null);
    jest.spyOn(service as any, 'getRedisClient').mockResolvedValue(null);
    const session = {
      key: 'k',
      namespaceId: 'n',
      conversationId: 'c',
      userId: 'u',
      shareId: '',
      subscribers: new Set(),
      events: [],
      controller: new AbortController(),
      handlerContext: context,
      finished: false,
    };
    await (service as any).stopSession(session);
    expect(behaviorService.result).toHaveBeenCalledWith(
      steeredBehavior,
      'cancelled',
    );
    expect(finalizeAnswerTiming).toHaveBeenCalledWith(
      'assistant-9',
      expect.objectContaining({ status: 'stopped' }),
    );
  });
  it.each([
    ['eos', 'success', 'complete'],
    ['newer steer', 'success', 'complete'],
    ['done', 'success', 'complete'],
    ['error', 'failed', 'failed'],
    ['stop', 'cancelled', 'stopped'],
  ])(
    'settles the open steered turn from the %s source as %s',
    async (source, outcome, timingStatus) => {
      const { service, finalizeAnswerTiming, behaviorService } =
        handlerService();
      const context: Record<string, unknown> = {
        canSteer: true,
        queryId: 'initial',
        runId: 'run',
        parentId: 'initial',
        answerTiming: answerTiming(),
      };
      const settle = jest.spyOn(service as any, 'settleSteeredTurn');
      const sends: string[] = [];
      const send = jest.fn((data: string) => {
        sends.push(data);
        return Promise.resolve();
      });
      const handler = behaviorContext.run(runBehavior, () =>
        service.agentHandler('n', 'c', 'u', send, false, {
          streamId: 'active-stream',
        } as AgentStream),
      );
      const sessionSends: string[] = [];
      let rowId = 'assistant-2';
      if (source === 'stop') {
        rowId = 'assistant-9';
        jest
          .spyOn(service as any, 'sendSessionData')
          .mockImplementation((_target: unknown, data: string) => {
            sessionSends.push(data);
            return Promise.resolve();
          });
        context.pendingSteered = new Map([
          [
            steeredBehavior.action_id,
            { behavior: steeredBehavior, lastAssistantRowId: rowId },
          ],
        ]);
        context.steeredQueue = [steeredBehavior];
        context.assistantSteeredBehavior = steeredBehavior;
        (service as any).messagesService.stopRunning = jest
          .fn()
          .mockResolvedValue(null);
        jest.spyOn(service as any, 'getRedisClient').mockResolvedValue(null);
        const session = {
          key: 'k',
          namespaceId: 'n',
          conversationId: 'c',
          userId: 'u',
          shareId: '',
          subscribers: new Set(),
          events: [],
          controller: new AbortController(),
          handlerContext: context,
          finished: false,
        };
        await (service as any).stopSession(session);
      } else {
        await handler(
          JSON.stringify({
            response_type: 'bos',
            role: OpenAIMessageRole.USER,
            attrs: { composer: { client_request_id: requestId } },
          }),
          context,
        );
        await handler(
          JSON.stringify({
            response_type: 'bos',
            role: OpenAIMessageRole.ASSISTANT,
          }),
          context,
        );
        if (source === 'eos') {
          await handler(
            JSON.stringify({
              response_type: 'delta',
              message: { content: 'answer' },
            }),
            context,
          );
          await handler(JSON.stringify({ response_type: 'eos' }), context);
        } else if (source === 'newer steer') {
          await handler(
            JSON.stringify({
              response_type: 'bos',
              role: OpenAIMessageRole.USER,
              attrs: { composer: { client_request_id: secondRequestId } },
            }),
            context,
          );
        } else if (source === 'done') {
          await handler(JSON.stringify({ response_type: 'done' }), context);
        } else {
          await handler(
            JSON.stringify({ response_type: 'error', message: 'boom' }),
            context,
          );
        }
      }

      expect(finalizeAnswerTiming).toHaveBeenCalledWith(
        rowId,
        expect.objectContaining({ status: timingStatus }),
      );
      const steeredResults = behaviorService.result.mock.calls.filter(
        (call) =>
          (call[0] as { action_id?: string }).action_id ===
          steeredBehavior.action_id,
      );
      expect(steeredResults).toEqual([
        [
          expect.objectContaining({ action_id: steeredBehavior.action_id }),
          outcome,
        ],
      ]);
      const pending = context.pendingSteered as
        | Map<string, unknown>
        | undefined;
      const queue = context.steeredQueue as
        | Array<{ action_id: string }>
        | undefined;
      if (source === 'newer steer') {
        // The settled turn is gone; the newer steer is armed for its turn.
        expect(context.assistantSteeredBehavior).toBeUndefined();
        expect(pending?.has(steeredBehavior.action_id)).toBe(false);
        expect((queue ?? []).map((behavior) => behavior.action_id)).toEqual([
          secondSteeredBehavior.action_id,
        ]);
      } else {
        expect(pending?.size ?? 0).toBe(0);
        expect(queue ?? []).toEqual([]);
        expect(context.assistantSteeredBehavior).toBeUndefined();
      }
      // Only the eos close wires an emitter into the settle; the newer-steer,
      // done, error and stop paths pass none, so no settle delta can be sent.
      expect(settle).toHaveBeenCalledTimes(1);
      const settleOptions = settle.mock.calls[0][3] as {
        emit?: (...args: unknown[]) => unknown;
      };
      if (source === 'eos') expect(typeof settleOptions.emit).toBe('function');
      else expect(settleOptions.emit).toBeUndefined();
      // The eos settle emits exactly one answer-timing delta. The error path
      // also emits its own run-level failed timing delta, which is separate
      // from the settle and pinned by the error-path tests.
      if (source !== 'error') {
        const settleDeltas = [...sends, ...sessionSends].filter((data) => {
          const chunk = JSON.parse(data);
          return chunk.response_type === 'delta' && chunk.attrs?.answer_timing;
        });
        if (source === 'eos') expect(settleDeltas).toHaveLength(1);
        else expect(settleDeltas).toEqual([]);
      }
    },
  );

  it('writes the timing, emits and completes the action in that order at a steered eos', async () => {
    const order: string[] = [];
    const { service, finalizeAnswerTiming, behaviorService } = handlerService();
    finalizeAnswerTiming.mockImplementation((id: string, timing: unknown) => {
      order.push('timing');
      return Promise.resolve({
        id,
        message: { role: 'assistant' },
        attrs: { answer_timing: timing },
      });
    });
    behaviorService.result.mockImplementation((...args: unknown[]) => {
      order.push(`result:${String(args[1])}`);
      return Promise.resolve(undefined);
    });
    const send = jest.fn((data: string) => {
      const chunk = JSON.parse(data);
      if (chunk.response_type === 'delta' && chunk.attrs?.answer_timing)
        order.push('emit');
      return Promise.resolve();
    });
    const handler = behaviorContext.run(runBehavior, () =>
      service.agentHandler('n', 'c', 'u', send, false, {
        streamId: 'active-stream',
      } as AgentStream),
    );
    const context: Record<string, unknown> = {
      canSteer: true,
      queryId: 'initial',
      runId: 'run',
      parentId: 'initial',
      answerTiming: answerTiming(),
    };
    await steer(handler, context, requestId);

    expect(order).toEqual(['timing', 'emit', 'result:success']);
    expect(finalizeAnswerTiming).toHaveBeenCalledWith(
      'assistant-2',
      expect.objectContaining({ status: 'complete' }),
    );
  });

  it('keeps settling every pending turn when the timing and behavior writes reject', async () => {
    const { service, finalizeAnswerTiming, behaviorService } = handlerService();
    finalizeAnswerTiming.mockRejectedValue(new Error('db down'));
    behaviorService.result.mockRejectedValue(new Error('behavior down'));
    const second = {
      ...steeredBehavior,
      action_id: '55555555-5555-4555-8555-555555555555',
    };
    const context: Record<string, unknown> = {
      canSteer: true,
      queryId: 'initial',
      runId: 'run',
      parentId: 'initial',
      answerTiming: answerTiming(),
      pendingSteered: new Map([
        [
          steeredBehavior.action_id,
          { behavior: steeredBehavior, lastAssistantRowId: 'assistant-1' },
        ],
        [
          second.action_id,
          { behavior: second, lastAssistantRowId: 'assistant-2' },
        ],
      ]),
      steeredQueue: [steeredBehavior, second],
      assistantSteeredBehavior: steeredBehavior,
    };
    const handler = handlerOf(service);
    await handler(
      JSON.stringify({ response_type: 'error', message: 'boom' }),
      context,
    );

    expect(finalizeAnswerTiming).toHaveBeenCalledTimes(2);
    const steeredResults = behaviorService.result.mock.calls.filter((call) =>
      [steeredBehavior.action_id, second.action_id].includes(
        (call[0] as { action_id?: string }).action_id ?? '',
      ),
    );
    expect(
      steeredResults.map((call) => [
        (call[0] as { action_id: string }).action_id,
        call[1],
      ]),
    ).toEqual([
      [steeredBehavior.action_id, 'failed'],
      [second.action_id, 'failed'],
    ]);
    expect(context.pendingSteered).toBeUndefined();
    expect(context.steeredQueue).toBeUndefined();
    expect(context.assistantSteeredBehavior).toBeUndefined();
  });

  it('skips the behavior result when the steered eos emit throws', async () => {
    const { service, finalizeAnswerTiming, behaviorService } = handlerService();
    const send = jest.fn((data: string) => {
      const chunk = JSON.parse(data);
      if (chunk.response_type === 'delta' && chunk.attrs?.answer_timing)
        throw new Error('sse down');
      return Promise.resolve();
    });
    const handler = behaviorContext.run(runBehavior, () =>
      service.agentHandler('n', 'c', 'u', send, false, {
        streamId: 'active-stream',
      } as AgentStream),
    );
    const context: Record<string, unknown> = {
      canSteer: true,
      queryId: 'initial',
      runId: 'run',
      parentId: 'initial',
      answerTiming: answerTiming(),
    };
    await expect(steer(handler, context, requestId)).rejects.toThrow(
      'sse down',
    );
    expect(finalizeAnswerTiming).toHaveBeenCalledWith(
      'assistant-2',
      expect.objectContaining({ status: 'complete' }),
    );
    const steeredResults = behaviorService.result.mock.calls.filter(
      (call) =>
        (call[0] as { action_id?: string }).action_id ===
        steeredBehavior.action_id,
    );
    expect(steeredResults).toEqual([]);
  });

  it('completes the queued behavior when delivery cannot start a turn', async () => {
    const behaviorService = {
      result: jest.fn((...args: unknown[]) => {
        void args;
        return Promise.resolve(undefined);
      }),
    };
    const service = createService({ behaviorService });
    jest
      .spyOn(service as any, 'deliverConversationMessage')
      .mockRejectedValue(new HttpException('bad request', 400));
    const queue = {
      process: jest.fn((_key: string, deliver: (input: unknown) => unknown) =>
        deliver(job),
      ),
    };
    await (service as any).processSubmission(queue, 'scope');
    await expect(queue.process.mock.results[0].value).resolves.toMatchObject({
      disposition: 'failed',
      client_request_id: requestId,
    });
    expect(behaviorService.result).toHaveBeenCalledWith(runBehavior, 'failed');
  });
  it.each([
    ['ios', 'ios'],
    ['android', 'android'],
    [undefined, 'web'],
  ])('traces a queue-started run as %s', async (platform, expected) => {
    const service = createService({
      conversationsService: { findOneForUserInNamespace: jest.fn() },
      messagesService: { findSubmitted: jest.fn() },
    });
    jest.spyOn(service as any, 'getRedisClient').mockResolvedValue({
      get: jest.fn().mockResolvedValue(undefined),
      exists: jest.fn().mockResolvedValue(0),
      eval: jest.fn().mockResolvedValue(0),
    });
    const start = jest
      .spyOn(service as any, 'openUserAgentStream')
      .mockResolvedValue(
        of({
          data: JSON.stringify({
            response_type: 'bos',
            role: OpenAIMessageRole.USER,
            id: 'persisted',
            attrs: { client_request_id: requestId },
          }),
        }),
      );
    await (service as any).deliverConversationMessage({
      ...job,
      platform,
    });
    expect(start.mock.calls[0][7]).toEqual({ platform: expected });
  });
});

describe('pending save gate', () => {
  function gateService() {
    const service = createService({});
    const client = {
      exists: jest.fn().mockResolvedValue(0),
      set: jest.fn().mockResolvedValue('OK'),
      eval: jest.fn().mockResolvedValue(0),
    };
    jest.spyOn(service as any, 'getRedisClient').mockResolvedValue(client);
    const sleep = jest
      .spyOn(service as any, 'sleep')
      .mockResolvedValue(undefined);
    return { service, client, sleep };
  }

  it('waits out a pending save before taking the conversation lock', async () => {
    const { service, client, sleep } = gateService();
    let checks = 0;
    client.eval.mockImplementation((script: string) => {
      if (script !== IS_SAVE_PENDING) return Promise.resolve(1);
      checks += 1;
      return Promise.resolve(checks <= 2 ? 1 : 0);
    });

    const release = await service.acquireConversationLock('n', 'c', 'u', '');

    expect(checks).toBe(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(client.eval).toHaveBeenCalledWith(
      IS_SAVE_PENDING,
      expect.objectContaining({
        keys: [saveGateKey('user:u:n:c')],
        arguments: [expect.any(String)],
      }),
    );
    expect(client.set).toHaveBeenCalledWith(
      'wizard:lock:conversation:n:c',
      expect.any(String),
      { NX: true, EX: 30 },
    );
    await release?.();
  });

  it('takes the lock without checking the gate when asked to ignore it', async () => {
    const { service, client } = gateService();

    const release = await service.acquireConversationLock('n', 'c', 'u', '', {
      ignoreSaveGate: true,
    });

    expect(client.eval).not.toHaveBeenCalledWith(
      IS_SAVE_PENDING,
      expect.anything(),
    );
    expect(client.set).toHaveBeenCalledTimes(1);
    await release?.();
  });

  it.each([
    ['a decision turn', '', { tool_call: { decisions: [{ type: 'reject' }] } }],
    ['a share stream', 'share-1', {}],
    ['a normal ask', '', {}],
  ])('passes the gate bypass for %s', async (label, shareId, extra) => {
    const found = jest.fn().mockResolvedValue(null);
    const service = createService({
      messagesService: { findLatest: found },
    });
    jest.spyOn(service as any, 'getRedisClient').mockResolvedValue(null);
    const claim = jest
      .spyOn(service as any, 'claimStreamActive')
      .mockResolvedValue(undefined);
    const acquire = jest
      .spyOn(service, 'acquireConversationLock')
      .mockResolvedValue(null);

    await (service as any).resolveStreamParent(
      'n',
      { conversation_id: 'c', query: 'q', tools: [], ...extra },
      'u',
      shareId,
      'latest',
    );

    const expected =
      Boolean(shareId) || Boolean((extra as { tool_call?: unknown }).tool_call);
    expect(acquire).toHaveBeenCalledWith('n', 'c', 'u', shareId, {
      ignoreSaveGate: expected,
    });
    expect(claim).toHaveBeenCalled();
  });

  it('keeps a queued ask undelivered while a save is pending', async () => {
    const service = createService({
      conversationsService: { findOneForUserInNamespace: jest.fn() },
      messagesService: {
        findSubmitted: jest.fn(),
        findOneInConversation: jest.fn(),
      },
    });
    const client = {
      get: jest.fn().mockResolvedValue(undefined),
      exists: jest.fn().mockResolvedValue(0),
      eval: jest.fn().mockResolvedValue(1),
    };
    jest.spyOn(service as any, 'getRedisClient').mockResolvedValue(client);
    const start = jest.spyOn(service as any, 'openUserAgentStream');
    const steer = jest.spyOn(service, 'submitSteer');

    await expect(
      (service as any).deliverConversationMessage({
        userId: 'u',
        namespaceId: 'n',
        conversationId: 'c',
        body: {
          query: 'Continue',
          tools: [],
          client_request_id: '14edee90-e083-48c6-ab81-ceb94c77ae03',
        },
      }),
    ).resolves.toBeUndefined();
    expect(start).not.toHaveBeenCalled();
    expect(steer).not.toHaveBeenCalled();
  });

  it('replays a finished submission before checking the save gate', async () => {
    const service = createService({
      conversationsService: { findOneForUserInNamespace: jest.fn() },
      messagesService: {
        findSubmitted: jest.fn().mockResolvedValue({
          id: 'stored-message',
          status: MessageStatus.SUCCESS,
          message: { content: 'Continue' },
          attrs: { turn_run_id: 'run-1' },
        }),
      },
    });
    const evalMock = jest.fn();
    jest.spyOn(service as any, 'getRedisClient').mockResolvedValue({
      get: jest.fn(),
      exists: jest.fn(),
      eval: evalMock,
    });

    await expect(
      (service as any).deliverConversationMessage({
        userId: 'u',
        namespaceId: 'n',
        conversationId: 'c',
        body: {
          query: 'Continue',
          tools: [],
          client_request_id: '14edee90-e083-48c6-ab81-ceb94c77ae03',
        },
      }),
    ).resolves.toMatchObject({ disposition: 'steered', id: 'stored-message' });
    expect(evalMock).not.toHaveBeenCalled();
  });

  it('shares one admission deadline across a recursive re-claim', async () => {
    jest.useFakeTimers();
    try {
      const service = createService({});
      const start = Date.now();
      let activeChecks = 0;
      const client = {
        exists: jest.fn(() => {
          activeChecks += 1;
          if (activeChecks <= 4) return Promise.resolve(1);
          if (activeChecks === 5) return Promise.resolve(0);
          return Promise.resolve(1);
        }),
        set: jest.fn().mockResolvedValue('OK'),
        eval: jest.fn().mockResolvedValue(0),
      };
      jest.spyOn(service as any, 'getRedisClient').mockResolvedValue(client);
      jest.spyOn(service as any, 'sleep').mockImplementation(() => {
        jest.advanceTimersByTime(250);
        return Promise.resolve();
      });

      await expect(
        service.acquireConversationLock('n', 'c', 'u', ''),
      ).rejects.toMatchObject({ code: 'CONVERSATION_BUSY' });

      // A fresh 290s window per recursion would nearly double the wait.
      expect(Date.now() - start).toBeLessThanOrEqual(290_500);
      expect(activeChecks).toBeGreaterThan(4);
    } finally {
      jest.useRealTimers();
    }
  });

  it('stores the gate key in the steer inbox of a pro run', async () => {
    const service = createService({
      wizardApiService: {
        resolveAgentTarget: jest
          .fn()
          .mockResolvedValue({ baseUrl: 'http://wizard', target: 'pro' }),
        createAgentStream: jest.fn().mockResolvedValue({
          ok: true,
          headers: new Headers({ 'x-accept-steer': '1' }),
          body: null,
        }),
      },
    });
    const multi = {
      set: jest.fn().mockReturnThis(),
      hSet: jest.fn().mockReturnThis(),
      expire: jest.fn().mockReturnThis(),
      exec: jest.fn().mockResolvedValue([]),
    };
    jest.spyOn(service as any, 'getRedisClient').mockResolvedValue({
      multi: jest.fn().mockReturnValue(multi),
    });
    jest.spyOn(service as any, 'submissionQueue').mockResolvedValue(null);
    const session: {
      key: string;
      shareId: string;
      handlerContext: any;
      steerToken?: string;
    } = {
      key: 'user:u:n:c',
      shareId: '',
      handlerContext: {},
    };
    (service as any).streamSessions.set('stream-1', session);

    await expect(
      service.stream(
        'n',
        'ask',
        { user_id: 'u', messages: [] } as any,
        'request-1',
        jest.fn(),
        undefined,
        { streamId: 'stream-1' } as AgentStream,
      ),
    ).rejects.toMatchObject({ code: 'RESPONSE_BODY_NOT_READABLE' });

    expect(multi.hSet).toHaveBeenCalledWith(
      'wizard:steer:' + session.steerToken,
      expect.objectContaining({ save_gate: saveGateKey('user:u:n:c') }),
    );
  });
});

describe('save preemption stop helper', () => {
  const sessionFor = (key: string, interrupted = false) => ({
    key,
    namespaceId: 'n',
    conversationId: 'c',
    userId: 'u',
    shareId: '',
    subscribers: new Set(),
    events: [],
    controller: new AbortController(),
    handlerContext: {
      interrupted,
      queryId: 'query-1',
      runId: 'run-1',
      parentId: 'query-1',
    },
    finished: false,
  });
  const key = getStreamKey('n', 'c', 'u');

  it('does not stop an idle conversation', async () => {
    const service = createService({});
    const streaming = jest
      .spyOn(service, 'isConversationStreaming')
      .mockResolvedValue(false);
    const stop = jest.spyOn(service as any, 'stopSession');
    await expect(
      service.stopUserAgentStreamAndWait('u', 'n', 'c', 100),
    ).resolves.toBe('idle');
    expect(stop).not.toHaveBeenCalled();
    expect(streaming).toHaveBeenCalledTimes(1);
  });

  it('applies and confirms a stop of a local session', async () => {
    const service = createService({});
    (service as any).streamSessions.set(key, sessionFor(key));
    jest
      .spyOn(service, 'isConversationStreaming')
      .mockResolvedValueOnce(true)
      .mockResolvedValue(false);
    const row = { id: 'stopped-row' };
    const stop = jest
      .spyOn(service as any, 'stopSession')
      .mockResolvedValue(row);
    await expect(
      service.stopUserAgentStreamAndWait('u', 'n', 'c', 500),
    ).resolves.toBe('stopped');
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('runs a slow deployment hook once for a local session stop', async () => {
    let finish!: () => void;
    const onCancellationRequested = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const service = createService({
      agentStreamHooks: {
        onCallCompleted: jest.fn(),
        onStreamClosed: jest.fn(),
        onCancellationRequested,
      },
    });
    const session = {
      ...sessionFor(key),
      steerStopSupported: false,
    };
    (service as any).streamSessions.set(key, session);
    (service as any).messagesService = {
      stopRunning: jest
        .fn()
        .mockResolvedValue({ id: 'stopped-row', attrs: {} }),
    };
    jest
      .spyOn(service, 'isConversationStreaming')
      .mockResolvedValueOnce(true)
      .mockResolvedValue(false);
    jest
      .spyOn(service as any, 'markSessionCanceled')
      .mockResolvedValue(undefined);
    jest.spyOn(service as any, 'getRedisClient').mockResolvedValue(null);
    jest.spyOn(service as any, 'sendSessionData').mockResolvedValue(undefined);
    jest
      .spyOn(service as any, 'completeSession')
      .mockImplementation(() => undefined);

    const stopping = service.stopUserAgentStreamAndWait('u', 'n', 'c', 500);
    await new Promise((resolve) => setImmediate(resolve));
    expect(onCancellationRequested).toHaveBeenCalledTimes(1);
    expect(onCancellationRequested).toHaveBeenCalledWith('u', 'c');
    finish();

    await expect(stopping).resolves.toBe('stopped');
    // The helper leaves the hook to stopSession; it must not call it again.
    expect(onCancellationRequested).toHaveBeenCalledTimes(1);
    expect((service as any).messagesService.stopRunning).toHaveBeenCalledTimes(
      1,
    );
    expect(session.controller.signal.aborted).toBe(true);
  });

  it('treats a completed run as a no-op stop', async () => {
    const service = createService({});
    (service as any).streamSessions.set(key, sessionFor(key));
    jest
      .spyOn(service, 'isConversationStreaming')
      .mockResolvedValueOnce(true)
      .mockResolvedValue(false);
    jest.spyOn(service as any, 'stopSession').mockResolvedValue(null);
    await expect(
      service.stopUserAgentStreamAndWait('u', 'n', 'c', 500),
    ).resolves.toBe('closed');
  });

  it('does not stop a run whose terminal answer already closed', async () => {
    const onCancellationRequested = jest.fn();
    const service = createService({
      agentStreamHooks: {
        onCallCompleted: jest.fn(),
        onStreamClosed: jest.fn(),
        onCancellationRequested,
      },
    });
    const answer = {
      id: 'answer-row',
      status: MessageStatus.SUCCESS,
      message: { role: 'assistant', content: 'final answer' },
    };
    const session = {
      ...sessionFor(key),
      handlerContext: {
        queryId: 'query-1',
        runId: 'run-1',
        parentId: 'query-1',
        lastEos: { message: answer, endedAt: new Date(), monotonic: 1 },
        timingFinalized: true,
      },
    };
    (service as any).streamSessions.set(key, session);
    const stopRunning = jest.fn();
    (service as any).messagesService = { stopRunning };
    const mark = jest
      .spyOn(service as any, 'markSessionCanceled')
      .mockResolvedValue(undefined);
    jest.spyOn(service as any, 'getRedisClient').mockResolvedValue(null);
    const send = jest
      .spyOn(service as any, 'sendSessionData')
      .mockResolvedValue(undefined);
    const finalize = jest.spyOn(service as any, 'finalizeInitialTurnRow');
    const complete = jest
      .spyOn(service as any, 'completeSession')
      .mockImplementation(() => undefined);
    jest
      .spyOn(service, 'isConversationStreaming')
      .mockResolvedValueOnce(true)
      .mockResolvedValue(false);

    await expect(
      service.stopUserAgentStreamAndWait('u', 'n', 'c', 500),
    ).resolves.toBe('closed');
    // No stopped_runs stamp and no abort: the completed answer is delivered,
    // and none of the stop's side effects run.
    expect(stopRunning).not.toHaveBeenCalled();
    expect(onCancellationRequested).not.toHaveBeenCalled();
    expect(mark).not.toHaveBeenCalled();
    expect(finalize).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(session.controller.signal.aborted).toBe(false);
    expect((session.handlerContext as any).stopped).toBeUndefined();
  });

  it('still stops when a queued steer can open another turn', async () => {
    const service = createService({});
    const answer = {
      id: 'answer-row',
      status: MessageStatus.SUCCESS,
      message: { role: 'assistant', content: 'final answer' },
    };
    const session = {
      ...sessionFor(key),
      handlerContext: {
        queryId: 'query-1',
        runId: 'run-1',
        parentId: 'query-1',
        lastEos: { message: answer, endedAt: new Date(), monotonic: 1 },
        steeredQueue: [{}],
      },
    };
    (service as any).streamSessions.set(key, session);
    jest
      .spyOn(service, 'isConversationStreaming')
      .mockResolvedValueOnce(true)
      .mockResolvedValue(false);
    const stop = jest
      .spyOn(service as any, 'stopSession')
      .mockResolvedValue({ id: 'stopped-row' });

    await expect(
      service.stopUserAgentStreamAndWait('u', 'n', 'c', 500),
    ).resolves.toBe('stopped');
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('waits for a just-registered run to persist its query before stopping', async () => {
    const service = createService({});
    const session = {
      ...sessionFor(key),
      handlerContext: {},
    };
    (service as any).streamSessions.set(key, session);
    const stopRunning = jest
      .fn()
      .mockResolvedValue({ id: 'stopped-row', attrs: {} });
    (service as any).messagesService = { stopRunning };
    jest
      .spyOn(service as any, 'markSessionCanceled')
      .mockResolvedValue(undefined);
    jest.spyOn(service as any, 'getRedisClient').mockResolvedValue(null);
    jest.spyOn(service as any, 'sendSessionData').mockResolvedValue(undefined);
    jest
      .spyOn(service as any, 'completeSession')
      .mockImplementation(() => undefined);
    (service as any).agentStreamHooks.onCancellationRequested = jest.fn();
    jest
      .spyOn(service, 'isConversationStreaming')
      .mockResolvedValueOnce(true)
      .mockResolvedValue(false);
    setTimeout(() => {
      session.handlerContext = {
        queryId: 'query-1',
        runId: 'run-1',
        parentId: 'query-1',
      };
    }, 10);

    await expect(
      service.stopUserAgentStreamAndWait('u', 'n', 'c', 500),
    ).resolves.toBe('stopped');
    // The stop ran only after the query row existed and passed its identity,
    // so it stamps stopped_runs instead of leaving the bot a failed receipt.
    expect(stopRunning).toHaveBeenCalledWith('n', 'c', 'u', 'query-1', {
      id: 'run-1',
      queryId: 'query-1',
    });
  });

  it('re-checks pausing after the deployment hook before a remote stop', async () => {
    const order: string[] = [];
    const findLatest = jest
      .fn()
      .mockImplementationOnce(() => {
        order.push('latest');
        return Promise.resolve({ id: 'answer', attrs: {} });
      })
      .mockImplementationOnce(() => {
        order.push('latest-after-hook');
        return Promise.resolve({
          id: 'interrupt',
          attrs: { tool_call: { interrupts: [{}] } },
        });
      });
    const onCancellationRequested = jest.fn(() => {
      order.push('hook');
      return Promise.resolve();
    });
    const stopRunning = jest.fn();
    const service = createService({
      agentStreamHooks: {
        onCallCompleted: jest.fn(),
        onStreamClosed: jest.fn(),
        onCancellationRequested,
      },
      messagesService: { findLatest, stopRunning },
    });
    const mark = jest
      .spyOn(service as any, 'markSessionCanceled')
      .mockResolvedValue(undefined);
    jest.spyOn(service, 'isConversationStreaming').mockResolvedValue(true);

    await expect(
      service.stopUserAgentStreamAndWait('u', 'n', 'c', 100),
    ).resolves.toBe('pausing');
    expect(order).toEqual(['latest', 'hook', 'latest-after-hook']);
    expect(stopRunning).not.toHaveBeenCalled();
    expect(mark).not.toHaveBeenCalled();
  });

  it('skips a locally pausing run', async () => {
    const service = createService({});
    (service as any).streamSessions.set(key, sessionFor(key, true));
    jest.spyOn(service, 'isConversationStreaming').mockResolvedValue(true);
    const stop = jest.spyOn(service as any, 'stopSession');
    await expect(
      service.stopUserAgentStreamAndWait('u', 'n', 'c', 100),
    ).resolves.toBe('pausing');
    expect(stop).not.toHaveBeenCalled();
  });

  it('applies the essential remote steps when the deployment hook rejects', async () => {
    const onCancellationRequested = jest
      .fn()
      .mockRejectedValue(new Error('local runtime down'));
    const stopRunning = jest.fn().mockResolvedValue({ id: 'stopped-row' });
    const service = createService({
      agentStreamHooks: {
        onCallCompleted: jest.fn(),
        onStreamClosed: jest.fn(),
        onCancellationRequested,
      },
      messagesService: {
        findLatest: jest.fn().mockResolvedValue(null),
        stopRunning,
      },
    });
    const client = {
      set: jest.fn(),
      publish: jest.fn().mockResolvedValue(1),
    };
    jest.spyOn(service as any, 'getRedisClient').mockResolvedValue(client);
    jest
      .spyOn(service, 'isConversationStreaming')
      .mockResolvedValueOnce(true)
      .mockResolvedValue(false);
    await expect(
      service.stopUserAgentStreamAndWait('u', 'n', 'c', 500),
    ).resolves.toBe('stopped');
    expect(onCancellationRequested).toHaveBeenCalledTimes(1);
    expect(stopRunning).toHaveBeenCalledWith('n', 'c', 'u');
    expect(client.publish).toHaveBeenCalledWith(
      `wizard:stream:${key}:control`,
      'cancel',
    );
  });

  it('does not stop a remotely pausing run', async () => {
    const service = createService({
      messagesService: {
        findLatest: jest.fn().mockResolvedValue({
          id: 'interrupt',
          attrs: { tool_call: { interrupts: [{}] } },
        }),
        stopRunning: jest.fn(),
      },
    });
    jest.spyOn(service, 'isConversationStreaming').mockResolvedValue(true);
    await expect(
      service.stopUserAgentStreamAndWait('u', 'n', 'c', 100),
    ).resolves.toBe('pausing');
  });

  const completedRemoteAnswer = (overrides: Record<string, unknown> = {}) => ({
    id: 'answer',
    status: MessageStatus.SUCCESS,
    message: { role: 'assistant', content: 'final answer' },
    attrs: { turn_run_id: 'run-1', answer_timing: { status: 'running' } },
    ...overrides,
  });

  const remoteClient = (overrides: Record<string, jest.Mock> = {}) => ({
    get: jest.fn((redisKey: string) => {
      if (redisKey === `wizard:steer-active:${key}`)
        return Promise.resolve('run-1');
      if (redisKey === `wizard:steer-route:${key}:run-1`)
        return Promise.resolve('token-1');
      return Promise.resolve(null);
    }),
    lRange: jest.fn().mockResolvedValue([]),
    hGet: jest.fn().mockResolvedValue(null),
    set: jest.fn(),
    publish: jest.fn(),
    ...overrides,
  });

  it('does not stop a completed remote run whose done is still pending', async () => {
    const onCancellationRequested = jest.fn();
    const findLatest = jest.fn().mockResolvedValue(completedRemoteAnswer());
    const stopRunning = jest.fn();
    const service = createService({
      agentStreamHooks: {
        onCallCompleted: jest.fn(),
        onStreamClosed: jest.fn(),
        onCancellationRequested,
      },
      messagesService: { findLatest, stopRunning },
    });
    const client = remoteClient();
    jest.spyOn(service as any, 'getRedisClient').mockResolvedValue(client);
    const mark = jest
      .spyOn(service as any, 'markSessionCanceled')
      .mockResolvedValue(undefined);
    jest
      .spyOn(service, 'isConversationStreaming')
      .mockResolvedValueOnce(true)
      .mockResolvedValue(false);

    await expect(
      service.stopUserAgentStreamAndWait('u', 'n', 'c', 500),
    ).resolves.toBe('closed');
    // The latest row is the active run's closed answer; the owning replica
    // finishes it, so nothing is marked, stamped or published.
    expect(onCancellationRequested).toHaveBeenCalledTimes(1);
    expect(stopRunning).not.toHaveBeenCalled();
    expect(mark).not.toHaveBeenCalled();
    expect(client.set).not.toHaveBeenCalled();
    expect(client.publish).not.toHaveBeenCalled();
  });

  it('does not stop when every visible steer item is already persisted', async () => {
    const findLatest = jest.fn().mockResolvedValue(completedRemoteAnswer());
    const stopRunning = jest.fn();
    const service = createService({
      messagesService: { findLatest, stopRunning },
    });
    const client = remoteClient({
      lRange: jest
        .fn()
        .mockResolvedValue([JSON.stringify({ client_request_id: 'steer-1' })]),
      hGet: jest.fn().mockResolvedValue('user-row-1'),
    });
    jest.spyOn(service as any, 'getRedisClient').mockResolvedValue(client);
    jest
      .spyOn(service, 'isConversationStreaming')
      .mockResolvedValueOnce(true)
      .mockResolvedValue(false);

    await expect(
      service.stopUserAgentStreamAndWait('u', 'n', 'c', 500),
    ).resolves.toBe('closed');
    expect(stopRunning).not.toHaveBeenCalled();
    expect(client.publish).not.toHaveBeenCalled();
  });

  it.each([
    [
      'a tool-call answer',
      { message: { role: 'assistant', content: 'x', tool_calls: [{}] } },
    ],
    ['a streaming row', { status: MessageStatus.STREAMING }],
    [
      'an answer whose done already ran',
      {
        attrs: {
          turn_run_id: 'run-1',
          answer_timing: { status: 'complete' },
        },
      },
    ],
  ])('stops a remote run whose latest row is %s', async (_label, overrides) => {
    const findLatest = jest
      .fn()
      .mockResolvedValue(completedRemoteAnswer(overrides));
    const stopRunning = jest.fn().mockResolvedValue(null);
    const service = createService({
      messagesService: { findLatest, stopRunning },
    });
    const client = remoteClient();
    jest.spyOn(service as any, 'getRedisClient').mockResolvedValue(client);
    jest
      .spyOn(service as any, 'markSessionCanceled')
      .mockResolvedValue(undefined);
    jest
      .spyOn(service, 'isConversationStreaming')
      .mockResolvedValueOnce(true)
      .mockResolvedValue(false);

    await expect(
      service.stopUserAgentStreamAndWait('u', 'n', 'c', 500),
    ).resolves.toBe('closed');
    expect(stopRunning).toHaveBeenCalledWith('n', 'c', 'u');
    expect(client.publish).toHaveBeenCalledWith(
      `wizard:stream:${key}:control`,
      'cancel',
    );
  });

  it('stops a completed remote run while a steer item is not yet persisted', async () => {
    const findLatest = jest.fn().mockResolvedValue(completedRemoteAnswer());
    const stopRunning = jest.fn().mockResolvedValue(null);
    const service = createService({
      messagesService: { findLatest, stopRunning },
    });
    const client = remoteClient({
      lRange: jest
        .fn()
        .mockResolvedValue([JSON.stringify({ client_request_id: 'steer-1' })]),
      hGet: jest.fn().mockResolvedValue(null),
    });
    jest.spyOn(service as any, 'getRedisClient').mockResolvedValue(client);
    jest
      .spyOn(service as any, 'markSessionCanceled')
      .mockResolvedValue(undefined);
    jest
      .spyOn(service, 'isConversationStreaming')
      .mockResolvedValueOnce(true)
      .mockResolvedValue(false);

    await expect(
      service.stopUserAgentStreamAndWait('u', 'n', 'c', 500),
    ).resolves.toBe('closed');
    expect(stopRunning).toHaveBeenCalledWith('n', 'c', 'u');
    expect(client.publish).toHaveBeenCalledWith(
      `wizard:stream:${key}:control`,
      'cancel',
    );
  });

  it('joins duplicate stops until the original write completes', async () => {
    const service = createService({});
    const session = sessionFor(key);
    const persist = jest
      .spyOn(service as any, 'persistSessionStop')
      .mockResolvedValue({ id: 'anchor' });
    const first = (service as any).stopSession(session);
    const second = (service as any).stopSession(session);
    expect(second).toBe(first);
    await expect(second).resolves.toEqual({ id: 'anchor' });
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it('does not acknowledge an unconfirmed stop or abort a pending query insert', async () => {
    const service = createService({});
    const session = { ...sessionFor(key), handlerContext: {} };
    jest.spyOn(service as any, 'waitForAdmission').mockResolvedValue(undefined);
    const stop = jest.spyOn(service as any, 'stopSession');
    await expect(
      (service as any).stopSessionAfterAdmission(session),
    ).rejects.toThrow('Stop pending query admission');
    expect(session).toMatchObject({ stopRequested: true });
    expect(stop).not.toHaveBeenCalled();
  });

  it('waits for admission on a control-channel stop', async () => {
    const service = createService({});
    const session = {
      ...sessionFor(key),
      handlerContext: {},
    };
    (service as any).streamSessions.set(key, session);
    let callback!: () => void;
    const subscriber = {
      subscribe: jest.fn((_channel: string, cb: () => void) => {
        callback = cb;
        return Promise.resolve(1);
      }),
    };
    jest.spyOn(service as any, 'getRedisClient').mockResolvedValue({
      set: jest.fn().mockResolvedValue('OK'),
      del: jest.fn(),
    });
    jest
      .spyOn(service as any, 'getRedisSubscriber')
      .mockResolvedValue(subscriber);
    const wait = jest
      .spyOn(service as any, 'waitForAdmission')
      .mockImplementation((target: any) => {
        target.handlerContext.queryId = 'query-1';
        return Promise.resolve();
      });
    const stop = jest
      .spyOn(service as any, 'stopSession')
      .mockResolvedValue({ id: 'stopped-row' });

    await (service as any).startRedisSession(session);
    callback();
    await new Promise((resolve) => setImmediate(resolve));

    expect(wait).toHaveBeenCalledWith(session, 5_000);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('leaves the scope unconfirmed when it stays open past the sub-bound', async () => {
    const service = createService({});
    (service as any).streamSessions.set(key, sessionFor(key));
    jest.spyOn(service, 'isConversationStreaming').mockResolvedValue(true);
    jest
      .spyOn(service as any, 'stopSession')
      .mockResolvedValue({ id: 'stopped-row' });
    jest.spyOn(service as any, 'sleep').mockResolvedValue(undefined);
    await expect(
      service.stopUserAgentStreamAndWait('u', 'n', 'c', 0),
    ).resolves.toBe('unconfirmed');
  });

  it('treats an unreadable stream state as no attempt', async () => {
    const service = createService({});
    jest
      .spyOn(service, 'isConversationStreaming')
      .mockRejectedValue(new Error('redis down'));
    await expect(
      service.stopUserAgentStreamAndWait('u', 'n', 'c', 100),
    ).resolves.toBe('unknown');
  });

  it.each([
    ['idle', 'idle'],
    ['unknown', 'unknown'],
    ['pausing', 'pausing'],
    ['stopped', 'stopped'],
    ['closed', 'closed'],
    ['unconfirmed', 'unconfirmed'],
  ] as const)('maps the %s state to its outcome', async (state, outcome) => {
    const service = createService({});
    if (state !== 'idle' && state !== 'unknown')
      (service as any).streamSessions.set(key, sessionFor(key));
    const streaming = jest.spyOn(service, 'isConversationStreaming');
    if (state === 'unknown')
      streaming.mockRejectedValue(new Error('redis down'));
    else if (state === 'idle') streaming.mockResolvedValue(false);
    else {
      streaming.mockResolvedValueOnce(true);
      streaming.mockResolvedValue(state === 'unconfirmed');
    }
    const stop = jest.spyOn(service as any, 'stopSession');
    if (state === 'pausing')
      (service as any).streamSessions.get(key).handlerContext.interrupted =
        true;
    else if (state === 'stopped' || state === 'unconfirmed')
      stop.mockResolvedValue({ id: 'stopped-row' });
    else if (state === 'closed') stop.mockResolvedValue(null);
    if (state === 'unconfirmed')
      jest.spyOn(service as any, 'sleep').mockResolvedValue(undefined);

    await expect(
      service.stopUserAgentStreamAndWait('u', 'n', 'c', 0),
    ).resolves.toBe(outcome);
  });
});

describe('conversation lock active-stream bypass', () => {
  function clientWith(activeKeyExists: boolean, gatePending = false) {
    return {
      exists: jest.fn().mockResolvedValue(activeKeyExists ? 1 : 0),
      set: jest.fn().mockResolvedValue('OK'),
      eval: jest.fn((_script: string, options: { keys: string[] }) => {
        if (options.keys[0].startsWith('wizard:save-gate:'))
          return Promise.resolve(gatePending ? 1 : 0);
        return Promise.resolve(0);
      }),
      del: jest.fn(),
    };
  }

  it('takes the lock while an active stream exists when asked to ignore it', async () => {
    const service = createService({});
    const client = clientWith(true);
    jest.spyOn(service as any, 'getRedisClient').mockResolvedValue(client);
    const release = await service.acquireConversationLock('n', 'c', 'u', '', {
      ignoreSaveGate: true,
      ignoreActiveStream: true,
    });
    expect(release).not.toBeNull();
    expect(client.set).toHaveBeenCalled();
    await release?.();
  });

  it('still waits on the save gate when only the active stream is ignored', async () => {
    const service = createService({});
    const client = clientWith(false, true);
    jest.spyOn(service as any, 'getRedisClient').mockResolvedValue(client);
    jest.spyOn(service as any, 'sleep').mockResolvedValue(undefined);
    await expect(
      service.acquireConversationLock(
        'n',
        'c',
        'u',
        '',
        {
          ignoreActiveStream: true,
        },
        Date.now() - 1,
      ),
    ).rejects.toMatchObject({ code: 'CONVERSATION_BUSY' });
  });
});

describe('StreamService approval state', () => {
  function createApprovalStateService() {
    const findOne = jest.fn();
    const hasChildren = jest.fn();
    const service = createService({
      messagesService: { findOneInConversation: findOne, hasChildren },
    });
    return { service, findOne, hasChildren };
  }

  const approval = {
    id: 'approval-1',
    message: { role: OpenAIMessageRole.ASSISTANT },
    attrs: { tool_call: { interrupts: [{ name: 'edit_resource' }] } },
  };

  for (const [state, decided] of [
    ['open', false],
    ['closed', true],
  ] as const) {
    it(`reports an interrupted approval with children=${decided} as ${state}`, async () => {
      const { service, findOne, hasChildren } = createApprovalStateService();
      findOne.mockResolvedValue(approval);
      hasChildren.mockResolvedValue(decided);

      await expect(service.approvalState('u', 'c', 'approval-1')).resolves.toBe(
        state,
      );
      expect(findOne).toHaveBeenCalledWith('approval-1', 'c', 'u');
      expect(hasChildren).toHaveBeenCalledWith('approval-1', 'c');
    });
  }

  it.each([
    ['a missing message', null],
    [
      'a user message',
      {
        id: 'message-1',
        message: { role: OpenAIMessageRole.USER },
        attrs: { tool_call: { interrupts: [{ name: 'edit_resource' }] } },
      },
    ],
    [
      'an assistant message without interrupts',
      {
        id: 'message-1',
        message: { role: OpenAIMessageRole.ASSISTANT },
        attrs: {},
      },
    ],
  ])('reports %s as unknown', async (_name, message) => {
    const { service, findOne, hasChildren } = createApprovalStateService();
    findOne.mockResolvedValue(message);

    await expect(service.approvalState('u', 'c', 'message-1')).resolves.toBe(
      'unknown',
    );
    expect(hasChildren).not.toHaveBeenCalled();
  });
});

describe('stopped turn history', () => {
  it('retains the first question without sending a fake answer or mutating the branch', () => {
    const rows = [
      {
        id: 'u1',
        message: { role: 'user', content: '1+1?' },
        attrs: { user_context: { lang: 'en' } },
      },
      {
        id: 'a1',
        parentId: 'u1',
        message: { role: 'assistant', content: '' },
        status: 'stopped',
        attrs: { stopped_before_output: true },
      },
      { id: 'u2', parentId: 'a1', message: { role: 'user', content: '2+2?' } },
      {
        id: 'a2',
        parentId: 'u2',
        message: { role: 'assistant', content: '4' },
      },
      {
        id: 'u3',
        parentId: 'a2',
        message: { role: 'user', content: 'What about the first question?' },
      },
    ];
    const history = wizardHistory(rows as never);
    expect(history.map((m) => m.message.content)).toEqual([
      '1+1?',
      '2+2?',
      '4',
      'What about the first question?',
    ]);
    expect(history[0].attrs?.user_context).toEqual({
      lang: 'en',
      history_only: true,
      turn_status: 'cancelled_before_output',
    });
    expect(rows[0].attrs?.user_context).toEqual({ lang: 'en' });
    rows[1].message.content = 'partial';
    expect(wizardHistory(rows as never)).toHaveLength(5);
  });
});
