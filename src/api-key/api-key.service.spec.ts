/* eslint-disable @typescript-eslint/unbound-method */
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { propagation } from '@opentelemetry/api';
import { instanceToPlain } from 'class-transformer';
import { I18nService } from 'nestjs-i18n';
import { WECHAT_OA_APP_ID } from 'omniboxd/applications/app.constants';
import { Applications } from 'omniboxd/applications/applications.entity';
import { AppException } from 'omniboxd/common/exceptions/app.exception';
import { CurrentInfoService } from 'omniboxd/namespaces/current-info.service';
import { NamespacesService } from 'omniboxd/namespaces/namespaces.service';
import { PermissionsService } from 'omniboxd/permissions/permissions.service';
import { ResourcePermission } from 'omniboxd/permissions/resource-permission.enum';
import { IsNull, Repository } from 'typeorm';

import { CreateAPIKeyDto } from './api-key.dto';
import {
  APIKey,
  APIKeyPermissionTarget,
  APIKeyPermissionType,
} from './api-key.entity';
import { APIKeyService } from './api-key.service';

describe('APIKeyService', () => {
  let service: APIKeyService;
  let apiKeyRepository: jest.Mocked<Repository<APIKey>>;
  let applicationsRepository: jest.Mocked<Repository<Applications>>;
  let permissionsService: jest.Mocked<PermissionsService>;
  let namespacesService: jest.Mocked<NamespacesService>;
  let currentInfoService: jest.Mocked<CurrentInfoService>;
  let configService: { get: jest.Mock };
  const fetchMock = jest.fn();
  const originalFetch = global.fetch;

  const mockApiKey = {
    id: 'test-api-key-id',
    value: 'sk-1234567890abcdef1234567890abcdef12345678',
    userId: 'test-user-id',
    namespaceId: 'test-namespace-id',
    attrs: {
      root_resource_id: 'test-resource-id',
      permissions: [
        {
          target: APIKeyPermissionTarget.RESOURCES,
          permissions: [APIKeyPermissionType.READ],
        },
      ],
    },
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  beforeEach(async () => {
    fetchMock.mockReset();
    global.fetch = fetchMock;

    const mockRepository = {
      create: jest.fn(),
      save: jest.fn(),
      findOne: jest.fn(),
      find: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      softDelete: jest.fn(),
    };

    const mockApplicationsRepository = {
      find: jest.fn(),
      softDelete: jest.fn(),
    };

    const mockPermissionsService = {
      userHasPermission: jest.fn(),
    };

    const mockNamespacesService = {
      getMemberByUserId: jest.fn(),
    };

    const mockI18nService = {
      t: jest.fn((key: string, options?: any) => {
        // Return mock translations for test purposes
        const translations: Record<string, string> = {
          'apikey.errors.noPermissionForNamespace':
            'User {{userId}} does not have permission to namespace {{namespaceId}}',
          'apikey.errors.noWritePermission':
            'User {{userId}} does not have write permission to resource {{resourceId}} in namespace {{namespaceId}}',
          'apikey.errors.invalidPermissionTarget':
            'Invalid API key permission target: {{target}}',
          'apikey.errors.invalidPermissionAction':
            'Invalid API key permission action: {{action}} for target: {{target}}',
          'apikey.errors.invalidPermissionCombination':
            'API key permission action {{action}} is not allowed for target: {{target}}',
          'apikey.errors.noteTooLong':
            'API key note cannot exceed {{max}} characters',
        };
        let translation = translations[key] || key;
        if (options?.args) {
          Object.entries(options.args).forEach(([param, value]) => {
            translation = translation.replace(`{{${param}}}`, String(value));
          });
        }
        return translation;
      }),
    };

    const mockCurrentInfoService = {
      getCurrentInfo: jest.fn(),
    };

    configService = { get: jest.fn(() => '') };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        APIKeyService,
        {
          provide: getRepositoryToken(APIKey),
          useValue: mockRepository,
        },
        {
          provide: getRepositoryToken(Applications),
          useValue: mockApplicationsRepository,
        },
        {
          provide: PermissionsService,
          useValue: mockPermissionsService,
        },
        {
          provide: NamespacesService,
          useValue: mockNamespacesService,
        },
        {
          provide: CurrentInfoService,
          useValue: mockCurrentInfoService,
        },
        {
          provide: I18nService,
          useValue: mockI18nService,
        },
        {
          provide: ConfigService,
          useValue: configService,
        },
      ],
    }).compile();

    service = module.get<APIKeyService>(APIKeyService);
    apiKeyRepository = module.get(getRepositoryToken(APIKey));
    applicationsRepository = module.get(getRepositoryToken(Applications));
    permissionsService = module.get(PermissionsService);
    namespacesService = module.get(NamespacesService);
    currentInfoService = module.get(CurrentInfoService);
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('info', () => {
    it('should combine API key details with current user and namespace info', async () => {
      const currentInfo = {
        user: { id: 'test-user-id' },
        namespace: { id: 'test-namespace-id', tier: 'basic' },
        namespaceUsage: { used: 0, limit: 1024 },
        openApiRequestsQuota: { used: 0, limit: 100, remaining: 100 },
      } as any;
      currentInfoService.getCurrentInfo.mockResolvedValue(currentInfo);

      const result = await service.info(mockApiKey as APIKey);

      expect(currentInfoService.getCurrentInfo).toHaveBeenCalledWith(
        'test-user-id',
        'test-namespace-id',
      );
      expect(result).toMatchObject({
        apiKey: { id: 'test-api-key-id' },
        ...currentInfo,
      });
      expect(instanceToPlain(result)).toMatchObject({
        api_key: { id: 'test-api-key-id' },
        namespace_usage: currentInfo.namespaceUsage,
        open_api_requests_quota: currentInfo.openApiRequestsQuota,
      });
    });
  });

  describe('create', () => {
    const createApiKeyDto: CreateAPIKeyDto = {
      user_id: 'test-user-id',
      namespace_id: 'test-namespace-id',
      attrs: {
        root_resource_id: 'test-resource-id',
        permissions: [
          {
            target: APIKeyPermissionTarget.RESOURCES,
            permissions: [APIKeyPermissionType.READ],
          },
        ],
      },
    };

    it('should create an API key when user has namespace permission', async () => {
      // Mock namespace membership check
      namespacesService.getMemberByUserId.mockResolvedValue({
        id: 1,
        namespaceId: 'test-namespace-id',
        userId: 'test-user-id',
        role: 'member',
        rootResourceId: 'test-root-resource-id',
      } as any);

      // Mock resource permission check
      permissionsService.userHasPermission.mockResolvedValue(true);

      // Mock repository methods
      apiKeyRepository.findOne.mockResolvedValue(null); // For uniqueness check
      apiKeyRepository.create.mockReturnValue(mockApiKey as any);
      apiKeyRepository.save.mockResolvedValue(mockApiKey as any);

      const result = await service.create(createApiKeyDto);

      expect(namespacesService.getMemberByUserId).toHaveBeenCalledWith(
        'test-namespace-id',
        'test-user-id',
      );
      expect(permissionsService.userHasPermission).toHaveBeenCalledWith(
        'test-namespace-id',
        'test-resource-id',
        'test-user-id',
        ResourcePermission.CAN_EDIT,
      );
      expect(apiKeyRepository.create).toHaveBeenCalled();
      expect(apiKeyRepository.save).toHaveBeenCalled();
      expect(result).toMatchObject({
        id: mockApiKey.id,
        value: mockApiKey.value,
        user_id: mockApiKey.userId,
        namespace_id: mockApiKey.namespaceId,
        attrs: mockApiKey.attrs,
      });
    });

    it('should throw AppException when user is not a namespace member', async () => {
      // Mock namespace membership check to return null (not a member)
      namespacesService.getMemberByUserId.mockResolvedValue(null);

      await expect(service.create(createApiKeyDto)).rejects.toThrow(
        AppException,
      );
      await expect(service.create(createApiKeyDto)).rejects.toThrow(
        'User test-user-id does not have permission to namespace test-namespace-id',
      );

      expect(namespacesService.getMemberByUserId).toHaveBeenCalledWith(
        'test-namespace-id',
        'test-user-id',
      );
      // Should not check resource permissions if namespace check fails
      expect(permissionsService.userHasPermission).not.toHaveBeenCalled();
      expect(apiKeyRepository.create).not.toHaveBeenCalled();
    });

    it('should throw AppException when user lacks write permission to resource', async () => {
      // Mock namespace membership check
      namespacesService.getMemberByUserId.mockResolvedValue({
        id: 1,
        namespaceId: 'test-namespace-id',
        userId: 'test-user-id',
        role: 'member',
        rootResourceId: 'test-root-resource-id',
      } as any);

      // Mock resource permission check to return false
      permissionsService.userHasPermission.mockResolvedValue(false);

      await expect(service.create(createApiKeyDto)).rejects.toThrow(
        AppException,
      );
      await expect(service.create(createApiKeyDto)).rejects.toThrow(
        'User test-user-id does not have write permission to resource test-resource-id in namespace test-namespace-id',
      );

      expect(namespacesService.getMemberByUserId).toHaveBeenCalledWith(
        'test-namespace-id',
        'test-user-id',
      );
      expect(permissionsService.userHasPermission).toHaveBeenCalledWith(
        'test-namespace-id',
        'test-resource-id',
        'test-user-id',
        ResourcePermission.CAN_EDIT,
      );
      expect(apiKeyRepository.create).not.toHaveBeenCalled();
    });

    it('should create API key without resource validation when attrs.root_resource_id is not provided', async () => {
      const createApiKeyDtoWithoutResource: CreateAPIKeyDto = {
        user_id: 'test-user-id',
        namespace_id: 'test-namespace-id',
        attrs: {
          permissions: [
            {
              target: APIKeyPermissionTarget.RESOURCES,
              permissions: [APIKeyPermissionType.READ],
            },
          ],
        } as any,
      };

      // Mock namespace membership check
      namespacesService.getMemberByUserId.mockResolvedValue({
        id: 1,
        namespaceId: 'test-namespace-id',
        userId: 'test-user-id',
        role: 'member',
        rootResourceId: 'test-root-resource-id',
      } as any);

      // Mock repository methods
      apiKeyRepository.findOne.mockResolvedValue(null); // For uniqueness check
      apiKeyRepository.create.mockReturnValue(mockApiKey as any);
      apiKeyRepository.save.mockResolvedValue(mockApiKey as any);

      const result = await service.create(createApiKeyDtoWithoutResource);

      expect(namespacesService.getMemberByUserId).toHaveBeenCalledWith(
        'test-namespace-id',
        'test-user-id',
      );
      // Should not check resource permissions when root_resource_id is not provided
      expect(permissionsService.userHasPermission).not.toHaveBeenCalled();
      expect(apiKeyRepository.create).toHaveBeenCalled();
      expect(apiKeyRepository.save).toHaveBeenCalled();
      expect(result).toBeDefined();
    });

    it('should allow tags and search permissions', async () => {
      const createApiKeyDtoWithOpenPermissions: CreateAPIKeyDto = {
        user_id: 'test-user-id',
        namespace_id: 'test-namespace-id',
        attrs: {
          root_resource_id: 'test-resource-id',
          permissions: [
            {
              target: APIKeyPermissionTarget.TAGS,
              permissions: [
                APIKeyPermissionType.CREATE,
                APIKeyPermissionType.READ,
              ],
            },
            {
              target: APIKeyPermissionTarget.SEARCH,
              permissions: [APIKeyPermissionType.READ],
            },
          ],
        },
      };

      namespacesService.getMemberByUserId.mockResolvedValue({
        id: 1,
        namespaceId: 'test-namespace-id',
        userId: 'test-user-id',
        role: 'member',
        rootResourceId: 'test-root-resource-id',
      } as any);
      permissionsService.userHasPermission.mockResolvedValue(true);
      apiKeyRepository.findOne.mockResolvedValue(null);
      apiKeyRepository.create.mockReturnValue({
        ...mockApiKey,
        attrs: createApiKeyDtoWithOpenPermissions.attrs,
      } as any);
      apiKeyRepository.save.mockResolvedValue({
        ...mockApiKey,
        attrs: createApiKeyDtoWithOpenPermissions.attrs,
      } as any);

      const result = await service.create(createApiKeyDtoWithOpenPermissions);

      expect(result.attrs.permissions).toEqual(
        createApiKeyDtoWithOpenPermissions.attrs!.permissions,
      );
    });

    it('should reject unknown permission targets', async () => {
      const createApiKeyDtoWithInvalidTarget: CreateAPIKeyDto = {
        user_id: 'test-user-id',
        namespace_id: 'test-namespace-id',
        attrs: {
          root_resource_id: 'test-resource-id',
          permissions: [
            {
              target: 'invalid_target' as APIKeyPermissionTarget,
              permissions: [APIKeyPermissionType.READ],
            },
          ],
        },
      };

      await expect(
        service.create(createApiKeyDtoWithInvalidTarget),
      ).rejects.toThrow('Invalid API key permission target: invalid_target');

      expect(namespacesService.getMemberByUserId).not.toHaveBeenCalled();
      expect(apiKeyRepository.create).not.toHaveBeenCalled();
    });

    it('should reject illegal target-action combinations', async () => {
      const createApiKeyDtoWithInvalidCombination: CreateAPIKeyDto = {
        user_id: 'test-user-id',
        namespace_id: 'test-namespace-id',
        attrs: {
          root_resource_id: 'test-resource-id',
          permissions: [
            {
              target: APIKeyPermissionTarget.SEARCH,
              permissions: [APIKeyPermissionType.CREATE],
            },
          ],
        },
      };

      await expect(
        service.create(createApiKeyDtoWithInvalidCombination),
      ).rejects.toThrow(
        'API key permission action create is not allowed for target: search',
      );

      expect(namespacesService.getMemberByUserId).not.toHaveBeenCalled();
      expect(apiKeyRepository.create).not.toHaveBeenCalled();
    });

    it('should reject create with notes longer than 128 characters', async () => {
      await expect(
        service.create({
          user_id: 'test-user-id',
          namespace_id: 'test-namespace-id',
          attrs: {
            note: 'a'.repeat(129),
            root_resource_id: 'test-resource-id',
            permissions: [
              {
                target: APIKeyPermissionTarget.RESOURCES,
                permissions: [APIKeyPermissionType.READ],
              },
            ],
          },
        }),
      ).rejects.toThrow('API key note cannot exceed 128 characters');

      expect(namespacesService.getMemberByUserId).not.toHaveBeenCalled();
      expect(apiKeyRepository.create).not.toHaveBeenCalled();
    });

    it('should reject create with non-string notes', async () => {
      await expect(
        service.create({
          user_id: 'test-user-id',
          namespace_id: 'test-namespace-id',
          attrs: {
            note: 123,
            root_resource_id: 'test-resource-id',
            permissions: [
              {
                target: APIKeyPermissionTarget.RESOURCES,
                permissions: [APIKeyPermissionType.READ],
              },
            ],
          } as any,
        }),
      ).rejects.toThrow('validation.errors.isString');

      expect(namespacesService.getMemberByUserId).not.toHaveBeenCalled();
      expect(apiKeyRepository.create).not.toHaveBeenCalled();
    });
  });

  describe('findByValue', () => {
    it('should find an API key by its value', async () => {
      apiKeyRepository.findOne.mockResolvedValue(mockApiKey as any);

      const result = await service.findByValue(
        'sk-1234567890abcdef1234567890abcdef12345678',
      );

      expect(result).toEqual(mockApiKey);
      expect(apiKeyRepository.findOne).toHaveBeenCalledWith({
        where: { value: 'sk-1234567890abcdef1234567890abcdef12345678' },
      });
    });

    it('should return null when API key is not found', async () => {
      apiKeyRepository.findOne.mockResolvedValue(null);

      const result = await service.findByValue('sk-nonexistent');

      expect(result).toBeNull();
      expect(apiKeyRepository.findOne).toHaveBeenCalledWith({
        where: { value: 'sk-nonexistent' },
      });
    });
  });

  describe('patch', () => {
    it('should patch note while preserving existing attrs', async () => {
      apiKeyRepository.update.mockResolvedValue({ affected: 1 } as any);

      const patchedApiKey = {
        ...mockApiKey,
        attrs: {
          ...mockApiKey.attrs,
          note: 'Production sync key',
        },
      };
      apiKeyRepository.findOne
        .mockResolvedValueOnce(mockApiKey as any)
        .mockResolvedValueOnce(patchedApiKey as any);

      const result = await service.patch('test-api-key-id', {
        note: 'Production sync key',
      });

      expect(apiKeyRepository.update).toHaveBeenCalledWith('test-api-key-id', {
        attrs: patchedApiKey.attrs,
      });
      expect(result.attrs.note).toBe('Production sync key');
    });

    it('should reject notes longer than 128 characters', async () => {
      apiKeyRepository.findOne.mockResolvedValue(mockApiKey as any);

      await expect(
        service.patch('test-api-key-id', {
          note: 'a'.repeat(129),
        }),
      ).rejects.toThrow('API key note cannot exceed 128 characters');

      expect(apiKeyRepository.update).not.toHaveBeenCalled();
    });

    it('should reject illegal permissions while preserving existing attrs', async () => {
      apiKeyRepository.findOne.mockResolvedValue(mockApiKey as any);

      await expect(
        service.patch('test-api-key-id', {
          permissions: [
            {
              target: APIKeyPermissionTarget.TAGS,
              permissions: [APIKeyPermissionType.DELETE],
            },
          ],
        }),
      ).rejects.toThrow(
        'API key permission action delete is not allowed for target: tags',
      );

      expect(apiKeyRepository.update).not.toHaveBeenCalled();
    });
  });

  describe('combined scope', () => {
    beforeEach(() => {
      namespacesService.getPrivateRootId = jest
        .fn()
        .mockResolvedValue('personal');
      namespacesService.getTeamspaceRoot = jest
        .fn()
        .mockResolvedValue({ id: 'team' });
      namespacesService.getMemberByUserId.mockResolvedValue({} as never);
      permissionsService.userHasPermission.mockResolvedValue(true);
    });

    it('resolves only the owner personal and namespace team roots at request time', async () => {
      apiKeyRepository.findOne.mockResolvedValue({
        ...mockApiKey,
        attrs: { ...mockApiKey.attrs, resource_scope: 'personal_and_team' },
      } as never);
      const key = await service.findByValue('sk-key');
      expect(key?.resourceScope).toEqual({
        rootIds: ['personal', 'team'],
        defaultResourceId: 'personal',
      });
      expect(namespacesService.getPrivateRootId).toHaveBeenCalledWith(
        mockApiKey.userId,
        mockApiKey.namespaceId,
      );
    });

    it('denies access immediately after namespace membership is removed', async () => {
      apiKeyRepository.findOne.mockResolvedValue({
        ...mockApiKey,
        attrs: { ...mockApiKey.attrs, resource_scope: 'personal_and_team' },
      } as never);
      namespacesService.getMemberByUserId.mockResolvedValue(null);
      await expect(service.findByValue('sk-key')).rejects.toThrow();
    });

    it('keeps the existing assistant destination when widening its scope', async () => {
      apiKeyRepository.findOne.mockResolvedValue(mockApiKey as never);
      await service.patch(mockApiKey.id, {
        resource_scope: 'personal_and_team',
      });
      expect(apiKeyRepository.update).toHaveBeenCalledWith(mockApiKey.id, {
        attrs: expect.objectContaining({
          resource_scope: 'personal_and_team',
          default_save_resource_id: mockApiKey.attrs.root_resource_id,
        }),
      });
    });

    it('preserves a combined destination on unrelated edits', async () => {
      apiKeyRepository.findOne.mockResolvedValue({
        ...mockApiKey,
        attrs: {
          ...mockApiKey.attrs,
          resource_scope: 'personal_and_team',
          default_save_resource_id: 'team-folder',
        },
      } as never);
      await service.patch(mockApiKey.id, { note: 'Updated' });
      expect(apiKeyRepository.update).toHaveBeenCalledWith(mockApiKey.id, {
        attrs: expect.objectContaining({
          default_save_resource_id: 'team-folder',
        }),
      });
    });

    it('does not upgrade legacy keys on unrelated edits', async () => {
      apiKeyRepository.findOne.mockResolvedValue(mockApiKey as never);
      await service.patch(mockApiKey.id, { note: 'Updated' });
      expect(apiKeyRepository.update.mock.calls[0][1].attrs).not.toHaveProperty(
        'resource_scope',
      );
    });

    it('rejects an unknown scope without persisting it', async () => {
      apiKeyRepository.findOne.mockResolvedValue(mockApiKey as never);
      await expect(
        service.patch(mockApiKey.id, { resource_scope: 'all' as never }),
      ).rejects.toThrow();
      expect(apiKeyRepository.update).not.toHaveBeenCalled();
    });
  });

  describe('generateUniqueApiKeyValue', () => {
    it('should generate a unique API key value with sk- prefix', async () => {
      // Mock findOne to return null (value is unique)
      apiKeyRepository.findOne.mockResolvedValue(null);

      // Access the private method using bracket notation for testing
      const value = await (service as any).generateUniqueApiKeyValue();

      expect(value).toMatch(/^sk-[a-f0-9]{40}$/);
      expect(apiKeyRepository.findOne).toHaveBeenCalledWith({
        where: { value },
      });
    });

    it('should retry generation if value already exists', async () => {
      // Mock findOne to return an existing API key first, then null
      apiKeyRepository.findOne
        .mockResolvedValueOnce(mockApiKey as any) // First call returns existing
        .mockResolvedValueOnce(null); // Second call returns null (unique)

      const value = await (service as any).generateUniqueApiKeyValue();

      expect(value).toMatch(/^sk-[a-f0-9]{40}$/);
      expect(apiKeyRepository.findOne).toHaveBeenCalledTimes(2);
    });
  });

  describe('delete', () => {
    const flushFetch = () => new Promise((resolve) => setImmediate(resolve));
    const application = (
      appId: string,
      primaryKey: unknown,
      apiKeyId = 'test-api-key-id',
    ) =>
      ({
        id: `app-${appId}-${String(primaryKey)}`,
        namespaceId: 'test-namespace-id',
        userId: 'test-user-id',
        appId,
        apiKeyId,
        attrs: { primary_key: primaryKey },
      }) as unknown as Applications;
    const wechatOaApplication = (
      openid: unknown,
      apiKeyId = 'test-api-key-id',
    ) => application(WECHAT_OA_APP_ID, openid, apiKeyId);

    it('should delete API key and cascade delete related applications', async () => {
      const apiKeyId = 'test-api-key-id';

      // Mock successful soft delete operations
      applicationsRepository.find.mockResolvedValue([]);
      applicationsRepository.softDelete.mockResolvedValue({
        affected: 2,
      } as any);
      apiKeyRepository.softDelete.mockResolvedValue({ affected: 1 } as any);

      await service.delete(apiKeyId);

      // Verify all bound rows, including the ones assistant management
      // soft-deleted, were read before the delete.
      expect(applicationsRepository.find).toHaveBeenCalledWith({
        where: { apiKeyId: apiKeyId },
        withDeleted: true,
      });

      // Verify applications were deleted first
      expect(applicationsRepository.softDelete).toHaveBeenCalledWith({
        apiKeyId: apiKeyId,
      });

      // Verify API key was deleted after, only while it was still live
      expect(apiKeyRepository.softDelete).toHaveBeenCalledWith({
        id: apiKeyId,
        deletedAt: IsNull(),
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('should delete API key and handle when no related applications exist', async () => {
      const apiKeyId = 'test-api-key-id';

      // Mock soft delete operations (0 applications affected, 1 API key affected)
      applicationsRepository.find.mockResolvedValue([]);
      applicationsRepository.softDelete.mockResolvedValue({
        affected: 0,
      } as any);
      apiKeyRepository.softDelete.mockResolvedValue({ affected: 1 } as any);

      await service.delete(apiKeyId);

      // Verify applications soft delete was still called (even if no applications found)
      expect(applicationsRepository.softDelete).toHaveBeenCalledWith({
        apiKeyId: apiKeyId,
      });

      // Verify API key was deleted while it was still live
      expect(apiKeyRepository.softDelete).toHaveBeenCalledWith({
        id: apiKeyId,
        deletedAt: IsNull(),
      });
    });

    it('does not notify when a concurrent delete already removed the key', async () => {
      applicationsRepository.find.mockResolvedValue([
        wechatOaApplication('openid-1'),
      ]);
      apiKeyRepository.softDelete.mockResolvedValue({ affected: 0 } as any);
      configService.get.mockReturnValue('http://bot.local');

      await expect(service.delete('test-api-key-id')).rejects.toMatchObject({
        code: 'API_KEY_NOT_FOUND',
      });
      await flushFetch();

      expect(apiKeyRepository.softDelete).toHaveBeenCalledWith({
        id: 'test-api-key-id',
        deletedAt: IsNull(),
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('notifies the official account bound to the deleted key', async () => {
      const traceparent =
        '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01';
      jest
        .spyOn(propagation, 'inject')
        .mockImplementation((_context, carrier) => {
          Object.assign(carrier as Record<string, string>, { traceparent });
        });
      applicationsRepository.find.mockResolvedValue([
        wechatOaApplication('openid-1'),
      ]);
      apiKeyRepository.softDelete.mockResolvedValue({ affected: 1 } as any);
      configService.get.mockReturnValue('http://bot.local//');
      fetchMock.mockResolvedValue({ ok: true } as Response);

      await service.delete('test-api-key-id');
      await flushFetch();

      expect(applicationsRepository.find).toHaveBeenCalledWith({
        where: {
          apiKeyId: 'test-api-key-id',
        },
        withDeleted: true,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith(
        'http://bot.local/api/v1/wechat_oa/unbound',
        expect.objectContaining({
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            traceparent,
          },
          body: JSON.stringify({
            openid: 'openid-1',
            api_key_id: 'test-api-key-id',
          }),
        }),
      );
    });

    it('notifies each openid once and skips rows without one', async () => {
      applicationsRepository.find.mockResolvedValue([
        wechatOaApplication('openid-1'),
        wechatOaApplication('openid-1'),
        wechatOaApplication('openid-2'),
        wechatOaApplication(''),
        wechatOaApplication(null),
      ]);
      apiKeyRepository.softDelete.mockResolvedValue({ affected: 1 } as any);
      configService.get.mockReturnValue('http://bot.local');
      fetchMock.mockResolvedValue({ ok: true } as Response);

      await service.delete('test-api-key-id');
      await flushFetch();

      expect(fetchMock).toHaveBeenCalledTimes(2);
      const bodies = fetchMock.mock.calls.map(([, init]) =>
        JSON.parse(init.body as string),
      );
      expect(bodies).toEqual([
        { openid: 'openid-1', api_key_id: 'test-api-key-id' },
        { openid: 'openid-2', api_key_id: 'test-api-key-id' },
      ]);
    });

    it.each([
      ['qq_bot', '/api/v1/qq/unbound'],
      ['telegram_bot', '/api/v1/telegram/unbound'],
      ['wechat_clawbot', '/api/v1/wechat_clawbot/unbound'],
    ])(
      'notifies the %s assistant bound to the deleted key',
      async (appId, path) => {
        applicationsRepository.find.mockResolvedValue([
          application(appId, 'primary-1'),
        ]);
        apiKeyRepository.softDelete.mockResolvedValue({ affected: 1 } as any);
        configService.get.mockReturnValue('http://bot.local');
        fetchMock.mockResolvedValue({ ok: true } as Response);

        await service.delete('test-api-key-id');
        await flushFetch();

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock).toHaveBeenCalledWith(
          `http://bot.local${path}`,
          expect.objectContaining({
            method: 'POST',
            body: JSON.stringify({
              primary_key: 'primary-1',
              api_key_id: 'test-api-key-id',
            }),
          }),
        );
      },
    );

    it('notifies each bound assistant once', async () => {
      applicationsRepository.find.mockResolvedValue([
        wechatOaApplication('openid-1'),
        application('qq_bot', 'qq-user'),
        application('telegram_bot', 'telegram:42'),
        application('wechat_clawbot', 'claw-account'),
      ]);
      apiKeyRepository.softDelete.mockResolvedValue({ affected: 1 } as any);
      configService.get.mockReturnValue('http://bot.local');
      fetchMock.mockResolvedValue({ ok: true } as Response);

      await service.delete('test-api-key-id');
      await flushFetch();

      const calls = fetchMock.mock.calls.map(([url, init]) => [
        url,
        JSON.parse(init.body as string),
      ]);
      expect(calls).toEqual([
        [
          'http://bot.local/api/v1/wechat_oa/unbound',
          { openid: 'openid-1', api_key_id: 'test-api-key-id' },
        ],
        [
          'http://bot.local/api/v1/qq/unbound',
          { primary_key: 'qq-user', api_key_id: 'test-api-key-id' },
        ],
        [
          'http://bot.local/api/v1/telegram/unbound',
          { primary_key: 'telegram:42', api_key_id: 'test-api-key-id' },
        ],
        [
          'http://bot.local/api/v1/wechat_clawbot/unbound',
          { primary_key: 'claw-account', api_key_id: 'test-api-key-id' },
        ],
      ]);
    });

    it('dedupes rows by assistant and primary key', async () => {
      applicationsRepository.find.mockResolvedValue([
        application('qq_bot', 'qq-user'),
        application('qq_bot', 'qq-user'),
        wechatOaApplication('openid-1'),
        wechatOaApplication('openid-1'),
      ]);
      apiKeyRepository.softDelete.mockResolvedValue({ affected: 1 } as any);
      configService.get.mockReturnValue('http://bot.local');
      fetchMock.mockResolvedValue({ ok: true } as Response);

      await service.delete('test-api-key-id');
      await flushFetch();

      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('does not notify for other applications', async () => {
      applicationsRepository.find.mockResolvedValue([
        application('wechat_bot', 'wecom-user'),
      ]);
      apiKeyRepository.softDelete.mockResolvedValue({ affected: 1 } as any);
      configService.get.mockReturnValue('http://bot.local');

      await service.delete('test-api-key-id');
      await flushFetch();

      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('does not notify when notifications are turned off', async () => {
      applicationsRepository.find.mockResolvedValue([
        wechatOaApplication('openid-1'),
      ]);
      apiKeyRepository.softDelete.mockResolvedValue({ affected: 1 } as any);
      configService.get.mockReturnValue('http://bot.local');

      await service.delete('test-api-key-id', {
        notifyBoundApplications: false,
      });
      await flushFetch();

      expect(fetchMock).not.toHaveBeenCalled();
    });

    it.each(['', undefined])(
      'does not notify without OBBOT_BASE_URL (%p)',
      async (baseUrl) => {
        applicationsRepository.find.mockResolvedValue([
          wechatOaApplication('openid-1'),
        ]);
        apiKeyRepository.softDelete.mockResolvedValue({ affected: 1 } as any);
        configService.get.mockReturnValue(baseUrl);

        await expect(
          service.delete('test-api-key-id'),
        ).resolves.toBeUndefined();
        await flushFetch();

        expect(fetchMock).not.toHaveBeenCalled();
      },
    );

    it('logs a warning but deletes when the notification is rejected', async () => {
      const warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);
      applicationsRepository.find.mockResolvedValue([
        wechatOaApplication('openid-1'),
      ]);
      apiKeyRepository.softDelete.mockResolvedValue({ affected: 1 } as any);
      configService.get.mockReturnValue('http://bot.local');
      fetchMock.mockResolvedValue({ ok: false, status: 503 } as Response);

      await expect(service.delete('test-api-key-id')).resolves.toBeUndefined();
      await flushFetch();

      expect(warn).toHaveBeenCalledWith(expect.stringContaining('HTTP 503'));
    });

    it('logs a warning but deletes when the notification throws', async () => {
      const warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);
      applicationsRepository.find.mockResolvedValue([
        wechatOaApplication('openid-1'),
      ]);
      apiKeyRepository.softDelete.mockResolvedValue({ affected: 1 } as any);
      configService.get.mockReturnValue('http://bot.local');
      fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));

      await expect(service.delete('test-api-key-id')).resolves.toBeUndefined();
      await flushFetch();

      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('ECONNREFUSED'),
      );
    });

    it('does not notify when the key does not exist', async () => {
      applicationsRepository.find.mockResolvedValue([
        wechatOaApplication('openid-1'),
      ]);
      apiKeyRepository.softDelete.mockResolvedValue({ affected: 0 } as any);
      configService.get.mockReturnValue('http://bot.local');

      await expect(service.delete('test-api-key-id')).rejects.toMatchObject({
        code: 'API_KEY_NOT_FOUND',
      });
      await flushFetch();

      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});
