/* eslint-disable @typescript-eslint/unbound-method */
import { Test, TestingModule } from '@nestjs/testing';
import { I18nService } from 'nestjs-i18n';
import { AppException } from 'omniboxd/common/exceptions/app.exception';
import { NamespaceResourcesService } from 'omniboxd/namespace-resources/namespace-resources.service';
import { Resource } from 'omniboxd/resources/entities/resource.entity';
import { ResourcesService } from 'omniboxd/resources/resources.service';
import { TagService } from 'omniboxd/tag/tag.service';
import { Task, TaskStatus } from 'omniboxd/tasks/tasks.entity';

import { CollectProcessor } from './collect.processor';

describe('CollectProcessor', () => {
  let processor: CollectProcessor;
  let namespaceResourcesService: jest.Mocked<NamespaceResourcesService>;
  let resourcesService: jest.Mocked<ResourcesService>;
  let tagService: jest.Mocked<TagService>;
  let i18nService: jest.Mocked<I18nService>;

  const mockResource: Partial<Resource> = {
    id: 'test-resource-id',
    namespaceId: 'test-namespace',
    userId: 'test-user',
    name: 'Test Resource',
    attrs: { url: 'https://example.com' },
  };

  beforeEach(async () => {
    const mockNamespaceResourcesService = {
      update: jest.fn(),
    };

    const mockResourcesService = {
      getResourceOrFail: jest.fn(),
    };

    const mockTagService = {
      getOrCreateTagsByNames: jest.fn(),
    };

    const mockI18nService = {
      t: jest.fn((key: string) => {
        // Return mock translations for test purposes
        const translations: Record<string, string> = {
          'wizard.errors.invalidTaskPayload': 'Invalid task payload',
        };
        return translations[key] || key;
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        {
          provide: NamespaceResourcesService,
          useValue: mockNamespaceResourcesService,
        },
        {
          provide: ResourcesService,
          useValue: mockResourcesService,
        },
        {
          provide: TagService,
          useValue: mockTagService,
        },
        {
          provide: I18nService,
          useValue: mockI18nService,
        },
      ],
    }).compile();

    namespaceResourcesService = module.get(NamespaceResourcesService);
    resourcesService = module.get(ResourcesService);
    tagService = module.get(TagService);
    i18nService = module.get(I18nService);
    processor = new CollectProcessor(
      namespaceResourcesService,
      resourcesService,
      tagService,
      i18nService,
    );
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('persists delivered content and generated tags in the delivery transaction', async () => {
    const tx = { entityManager: {} as any, afterCommitHooks: [] };
    resourcesService.getResourceOrFail.mockResolvedValue(
      mockResource as Resource,
    );
    tagService.getOrCreateTagsByNames.mockResolvedValue(['tag']);
    await processor.process(
      Object.assign(new Task(), {
        namespaceId: 'test-namespace',
        userId: 'test-user',
        payload: { resource_id: 'test-resource-id' },
        output: { markdown: 'Delivered body', metadata: { tags: ['billing'] } },
      }),
      tx,
    );
    expect(namespaceResourcesService.update.mock.calls[0][4]?.tx).toBe(tx);
    expect(tagService.getOrCreateTagsByNames.mock.calls[0][2]).toBe(
      tx.entityManager,
    );
  });

  describe('process', () => {
    const createMockTask = (overrides: Partial<Task> = {}): Task => ({
      id: 'test-task-id',
      namespaceId: 'test-namespace',
      userId: 'test-user',
      function: 'collect',
      input: { html: '<html>test</html>', url: 'https://example.com' },
      payload: { resource_id: 'test-resource-id' },
      output: null,
      exception: null,
      priority: '5',
      startedAt: new Date(),
      endedAt: null,
      canceledAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
      lastHeartbeat: null,
      resourceId: 'test-resource-id',
      workerId: null,
      status: TaskStatus.PENDING,
      numSchedules: 0,
      retriedFromTaskId: null,
      ...overrides,
    });

    describe('payload validation', () => {
      it('should throw AppException when payload is null', async () => {
        const task = createMockTask({ payload: null });

        await expect(processor.process(task)).rejects.toThrow(AppException);
        await expect(processor.process(task)).rejects.toThrow(
          'Invalid task payload',
        );
      });

      it('should throw AppException when payload has no resource_id or resourceId', async () => {
        const task = createMockTask({ payload: {} });

        await expect(processor.process(task)).rejects.toThrow(AppException);
        await expect(processor.process(task)).rejects.toThrow(
          'Invalid task payload',
        );
      });

      it('should accept payload with resource_id', async () => {
        const task = createMockTask({
          payload: { resource_id: 'test-resource-id' },
          output: { markdown: 'test content' },
        });

        resourcesService.getResourceOrFail.mockResolvedValue(
          mockResource as Resource,
        );
        namespaceResourcesService.update.mockResolvedValue(undefined);

        const result = await processor.process(task);
        expect(result).toEqual({ resourceId: 'test-resource-id' });
      });

      it('should accept payload with resourceId (alternative format)', async () => {
        const task = createMockTask({
          payload: { resourceId: 'test-resource-id' },
          output: { markdown: 'test content' },
        });

        resourcesService.getResourceOrFail.mockResolvedValue(
          mockResource as Resource,
        );
        namespaceResourcesService.update.mockResolvedValue(undefined);

        const result = await processor.process(task);
        expect(result).toEqual({ resourceId: 'test-resource-id' });
      });
    });

    it.each([
      {
        retriedFromTaskId: 'prior',
        inherited: false,
        failed: true,
        preserve: true,
      },
      {
        retriedFromTaskId: 'prior',
        inherited: false,
        failed: false,
        preserve: true,
      },
      {
        retriedFromTaskId: null,
        inherited: true,
        failed: false,
        preserve: true,
      },
      {
        retriedFromTaskId: null,
        inherited: false,
        failed: false,
        preserve: false,
      },
    ])(
      'handles retry order on delivery: %j',
      async ({ retriedFromTaskId, inherited, failed, preserve }) => {
        resourcesService.getResourceOrFail.mockResolvedValue(
          mockResource as Resource,
        );
        const task = createMockTask({
          retriedFromTaskId,
          payload: {
            resource_id: 'test-resource-id',
            resource_retry: inherited,
          },
          exception: failed ? { error: 'Failed' } : null,
          output: failed ? null : { markdown: 'Parsed body' },
        });
        await processor.process(task);
        expect(namespaceResourcesService.update.mock.calls[0][4]).toMatchObject(
          {
            preserveUpdatedAt: preserve,
          },
        );
      },
    );

    describe('exception handling', () => {
      it('should update resource with error content when task has exception', async () => {
        const task = createMockTask({
          payload: { resource_id: 'test-resource-id' },
          exception: { error: 'Processing failed' },
        });

        resourcesService.getResourceOrFail.mockResolvedValue(
          mockResource as Resource,
        );
        namespaceResourcesService.update.mockResolvedValue(undefined);

        const result = await processor.process(task);

        expect(resourcesService.getResourceOrFail).not.toHaveBeenCalled();
        expect(namespaceResourcesService.update).toHaveBeenCalledWith(
          'test-namespace',
          'test-user',
          'test-resource-id',
          {
            namespaceId: 'test-namespace',
            content: 'task.errors.parseFailed',
            attrs: undefined,
            tag_ids: undefined,
            parentId: undefined,
            resourceType: undefined,
          },
          expect.objectContaining({
            skipAttribution: true,
          }),
        );
        expect(result).toEqual({});
      });

      it('should update resource with file content too long message when task has content limit exception', async () => {
        const message =
          '当前文件内容（32769 字符）超过系统可处理上限（32768 字符），请尝试拆分文档后重新上传。';
        const task = createMockTask({
          payload: { resource_id: 'test-resource-id' },
          exception: {
            code: 'FILE_CONTENT_TOO_LONG',
            error: message,
          },
          status: TaskStatus.ERROR,
        });

        resourcesService.getResourceOrFail.mockResolvedValue(
          mockResource as Resource,
        );
        namespaceResourcesService.update.mockResolvedValue(undefined);

        const result = await processor.process(task);

        expect(namespaceResourcesService.update).toHaveBeenCalledWith(
          'test-namespace',
          'test-user',
          'test-resource-id',
          expect.objectContaining({
            namespaceId: 'test-namespace',
            content: message,
          }),
          expect.objectContaining({
            skipAttribution: true,
          }),
        );
        expect(result).toEqual({});
        expect(resourcesService.getResourceOrFail).not.toHaveBeenCalled();
      });

      it('should update resource with ASR no valid fragment message when audio has no speech', async () => {
        const message =
          '未检测到有效语音内容，请上传更长、有人声、更清晰的音频。';
        const task = createMockTask({
          payload: { resource_id: 'test-resource-id' },
          exception: {
            code: 'SUCCESS_WITH_NO_VALID_FRAGMENT',
            error: message,
          },
          status: TaskStatus.ERROR,
        });

        resourcesService.getResourceOrFail.mockResolvedValue(
          mockResource as Resource,
        );
        namespaceResourcesService.update.mockResolvedValue(undefined);

        const result = await processor.process(task);

        expect(namespaceResourcesService.update).toHaveBeenCalledWith(
          'test-namespace',
          'test-user',
          'test-resource-id',
          expect.objectContaining({
            namespaceId: 'test-namespace',
            content: message,
          }),
          expect.objectContaining({
            skipAttribution: true,
          }),
        );
        expect(result).toEqual({});
        expect(resourcesService.getResourceOrFail).not.toHaveBeenCalled();
      });

      it('should not double-prefix resource name when it already has a failed prefix', async () => {
        const task = createMockTask({
          payload: { resource_id: 'test-resource-id' },
          exception: { error: 'Processing failed' },
        });

        resourcesService.getResourceOrFail.mockResolvedValue({
          ...mockResource,
          name: '❌ Test Resource',
        } as Resource);
        namespaceResourcesService.update.mockResolvedValue(undefined);

        await processor.process(task);

        expect(namespaceResourcesService.update).toHaveBeenCalledWith(
          'test-namespace',
          'test-user',
          'test-resource-id',
          expect.not.objectContaining({ name: expect.any(String) }),
          expect.objectContaining({
            skipAttribution: true,
          }),
        );
      });
    });

    describe('successful processing', () => {
      it('should update resource with output data when task is successful', async () => {
        const task = createMockTask({
          payload: { resource_id: 'test-resource-id' },
          output: {
            markdown: '# Test Content\n\nA delivered body',
            title: 'Updated Title',
            customAttr: 'custom value',
          },
        });

        resourcesService.getResourceOrFail.mockResolvedValue(
          mockResource as Resource,
        );
        namespaceResourcesService.update.mockResolvedValue(undefined);

        const result = await processor.process(task);

        expect(resourcesService.getResourceOrFail).toHaveBeenCalledWith(
          'test-namespace',
          'test-resource-id',
        );
        expect(namespaceResourcesService.update).toHaveBeenCalledWith(
          'test-namespace',
          'test-user',
          'test-resource-id',
          {
            namespaceId: 'test-namespace',
            name: 'Updated Title',
            content: '# Test Content\n\nA delivered body',
            attrs: {
              url: 'https://example.com',
              customAttr: 'custom value',
            },
          },
          expect.objectContaining({
            autoRenameOnConflict: true,
            skipAttribution: true,
          }),
        );
        expect(result).toEqual({ resourceId: 'test-resource-id' });
      });

      it('should merge attrs with existing resource attrs', async () => {
        const task = createMockTask({
          payload: { resource_id: 'test-resource-id' },
          output: {
            markdown: 'content',
            title: 'title',
            newAttr: 'new value',
            url: 'https://updated.com', // This should override existing url
          },
        });

        const resourceWithAttrs = {
          ...mockResource,
          attrs: { url: 'https://example.com', existingAttr: 'existing value' },
        };

        resourcesService.getResourceOrFail.mockResolvedValue(
          resourceWithAttrs as Resource,
        );
        namespaceResourcesService.update.mockResolvedValue(undefined);

        await processor.process(task);

        expect(namespaceResourcesService.update).toHaveBeenCalledWith(
          'test-namespace',
          'test-user',
          'test-resource-id',
          {
            namespaceId: 'test-namespace',
            name: 'title',
            content: 'content',
            attrs: {
              existingAttr: 'existing value',
              newAttr: 'new value',
              url: 'https://updated.com',
            },
          },
          expect.objectContaining({
            autoRenameOnConflict: true,
            skipAttribution: true,
          }),
        );
      });

      it('should handle resource with null attrs', async () => {
        const task = createMockTask({
          payload: { resource_id: 'test-resource-id' },
          output: {
            markdown: 'content',
            title: 'title',
            newAttr: 'new value',
          },
        });

        const resourceWithNullAttrs = {
          ...mockResource,
          attrs: null,
        };

        resourcesService.getResourceOrFail.mockResolvedValue(
          resourceWithNullAttrs as unknown as Resource,
        );
        namespaceResourcesService.update.mockResolvedValue(undefined);

        await processor.process(task);

        expect(namespaceResourcesService.update).toHaveBeenCalledWith(
          'test-namespace',
          'test-user',
          'test-resource-id',
          {
            namespaceId: 'test-namespace',
            name: 'title',
            content: 'content',
            attrs: {
              newAttr: 'new value',
            },
          },
          expect.objectContaining({
            autoRenameOnConflict: true,
            skipAttribution: true,
          }),
        );
      });

      it('should handle output without title', async () => {
        const task = createMockTask({
          payload: { resource_id: 'test-resource-id' },
          output: {
            markdown: 'content without title',
          },
        });

        resourcesService.getResourceOrFail.mockResolvedValue(
          mockResource as Resource,
        );
        namespaceResourcesService.update.mockResolvedValue(undefined);

        await processor.process(task);

        expect(namespaceResourcesService.update).toHaveBeenCalledWith(
          'test-namespace',
          'test-user',
          'test-resource-id',
          {
            namespaceId: 'test-namespace',
            name: undefined,
            content: 'content without title',
            attrs: {
              url: 'https://example.com',
            },
          },
          expect.objectContaining({
            autoRenameOnConflict: true,
            skipAttribution: true,
          }),
        );
      });

      it('should handle tags in metadata and return tagIds', async () => {
        const task = createMockTask({
          payload: { resource_id: 'test-resource-id' },
          output: {
            markdown: 'content',
            title: 'title',
            metadata: {
              tags: ['tag1', 'tag2', 'tag3'],
              otherMeta: 'value',
            },
          },
        });

        resourcesService.getResourceOrFail.mockResolvedValue(
          mockResource as Resource,
        );
        namespaceResourcesService.update.mockResolvedValue(undefined);
        tagService.getOrCreateTagsByNames.mockResolvedValue([
          'id1',
          'id2',
          'id3',
        ]);

        const result = await processor.process(task);

        expect(tagService.getOrCreateTagsByNames).toHaveBeenCalledWith(
          'test-namespace',
          ['tag1', 'tag2', 'tag3'],
          undefined,
        );
        expect(namespaceResourcesService.update).toHaveBeenCalledWith(
          'test-namespace',
          'test-user',
          'test-resource-id',
          {
            namespaceId: 'test-namespace',
            name: 'title',
            content: 'content',
            attrs: {
              url: 'https://example.com',
              metadata: {
                otherMeta: 'value',
              },
            },
            tag_ids: ['id1', 'id2', 'id3'],
          },
          expect.objectContaining({
            autoRenameOnConflict: true,
            skipAttribution: true,
          }),
        );
        expect(result).toEqual({
          resourceId: 'test-resource-id',
          tagIds: ['id1', 'id2', 'id3'],
        });
      });

      it('should handle images in output and replace links', async () => {
        const task = createMockTask({
          payload: { resource_id: 'test-resource-id' },
          output: {
            markdown: 'content with ![image](http://example.com/image.png)',
            title: 'title',
            images: [
              {
                originalLink: 'http://example.com/image.png',
                attachmentId: 'attachment-123',
              },
            ],
          },
        });

        resourcesService.getResourceOrFail.mockResolvedValue(
          mockResource as Resource,
        );
        namespaceResourcesService.update.mockResolvedValue(undefined);

        const result = await processor.process(task);

        expect(namespaceResourcesService.update).toHaveBeenCalledWith(
          'test-namespace',
          'test-user',
          'test-resource-id',
          {
            namespaceId: 'test-namespace',
            name: 'title',
            content: 'content with ![image](attachments/attachment-123)',
            attrs: {
              url: 'https://example.com',
            },
            tag_ids: undefined,
          },
          expect.objectContaining({
            autoRenameOnConflict: true,
            skipAttribution: true,
          }),
        );
        expect(result).toEqual({
          resourceId: 'test-resource-id',
          tagIds: undefined,
        });
      });
    });

    describe('edge cases', () => {
      it('should return empty object when task has no output and no exception', async () => {
        const task = createMockTask({
          payload: { resource_id: 'test-resource-id' },
          output: null,
          exception: null,
        });

        const result = await processor.process(task);

        expect(result).toEqual({});
        expect(resourcesService.getResourceOrFail).not.toHaveBeenCalled();
        expect(namespaceResourcesService.update).not.toHaveBeenCalled();
      });

      it('rejects output without a deliverable body', async () => {
        const task = createMockTask({ output: { title: 'No body' } });
        await expect(processor.process(task)).rejects.toThrow(
          'Task did not return deliverable content',
        );
        expect(namespaceResourcesService.update).not.toHaveBeenCalled();
      });
    });
  });
});
