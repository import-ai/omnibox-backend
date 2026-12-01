import {
  APIKeyPermissionTarget,
  APIKeyPermissionType,
} from 'omniboxd/api-key/api-key.entity';
import { Applications } from 'omniboxd/applications/applications.entity';
import { ResourceDto } from 'omniboxd/namespace-resources/dto/resource.dto';
import { uploadLanguageDatasets } from 'omniboxd/namespace-resources/file-resources.e2e-spec';
import {
  Resource,
  ResourceType,
} from 'omniboxd/resources/entities/resource.entity';
import { TestClient } from 'test/test-client';
import { DataSource } from 'typeorm';

describe('OpenResourcesController (e2e)', () => {
  let client: TestClient;
  let apiKeyValue: string;
  let readOnlyApiKeyValue: string;
  let lifecycleApiKeyValue: string;

  beforeAll(async () => {
    client = await TestClient.create();

    // Create an API key with CREATE permissions for testing
    const apiKeyData = {
      user_id: client.user.id,
      namespace_id: client.namespace.id,
      attrs: {
        root_resource_id: client.namespace.root_resource_id,
        permissions: [
          {
            target: APIKeyPermissionTarget.RESOURCES,
            permissions: [
              APIKeyPermissionType.READ,
              APIKeyPermissionType.CREATE,
            ],
          },
        ],
      },
    };

    const response = await client
      .post('/api/v1/api-keys')
      .send(apiKeyData)
      .expect(201);

    apiKeyValue = response.body.value;

    // Create a read-only API key for permission testing
    const readOnlyApiKeyData = {
      user_id: client.user.id,
      namespace_id: client.namespace.id,
      attrs: {
        root_resource_id: client.namespace.root_resource_id,
        permissions: [
          {
            target: APIKeyPermissionTarget.RESOURCES,
            permissions: [APIKeyPermissionType.READ],
          },
        ],
      },
    };

    const readOnlyResponse = await client
      .post('/api/v1/api-keys')
      .send(readOnlyApiKeyData)
      .expect(201);

    readOnlyApiKeyValue = readOnlyResponse.body.value;

    const lifecycleApiKeyData = {
      user_id: client.user.id,
      namespace_id: client.namespace.id,
      attrs: {
        root_resource_id: client.namespace.root_resource_id,
        permissions: [
          {
            target: APIKeyPermissionTarget.RESOURCES,
            permissions: [
              APIKeyPermissionType.CREATE,
              APIKeyPermissionType.READ,
              APIKeyPermissionType.UPDATE,
              APIKeyPermissionType.DELETE,
            ],
          },
        ],
      },
    };

    const lifecycleResponse = await client
      .post('/api/v1/api-keys')
      .send(lifecycleApiKeyData)
      .expect(201);

    lifecycleApiKeyValue = lifecycleResponse.body.value;
  });

  afterAll(async () => {
    await client.close();
  });

  describe('POST /open/api/v1/resources', () => {
    it('should create a new resource with valid data', async () => {
      const resourceData = {
        name: 'Test Document',
        content: 'This is a test document content',
        tags: ['test', 'document'],
        attrs: { custom: 'attribute' },
      };

      const response = await client
        .request()
        .post('/open/api/v1/resources')
        .set('Authorization', `Bearer ${apiKeyValue}`)
        .send(resourceData)
        .expect(201);

      expect(response.body).toHaveProperty('id');
      expect(typeof response.body.id).toBe('string');
      expect(response.body.name).toBe(resourceData.name);
    });

    it('should create a resource with minimal required data', async () => {
      const resourceData = {
        content: 'Minimal content for the resource',
      };

      const response = await client
        .request()
        .post('/open/api/v1/resources')
        .set('Authorization', `Bearer ${apiKeyValue}`)
        .send(resourceData)
        .expect(201);

      expect(response.body).toHaveProperty('id');
      expect(typeof response.body.id).toBe('string');
      expect(response.body).toHaveProperty('name');
    });

    it('should create a folder without content when name is provided', async () => {
      const resourceData = {
        name: 'Open API Folder',
        resource_type: ResourceType.FOLDER,
      };

      const response = await client
        .request()
        .post('/open/api/v1/resources')
        .set('Authorization', `Bearer ${apiKeyValue}`)
        .send(resourceData)
        .expect(201);

      expect(response.body).toHaveProperty('id');
      expect(response.body.name).toBe(resourceData.name);

      const resourceResponse = await client
        .request()
        .get(`/open/api/v1/resources/${response.body.id}`)
        .set('Authorization', `Bearer ${readOnlyApiKeyValue}`)
        .expect(200);

      expect(resourceResponse.body).toMatchObject({
        id: response.body.id,
        name: resourceData.name,
        resource_type: ResourceType.FOLDER,
      });
    });

    it('should reject folder creation without name', async () => {
      await client
        .request()
        .post('/open/api/v1/resources')
        .set('Authorization', `Bearer ${apiKeyValue}`)
        .send({ resource_type: ResourceType.FOLDER })
        .expect(400);
    });

    it('should reject folder creation with content', async () => {
      await client
        .request()
        .post('/open/api/v1/resources')
        .set('Authorization', `Bearer ${apiKeyValue}`)
        .send({
          name: 'Open API Folder With Content',
          resource_type: ResourceType.FOLDER,
          content: 'Folder content should not be accepted',
        })
        .expect(400);
    });

    it('only tags document content for bound chatbots', async () => {
      const application = await client
        .post(
          `/api/v1/namespaces/${client.namespace.id}/applications/wechat_bot`,
        )
        .expect(201);
      const binding = await client
        .post('/internal/api/v1/applications/wechat_bot/callback')
        .send({ key: application.body.attrs.key })
        .expect(201);
      const botKey: string = binding.body.api_key.value;

      const content = 'Resource content #tag1 #tag2';
      const cases = [
        { name: 'Ordinary API key', key: apiKeyValue, skip: false, tags: [] },
        {
          name: 'Chatbot with automatic tags',
          key: botKey,
          skip: false,
          tags: ['tag1', 'tag2'],
        },
        {
          name: 'Chatbot with tagging disabled',
          key: botKey,
          skip: true,
          tags: [],
        },
        {
          name: 'Legacy chatbot binding',
          key: botKey,
          skip: false,
          tags: ['tag1', 'tag2'],
          legacy: true,
        },
      ];

      for (const { name, key, skip, tags, legacy } of cases) {
        if (legacy) {
          await client.app
            .get(DataSource)
            .getRepository(Applications)
            .update(application.body.id, { boundAt: null });
        }
        const response = await client
          .request()
          .post('/open/api/v1/resources')
          .set('Authorization', `Bearer ${key}`)
          .send({
            name,
            content,
            skip_parsing_tags_from_content: skip,
          })
          .expect(201);

        const resourceResponse = await client
          .get(
            `/api/v1/namespaces/${client.namespace.id}/resources/${response.body.id}`,
          )
          .expect(200);

        const resource: ResourceDto = resourceResponse.body;
        expect(resource.content).toBe(content);
        expect(resource.tags.map(({ name }) => name).sort()).toEqual(tags);
      }
    });

    it('should create a resource with tag names', async () => {
      const tagNames = ['open-create-tag-1', 'open-create-tag-2'];

      const response = await client
        .request()
        .post('/open/api/v1/resources')
        .set('Authorization', `Bearer ${apiKeyValue}`)
        .send({
          name: 'Open Create With Tag Names',
          content: 'Open create tag names content #ignored-inline-tag',
          tag_names: tagNames,
        })
        .expect(201);

      const resourceResponse = await client
        .request()
        .get(`/open/api/v1/resources/${response.body.id}`)
        .set('Authorization', `Bearer ${readOnlyApiKeyValue}`)
        .expect(200);

      expect(
        (resourceResponse.body as ResourceDto).tags
          .map(({ name }) => name)
          .sort(),
      ).toEqual(tagNames);
    });

    it('should reject empty tag names when creating a resource', async () => {
      await client
        .request()
        .post('/open/api/v1/resources')
        .set('Authorization', `Bearer ${apiKeyValue}`)
        .send({
          name: 'Open Create With Empty Tag Name',
          content: 'Open create empty tag name content',
          tag_names: [''],
        })
        .expect(400);
    });

    it('should reject too long tag names when creating a resource', async () => {
      await client
        .request()
        .post('/open/api/v1/resources')
        .set('Authorization', `Bearer ${apiKeyValue}`)
        .send({
          name: 'Open Create With Long Tag Name',
          content: 'Open create long tag name content',
          tag_names: ['x'.repeat(21)],
        })
        .expect(400);
    });

    it('should create resources with different content types', async () => {
      const testCases = [
        {
          name: 'Text Content',
          content: 'This is plain text content',
        },
        {
          name: 'JSON Content',
          content: JSON.stringify({ key: 'value', number: 42 }),
        },
        {
          name: 'Code Content',
          content: 'function hello() { return "world"; }',
        },
      ];

      for (const resourceData of testCases) {
        const response = await client
          .request()
          .post('/open/api/v1/resources')
          .set('Authorization', `Bearer ${apiKeyValue}`)
          .send(resourceData)
          .expect(201);

        expect(response.body).toHaveProperty('id');
        expect(typeof response.body.id).toBe('string');
        expect(response.body.name).toBe(resourceData.name);
      }
    });

    it('should reject resource creation without authorization header', async () => {
      const resourceData = {
        name: 'Test Document',
        content: 'This is a test document content',
      };

      await client
        .request()
        .post('/open/api/v1/resources')
        .send(resourceData)
        .expect(401);
    });

    it('should reject resource creation with invalid API key format', async () => {
      const resourceData = {
        name: 'Test Document',
        content: 'This is a test document content',
      };

      await client
        .request()
        .post('/open/api/v1/resources')
        .set('Authorization', 'Bearer invalid-key-format')
        .send(resourceData)
        .expect(401);
    });

    it('should reject resource creation with non-existent API key', async () => {
      const resourceData = {
        name: 'Test Document',
        content: 'This is a test document content',
      };

      await client
        .request()
        .post('/open/api/v1/resources')
        .set('Authorization', 'Bearer sk-nonexistentkey1234567890123456789012')
        .send(resourceData)
        .expect(401);
    });

    it('should reject resource creation without required content', async () => {
      const resourceData = {
        name: 'Test Document',
        tags: ['test'],
      };

      await client
        .request()
        .post('/open/api/v1/resources')
        .set('Authorization', `Bearer ${apiKeyValue}`)
        .send(resourceData)
        .expect(400);
    });

    it('should reject resource creation with API key lacking CREATE permission', async () => {
      const resourceData = {
        name: 'Test Document',
        content: 'This is a test document content',
      };

      await client
        .request()
        .post('/open/api/v1/resources')
        .set('Authorization', `Bearer ${readOnlyApiKeyValue}`)
        .send(resourceData)
        .expect(403);
    });

    it('should reject resource creation with empty content', async () => {
      const resourceData = {
        name: 'Test Document',
        content: '',
      };

      await client
        .request()
        .post('/open/api/v1/resources')
        .set('Authorization', `Bearer ${apiKeyValue}`)
        .send(resourceData)
        .expect(400);
    });

    it('should reject resource creation with null content', async () => {
      const resourceData = {
        name: 'Test Document',
        content: null,
      };

      await client
        .request()
        .post('/open/api/v1/resources')
        .set('Authorization', `Bearer ${apiKeyValue}`)
        .send(resourceData)
        .expect(400);
    });
  });

  describe('resource lifecycle open APIs', () => {
    it('should list and get resources with READ permission', async () => {
      const resourceResponse = await client
        .request()
        .post('/open/api/v1/resources')
        .set('Authorization', `Bearer ${apiKeyValue}`)
        .send({
          name: 'Open Lifecycle Read',
          content: 'Content for open lifecycle read',
        })
        .expect(201);

      const resourceId = resourceResponse.body.id;

      const listResponse = await client
        .request()
        .get('/open/api/v1/resources')
        .set('Authorization', `Bearer ${readOnlyApiKeyValue}`)
        .expect(200);

      expect(Array.isArray(listResponse.body.resources)).toBe(true);
      expect(listResponse.body.total).toBeGreaterThanOrEqual(1);
      expect(listResponse.body.resources.length).toBeLessThanOrEqual(
        listResponse.body.total,
      );
      const defaultSummaryItem = listResponse.body.resources.find(
        (item: any) => item.id === resourceId,
      );
      expect(defaultSummaryItem).toBeDefined();
      expect(defaultSummaryItem.content).toBe('');

      const falseSummaryResponse = await client
        .request()
        .get('/open/api/v1/resources?summary=false')
        .set('Authorization', `Bearer ${readOnlyApiKeyValue}`)
        .expect(200);
      expect(falseSummaryResponse.body.total).toBe(listResponse.body.total);
      const falseSummaryItem = falseSummaryResponse.body.resources.find(
        (item: any) => item.id === resourceId,
      );
      expect(falseSummaryItem).toBeDefined();
      expect(falseSummaryItem.content).toBe('');

      const trueSummaryResponse = await client
        .request()
        .get('/open/api/v1/resources?summary=true')
        .set('Authorization', `Bearer ${readOnlyApiKeyValue}`)
        .expect(200);
      expect(trueSummaryResponse.body.total).toBe(listResponse.body.total);
      const trueSummaryItem = trueSummaryResponse.body.resources.find(
        (item: any) => item.id === resourceId,
      );
      expect(trueSummaryItem).toBeDefined();
      expect(trueSummaryItem.content).toBe('Content for open lifecycle read');

      await client
        .request()
        .get('/open/api/v1/resources?summary=invalid')
        .set('Authorization', `Bearer ${readOnlyApiKeyValue}`)
        .expect(400);

      const getResponse = await client
        .request()
        .get(`/open/api/v1/resources/${resourceId}`)
        .set('Authorization', `Bearer ${readOnlyApiKeyValue}`)
        .expect(200);

      expect(getResponse.body).toMatchObject({
        id: resourceId,
        name: 'Open Lifecycle Read',
        content: 'Content for open lifecycle read',
        content_pagination: {
          offset: 0,
          limit: 100,
          total_lines: 1,
        },
      });
    });

    it('should paginate resource content by line', async () => {
      const resourceResponse = await client
        .request()
        .post('/open/api/v1/resources')
        .set('Authorization', `Bearer ${apiKeyValue}`)
        .send({
          name: 'Open Paginated Content',
          content: ['line 1', 'line 2', 'line 3', 'line 4'].join('\n'),
        })
        .expect(201);

      const response = await client
        .request()
        .get(
          `/open/api/v1/resources/${resourceResponse.body.id}?content_offset=1&content_limit=2`,
        )
        .set('Authorization', `Bearer ${readOnlyApiKeyValue}`)
        .expect(200);

      expect(response.body).toMatchObject({
        content: ['line 2', 'line 3'].join('\n'),
        content_pagination: {
          offset: 1,
          limit: 2,
          total_lines: 4,
        },
      });

      const outOfRangeResponse = await client
        .request()
        .get(
          `/open/api/v1/resources/${resourceResponse.body.id}?content_offset=10&content_limit=2`,
        )
        .set('Authorization', `Bearer ${readOnlyApiKeyValue}`)
        .expect(200);

      expect(outOfRangeResponse.body).toMatchObject({
        content: '',
        content_pagination: {
          offset: 10,
          limit: 2,
          total_lines: 4,
        },
      });
    });

    it('should reject invalid resource content pagination query', async () => {
      const resourceResponse = await client
        .request()
        .post('/open/api/v1/resources')
        .set('Authorization', `Bearer ${apiKeyValue}`)
        .send({
          name: 'Open Invalid Pagination Query',
          content: 'line 1',
        })
        .expect(201);

      await client
        .request()
        .get(
          `/open/api/v1/resources/${resourceResponse.body.id}?content_offset=-1`,
        )
        .set('Authorization', `Bearer ${readOnlyApiKeyValue}`)
        .expect(400);

      await client
        .request()
        .get(
          `/open/api/v1/resources/${resourceResponse.body.id}?content_limit=0`,
        )
        .set('Authorization', `Bearer ${readOnlyApiKeyValue}`)
        .expect(400);

      await client
        .request()
        .get(
          `/open/api/v1/resources/${resourceResponse.body.id}?content_limit=1001`,
        )
        .set('Authorization', `Bearer ${readOnlyApiKeyValue}`)
        .expect(400);
    });

    it('should return total before limit for visible child resources', async () => {
      const folderResponse = await client
        .request()
        .post('/open/api/v1/resources')
        .set('Authorization', `Bearer ${apiKeyValue}`)
        .send({
          name: 'Open List Total Folder',
          resource_type: ResourceType.FOLDER,
        })
        .expect(201);

      for (const index of [1, 2, 3]) {
        await client
          .request()
          .post('/open/api/v1/resources')
          .set('Authorization', `Bearer ${apiKeyValue}`)
          .send({
            name: `Open List Total Child ${index}`,
            content: `Open list total child content ${index}`,
            parent_id: folderResponse.body.id,
          })
          .expect(201);
      }

      const response = await client
        .request()
        .get(
          `/open/api/v1/resources?parent_id=${folderResponse.body.id}&limit=1&offset=0`,
        )
        .set('Authorization', `Bearer ${readOnlyApiKeyValue}`)
        .expect(200);

      expect(response.body.resources).toHaveLength(1);
      expect(response.body.total).toBe(3);
    });

    it('should update and delete resources with lifecycle permissions', async () => {
      const resourceResponse = await client
        .request()
        .post('/open/api/v1/resources')
        .set('Authorization', `Bearer ${lifecycleApiKeyValue}`)
        .send({
          name: 'Open Lifecycle Update',
          content: 'Initial open lifecycle content',
        })
        .expect(201);

      const resourceId = resourceResponse.body.id;

      const updateResponse = await client
        .request()
        .patch(`/open/api/v1/resources/${resourceId}`)
        .set('Authorization', `Bearer ${lifecycleApiKeyValue}`)
        .send({
          name: 'Open Lifecycle Updated',
          content: 'Updated open lifecycle content',
        })
        .expect(200);

      expect(updateResponse.body).toMatchObject({
        id: resourceId,
        name: 'Open Lifecycle Updated',
        content: 'Updated open lifecycle content',
      });

      await client
        .request()
        .delete(`/open/api/v1/resources/${resourceId}`)
        .set('Authorization', `Bearer ${lifecycleApiKeyValue}`)
        .expect(200);

      await client
        .request()
        .get(`/open/api/v1/resources/${resourceId}`)
        .set('Authorization', `Bearer ${readOnlyApiKeyValue}`)
        .expect(404);
    });

    it('ignores client attrs.origin on open create and update', async () => {
      const created = await client
        .request()
        .post('/open/api/v1/resources')
        .set('Authorization', `Bearer ${lifecycleApiKeyValue}`)
        .send({
          name: 'Open Origin Protected',
          content: 'Open origin content',
          attrs: { origin: 'agent', url: 'https://a.example' },
        })
        .expect(201);

      const afterCreate = await client
        .request()
        .get(`/open/api/v1/resources/${created.body.id}`)
        .set('Authorization', `Bearer ${readOnlyApiKeyValue}`)
        .expect(200);
      expect(afterCreate.body.attrs).toEqual({ url: 'https://a.example' });

      await client
        .patch(
          `/internal/api/v1/namespaces/${client.namespace.id}/resources/${created.body.id}`,
        )
        .send({ attrs: { origin: 'collect', url: 'https://a.example' } })
        .expect(200);

      const updated = await client
        .request()
        .patch(`/open/api/v1/resources/${created.body.id}`)
        .set('Authorization', `Bearer ${lifecycleApiKeyValue}`)
        .send({ attrs: { origin: 'agent', url: 'https://b.example' } })
        .expect(200);

      expect(updated.body.attrs).toEqual({
        origin: 'collect',
        url: 'https://b.example',
      });
    });

    it('should reject folder content updates', async () => {
      const resourceResponse = await client
        .request()
        .post('/open/api/v1/resources')
        .set('Authorization', `Bearer ${lifecycleApiKeyValue}`)
        .send({
          name: 'Open Folder Content Update',
          resource_type: ResourceType.FOLDER,
        })
        .expect(201);

      const rejected = await client
        .request()
        .patch(`/open/api/v1/resources/${resourceResponse.body.id}`)
        .set('Authorization', `Bearer ${lifecycleApiKeyValue}`)
        .send({ content: 'Folder content should not be accepted' })
        .expect(400);

      expect(rejected.body.code).toBe('content_not_allowed_for_folder');
      const resource = await client.app
        .get(DataSource)
        .getRepository(Resource)
        .findOneByOrFail({ id: resourceResponse.body.id });
      expect(resource.content).toBe('');
      expect(resource.contentSize).toBe('0');
    });

    it('should move and update resource tags with open api field names', async () => {
      const firstFolderResponse = await client
        .request()
        .post('/open/api/v1/resources')
        .set('Authorization', `Bearer ${lifecycleApiKeyValue}`)
        .send({
          name: 'Open Move Source Folder',
          resource_type: ResourceType.FOLDER,
        })
        .expect(201);
      const secondFolderResponse = await client
        .request()
        .post('/open/api/v1/resources')
        .set('Authorization', `Bearer ${lifecycleApiKeyValue}`)
        .send({
          name: 'Open Move Target Folder',
          resource_type: ResourceType.FOLDER,
        })
        .expect(201);
      const resourceResponse = await client
        .request()
        .post('/open/api/v1/resources')
        .set('Authorization', `Bearer ${lifecycleApiKeyValue}`)
        .send({
          name: 'Open Move Resource',
          content: 'Open move resource content',
          parent_id: firstFolderResponse.body.id,
          tag_names: ['open-move-old-tag'],
        })
        .expect(201);
      const nextTagNames = ['open-move-new-tag-1', 'open-move-new-tag-2'];

      const updateResponse = await client
        .request()
        .patch(`/open/api/v1/resources/${resourceResponse.body.id}`)
        .set('Authorization', `Bearer ${lifecycleApiKeyValue}`)
        .send({
          parent_id: secondFolderResponse.body.id,
          tag_names: nextTagNames,
        })
        .expect(200);

      expect(updateResponse.body.parent_id).toBe(secondFolderResponse.body.id);
      expect(updateResponse.body.tags.map((tag: any) => tag.name)).toEqual(
        expect.arrayContaining(nextTagNames),
      );
      expect(
        updateResponse.body.tags.map((tag: any) => tag.name),
      ).not.toContain('open-move-old-tag');

      const targetListResponse = await client
        .request()
        .get(`/open/api/v1/resources?parent_id=${secondFolderResponse.body.id}`)
        .set('Authorization', `Bearer ${readOnlyApiKeyValue}`)
        .expect(200);

      expect(
        targetListResponse.body.resources.some(
          (resource: any) => resource.id === resourceResponse.body.id,
        ),
      ).toBe(true);
    });

    it('should reject empty parent_id when updating a resource', async () => {
      const resourceResponse = await client
        .request()
        .post('/open/api/v1/resources')
        .set('Authorization', `Bearer ${lifecycleApiKeyValue}`)
        .send({
          name: 'Open Empty Parent Update',
          content: 'Open empty parent update content',
        })
        .expect(201);

      await client
        .request()
        .patch(`/open/api/v1/resources/${resourceResponse.body.id}`)
        .set('Authorization', `Bearer ${lifecycleApiKeyValue}`)
        .send({ parent_id: '' })
        .expect(400);
    });

    it('should reject invalid tag names when updating a resource', async () => {
      const resourceResponse = await client
        .request()
        .post('/open/api/v1/resources')
        .set('Authorization', `Bearer ${lifecycleApiKeyValue}`)
        .send({
          name: 'Open Invalid Tag Update',
          content: 'Open invalid tag update content',
        })
        .expect(201);

      await client
        .request()
        .patch(`/open/api/v1/resources/${resourceResponse.body.id}`)
        .set('Authorization', `Bearer ${lifecycleApiKeyValue}`)
        .send({ tag_names: [''] })
        .expect(400);

      await client
        .request()
        .patch(`/open/api/v1/resources/${resourceResponse.body.id}`)
        .set('Authorization', `Bearer ${lifecycleApiKeyValue}`)
        .send({ tag_names: ['x'.repeat(21)] })
        .expect(400);
    });

    it('should add and remove resource tags with UPDATE permission', async () => {
      const firstTagName = 'open-remove-tag';
      const secondTagName = 'open-add-tag';
      const [firstTagId] = await client.createTags([firstTagName]);
      const resourceResponse = await client
        .request()
        .post('/open/api/v1/resources')
        .set('Authorization', `Bearer ${lifecycleApiKeyValue}`)
        .send({
          name: 'Open Resource Tags',
          content: 'Open resource tag mutation content',
        })
        .expect(201);

      const resourceId = resourceResponse.body.id;

      await client
        .request()
        .post(`/open/api/v1/resources/${resourceId}/tags`)
        .set('Authorization', `Bearer ${lifecycleApiKeyValue}`)
        .send({ tag_name: firstTagName })
        .expect(200);

      const secondAddResponse = await client
        .request()
        .post(`/open/api/v1/resources/${resourceId}/tags`)
        .set('Authorization', `Bearer ${lifecycleApiKeyValue}`)
        .send({ tag_name: secondTagName })
        .expect(200);

      expect(secondAddResponse.body.tags.map((tag: any) => tag.name)).toEqual(
        expect.arrayContaining([firstTagName, secondTagName]),
      );

      const removeResponse = await client
        .request()
        .delete(`/open/api/v1/resources/${resourceId}/tags/${firstTagId}`)
        .set('Authorization', `Bearer ${lifecycleApiKeyValue}`)
        .expect(200);

      const remainingTags = removeResponse.body.tags;
      expect(remainingTags.map((tag: any) => tag.name)).toContain(
        secondTagName,
      );
      expect(remainingTags.map((tag: any) => tag.id)).not.toContain(firstTagId);
    });

    it('should reject resource tag mutations when API key lacks UPDATE permission', async () => {
      const [tagId] = await client.createTags(['open-tag-no-update']);
      const resourceResponse = await client
        .request()
        .post('/open/api/v1/resources')
        .set('Authorization', `Bearer ${apiKeyValue}`)
        .send({
          name: 'Open Resource Tag Permission',
          content: 'Permission test content',
        })
        .expect(201);

      await client
        .request()
        .post(`/open/api/v1/resources/${resourceResponse.body.id}/tags`)
        .set('Authorization', `Bearer ${readOnlyApiKeyValue}`)
        .send({ tag_name: 'open-tag-no-update' })
        .expect(403);

      await client
        .request()
        .delete(
          `/open/api/v1/resources/${resourceResponse.body.id}/tags/${tagId}`,
        )
        .set('Authorization', `Bearer ${readOnlyApiKeyValue}`)
        .expect(403);
    });

    it('should reject update when API key lacks UPDATE permission', async () => {
      const resourceResponse = await client
        .request()
        .post('/open/api/v1/resources')
        .set('Authorization', `Bearer ${apiKeyValue}`)
        .send({
          name: 'Open Lifecycle Permission',
          content: 'Permission test content',
        })
        .expect(201);

      await client
        .request()
        .patch(`/open/api/v1/resources/${resourceResponse.body.id}`)
        .set('Authorization', `Bearer ${readOnlyApiKeyValue}`)
        .send({ name: 'Should not update' })
        .expect(403);
    });
  });

  test.each(uploadLanguageDatasets)(
    'upload file via api: $filename',
    async ({ filename, content }) => {
      const response = await client
        .post('/open/api/v1/resources/upload')
        .set('Authorization', `Bearer ${apiKeyValue}`)
        .attach('file', Buffer.from(content), filename)
        .expect(201);

      expect(response.body).toHaveProperty('id');
      expect(typeof response.body.id).toBe('string');
      expect(response.body.name).toBe(filename);
    },
  );

  it('should reject file upload without authorization header', async () => {
    const testFile = Buffer.from('test file content');

    await client
      .post('/open/api/v1/resources/upload')
      .attach('file', testFile, 'test.txt')
      .expect(401);
  });

  it('should reject file upload with invalid API key format', async () => {
    const testFile = Buffer.from('test file content');

    await client
      .post('/open/api/v1/resources/upload')
      .set('Authorization', 'Bearer invalid-key-format')
      .attach('file', testFile, 'test.txt')
      .expect(401);
  });

  it('should reject file upload with non-existent API key', async () => {
    const testFile = Buffer.from('test file content');

    await client
      .post('/open/api/v1/resources/upload')
      .set('Authorization', 'Bearer sk-nonexistentkey1234567890123456789012')
      .attach('file', testFile, 'test.txt')
      .expect(401);
  });

  it('should reject file upload with API key lacking CREATE permission', async () => {
    const testFile = Buffer.from('test file content');

    await client
      .post('/open/api/v1/resources/upload')
      .set('Authorization', `Bearer ${readOnlyApiKeyValue}`)
      .attach('file', testFile, 'test.txt')
      .expect(403);
  });
});
