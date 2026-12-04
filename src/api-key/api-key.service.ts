import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { randomBytes } from 'crypto';
import { I18nService } from 'nestjs-i18n';
import {
  APIKeyInfoResponseDto,
  APIKeyResponseDto,
  CreateAPIKeyDto,
  PatchAPIKeyDto,
  UpdateAPIKeyDto,
} from 'omniboxd/api-key/api-key.dto';
import {
  API_KEY_NOTE_MAX_LENGTH,
  API_KEY_PERMISSION_MATRIX,
  APIKey,
  APIKeyAttrs,
  APIKeyPermission,
  APIKeyPermissionTarget,
  APIKeyPermissionType,
} from 'omniboxd/api-key/api-key.entity';
import {
  UNBIND_NOTIFICATION_PATHS,
  WECHAT_OA_APP_ID,
} from 'omniboxd/applications/app.constants';
import { Applications } from 'omniboxd/applications/applications.entity';
import { AppException } from 'omniboxd/common/exceptions/app.exception';
import { CurrentInfoService } from 'omniboxd/namespaces/current-info.service';
import { NamespacesService } from 'omniboxd/namespaces/namespaces.service';
import { PermissionsService } from 'omniboxd/permissions/permissions.service';
import { ResourcePermission } from 'omniboxd/permissions/resource-permission.enum';
import { getActiveTraceHeaders } from 'omniboxd/tracing/trace-headers';
import { IsNull, Repository } from 'typeorm';

export interface DeleteAPIKeyOptions {
  /** Notify the assistants bound to this key about the deletion. The bot's
   * own unbind path turns this off: it replies to the user itself. */
  notifyBoundApplications?: boolean;
}

@Injectable()
export class APIKeyService {
  private readonly logger = new Logger(APIKeyService.name);

  constructor(
    @InjectRepository(APIKey)
    private readonly apiKeyRepository: Repository<APIKey>,
    @InjectRepository(Applications)
    private readonly applicationsRepository: Repository<Applications>,
    private readonly permissionsService: PermissionsService,
    private readonly namespacesService: NamespacesService,
    private readonly currentInfoService: CurrentInfoService,
    private readonly i18n: I18nService,
    private readonly configService: ConfigService,
  ) {}

  async create(createApiKeyDto: CreateAPIKeyDto): Promise<APIKeyResponseDto> {
    this.validateAttrs(createApiKeyDto.attrs);

    // Validate user has permission to the namespace
    await this.validateUserNamespacePermission(
      createApiKeyDto.user_id,
      createApiKeyDto.namespace_id,
    );

    // If root_resource_id is provided, validate user has write permission to it
    if (createApiKeyDto.attrs?.root_resource_id) {
      await this.validateUserResourcePermission(
        createApiKeyDto.user_id,
        createApiKeyDto.namespace_id,
        createApiKeyDto.attrs.root_resource_id,
      );
    }

    if (createApiKeyDto.attrs?.resource_scope === 'personal_and_team') {
      const personal = await this.namespacesService.getPrivateRootId(
        createApiKeyDto.user_id,
        createApiKeyDto.namespace_id,
      );
      createApiKeyDto.attrs.root_resource_id = personal;
      if (createApiKeyDto.attrs.default_save_resource_id) {
        await this.validateUserResourcePermission(
          createApiKeyDto.user_id,
          createApiKeyDto.namespace_id,
          createApiKeyDto.attrs.default_save_resource_id,
        );
      }
    }
    const value = await this.generateUniqueApiKeyValue();

    const apiKey = this.apiKeyRepository.create({
      value,
      userId: createApiKeyDto.user_id,
      namespaceId: createApiKeyDto.namespace_id,
      attrs: createApiKeyDto.attrs,
    });

    const saved = await this.apiKeyRepository.save(apiKey);
    return APIKeyResponseDto.fromEntity(saved);
  }

  async findOne(id: string): Promise<APIKeyResponseDto> {
    const apiKey = await this.apiKeyRepository.findOne({ where: { id } });
    if (!apiKey) {
      const message = this.i18n.t('apikey.errors.apiKeyNotFound');
      throw new AppException(
        message,
        'API_KEY_NOT_FOUND',
        HttpStatus.NOT_FOUND,
      );
    }
    return APIKeyResponseDto.fromEntity(apiKey);
  }

  async findByValue(value: string): Promise<APIKey | null> {
    const key = await this.apiKeyRepository.findOne({ where: { value } });
    if (key?.attrs.resource_scope === 'personal_and_team') {
      await this.validateUserNamespacePermission(key.userId, key.namespaceId);
      const [personal, team] = await Promise.all([
        this.namespacesService.getPrivateRootId(key.userId, key.namespaceId),
        this.namespacesService.getTeamspaceRoot(key.namespaceId),
      ]);
      key.resourceScope = {
        rootIds: [personal, team.id],
        defaultResourceId: key.attrs.default_save_resource_id || personal,
      };
    }
    return key;
  }

  async findAll(
    userId?: string,
    namespaceId?: string,
  ): Promise<APIKeyResponseDto[]> {
    const where: any = {};
    if (userId) where.userId = userId;
    if (namespaceId) where.namespaceId = namespaceId;

    const apiKeys = await this.apiKeyRepository.find({ where });
    return apiKeys.map((apiKey) => APIKeyResponseDto.fromEntity(apiKey));
  }

  async update(
    id: string,
    updateApiKeyDto: UpdateAPIKeyDto,
  ): Promise<APIKeyResponseDto> {
    return this.patch(id, updateApiKeyDto.attrs ?? {});
  }

  async patch(
    id: string,
    patchApiKeyDto: PatchAPIKeyDto,
  ): Promise<APIKeyResponseDto> {
    // Get the existing API key
    const existingApiKey = await this.apiKeyRepository.findOne({
      where: { id },
    });
    if (!existingApiKey) {
      const message = this.i18n.t('apikey.errors.apiKeyNotFound');
      throw new AppException(
        message,
        'API_KEY_NOT_FOUND',
        HttpStatus.NOT_FOUND,
      );
    }

    // If root_resource_id is being updated, validate user has permission to it
    if (patchApiKeyDto.root_resource_id !== undefined) {
      await this.validateUserResourcePermission(
        existingApiKey.userId,
        existingApiKey.namespaceId,
        patchApiKeyDto.root_resource_id,
      );
    }

    // Prepare the updated attrs by merging with existing attrs
    const updatedAttrs = { ...existingApiKey.attrs };

    if (patchApiKeyDto.resource_scope !== undefined) {
      updatedAttrs.resource_scope = patchApiKeyDto.resource_scope;
      if (
        patchApiKeyDto.resource_scope === 'personal_and_team' &&
        existingApiKey.attrs.resource_scope !== 'personal_and_team'
      ) {
        updatedAttrs.default_save_resource_id =
          existingApiKey.attrs.root_resource_id;
      }
      if (patchApiKeyDto.resource_scope === 'resource') {
        delete updatedAttrs.default_save_resource_id;
      }
    }
    if (patchApiKeyDto.default_save_resource_id !== undefined) {
      await this.validateUserResourcePermission(
        existingApiKey.userId,
        existingApiKey.namespaceId,
        patchApiKeyDto.default_save_resource_id,
      );
      updatedAttrs.default_save_resource_id =
        patchApiKeyDto.default_save_resource_id;
    }
    // Update only the fields that are provided
    if (patchApiKeyDto.root_resource_id !== undefined) {
      updatedAttrs.root_resource_id = patchApiKeyDto.root_resource_id;
    }
    if (patchApiKeyDto.permissions !== undefined) {
      updatedAttrs.permissions = patchApiKeyDto.permissions;
    }
    if (patchApiKeyDto.note !== undefined) {
      updatedAttrs.note = patchApiKeyDto.note;
    }
    this.validateAttrs(updatedAttrs);

    // Update the API key with the merged attrs
    await this.apiKeyRepository.update(id, { attrs: updatedAttrs });
    return await this.findOne(id);
  }

  async delete(id: string, options: DeleteAPIKeyOptions = {}): Promise<void> {
    // The assistant-management path soft-deletes the application row before
    // this runs, so the bound rows must include deleted ones.
    const boundApplications = await this.applicationsRepository.find({
      where: { apiKeyId: id },
      withDeleted: true,
    });

    // Directly delete all applications that reference this API key
    await this.applicationsRepository.softDelete({
      apiKeyId: id,
    });

    // Then delete the API key itself. The condition makes the delete the
    // single winner when two requests race: only the request whose update
    // changed a live row may notify the assistants.
    const result = await this.apiKeyRepository.softDelete({
      id,
      deletedAt: IsNull(),
    });
    if ((result.affected || 0) === 0) {
      const message = this.i18n.t('apikey.errors.apiKeyNotFound');
      throw new AppException(
        message,
        'API_KEY_NOT_FOUND',
        HttpStatus.NOT_FOUND,
      );
    }

    if (options.notifyBoundApplications !== false) {
      this.notifyUnboundApplications(boundApplications, id);
    }
  }

  private notifyUnboundApplications(
    applications: Applications[],
    apiKeyId: string,
  ): void {
    const targets: { path: string; body: Record<string, string> }[] = [];
    const seen = new Set<string>();
    for (const application of applications) {
      const path = UNBIND_NOTIFICATION_PATHS[application.appId];
      if (!path) {
        continue;
      }
      const primaryKey = application.attrs?.primary_key;
      if (typeof primaryKey !== 'string' || primaryKey.length === 0) {
        continue;
      }
      // One message per (assistant, identity) even if several rows share it.
      const dedupeKey = `${application.appId}\u0000${primaryKey}`;
      if (seen.has(dedupeKey)) {
        continue;
      }
      seen.add(dedupeKey);
      targets.push({
        path,
        body:
          application.appId === WECHAT_OA_APP_ID
            ? { openid: primaryKey, api_key_id: apiKeyId }
            : { primary_key: primaryKey, api_key_id: apiKeyId },
      });
    }
    if (targets.length === 0) {
      return;
    }
    const baseUrl = this.configService
      .get<string>('OBBOT_BASE_URL', '')
      ?.replace(/\/+$/, '');
    if (!baseUrl) {
      this.logger.debug(
        'OBBOT_BASE_URL is not configured; skipping the assistant unbind notifications',
      );
      return;
    }

    for (const { path, body } of targets) {
      void fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: {
          ...getActiveTraceHeaders(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      })
        .then((response) => {
          if (!response.ok) {
            this.logger.warn(
              `Assistant unbind notification failed: HTTP ${response.status}`,
            );
          }
        })
        .catch((error: unknown) => {
          this.logger.warn(
            `Assistant unbind notification failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        });
    }
  }

  private async generateUniqueApiKeyValue(): Promise<string> {
    let value: string;
    let isUnique = false;

    while (!isUnique) {
      // Generate 20 random bytes and convert to hex (40 characters)
      const randomHex = randomBytes(20).toString('hex');
      value = `sk-${randomHex}`;

      // Check if this value already exists
      const existing = await this.apiKeyRepository.findOne({
        where: { value },
      });
      isUnique = !existing;
    }

    return value!;
  }

  private validateAttrs(attrs?: APIKeyAttrs): void {
    if (
      attrs?.resource_scope !== undefined &&
      !['resource', 'personal_and_team'].includes(attrs.resource_scope)
    ) {
      throw new AppException(
        this.i18n.t('apikey.errors.invalidResourceScope'),
        'INVALID_RESOURCE_SCOPE',
        HttpStatus.BAD_REQUEST,
      );
    }
    if (
      attrs?.default_save_resource_id !== undefined &&
      (typeof attrs.default_save_resource_id !== 'string' ||
        !attrs.default_save_resource_id)
    ) {
      throw new AppException(
        this.i18n.t('apikey.errors.invalidResourceScope'),
        'INVALID_RESOURCE_SCOPE',
        HttpStatus.BAD_REQUEST,
      );
    }
    if (attrs?.note !== undefined && typeof attrs.note !== 'string') {
      const message = this.i18n.t('validation.errors.isString');
      throw new AppException(
        message,
        'INVALID_API_KEY_NOTE',
        HttpStatus.BAD_REQUEST,
      );
    }

    if (
      attrs?.note !== undefined &&
      attrs.note.length > API_KEY_NOTE_MAX_LENGTH
    ) {
      const message = this.i18n.t('apikey.errors.noteTooLong', {
        args: { max: API_KEY_NOTE_MAX_LENGTH },
      });
      throw new AppException(
        message,
        'API_KEY_NOTE_TOO_LONG',
        HttpStatus.BAD_REQUEST,
      );
    }

    if (attrs?.permissions === undefined) {
      return;
    }
    if (!Array.isArray(attrs.permissions)) {
      const message = this.i18n.t('apikey.errors.invalidPermissions');
      throw new AppException(
        message,
        'INVALID_PERMISSIONS',
        HttpStatus.BAD_REQUEST,
      );
    }
    this.validatePermissions(attrs.permissions);
  }

  private validatePermissions(permissions: APIKeyPermission[]): void {
    for (const permission of permissions) {
      const target = permission?.target;
      if (!this.isValidTarget(target)) {
        const message = this.i18n.t('apikey.errors.invalidPermissionTarget', {
          args: { target },
        });
        throw new AppException(
          message,
          'INVALID_PERMISSION_TARGET',
          HttpStatus.BAD_REQUEST,
        );
      }

      if (!Array.isArray(permission.permissions)) {
        const message = this.i18n.t('apikey.errors.invalidPermissionAction', {
          args: { action: String(permission.permissions), target },
        });
        throw new AppException(
          message,
          'INVALID_PERMISSION_ACTION',
          HttpStatus.BAD_REQUEST,
        );
      }

      const allowedActions = API_KEY_PERMISSION_MATRIX[target];
      for (const action of permission.permissions) {
        if (!this.isValidAction(action)) {
          const message = this.i18n.t('apikey.errors.invalidPermissionAction', {
            args: { action, target },
          });
          throw new AppException(
            message,
            'INVALID_PERMISSION_ACTION',
            HttpStatus.BAD_REQUEST,
          );
        }

        if (!allowedActions.includes(action)) {
          const message = this.i18n.t(
            'apikey.errors.invalidPermissionCombination',
            {
              args: { action, target },
            },
          );
          throw new AppException(
            message,
            'INVALID_PERMISSION_COMBINATION',
            HttpStatus.BAD_REQUEST,
          );
        }
      }
    }
  }

  private isValidTarget(target: unknown): target is APIKeyPermissionTarget {
    return Object.values(APIKeyPermissionTarget).includes(
      target as APIKeyPermissionTarget,
    );
  }

  private isValidAction(action: unknown): action is APIKeyPermissionType {
    return Object.values(APIKeyPermissionType).includes(
      action as APIKeyPermissionType,
    );
  }

  private async validateUserNamespacePermission(
    userId: string,
    namespaceId: string,
  ): Promise<void> {
    // Check if user is a member of the namespace
    const member = await this.namespacesService.getMemberByUserId(
      namespaceId,
      userId,
    );

    if (!member) {
      const message = this.i18n.t('apikey.errors.noPermissionForNamespace', {
        args: { userId, namespaceId },
      });
      throw new AppException(
        message,
        'NO_NAMESPACE_PERMISSION',
        HttpStatus.FORBIDDEN,
      );
    }
  }

  private async validateUserResourcePermission(
    userId: string,
    namespaceId: string,
    resourceId: string,
  ): Promise<void> {
    const hasWritePermission = await this.permissionsService.userHasPermission(
      namespaceId,
      resourceId,
      userId,
      ResourcePermission.CAN_EDIT, // Write permission requires at least CAN_EDIT
    );

    if (!hasWritePermission) {
      const message = this.i18n.t('apikey.errors.noWritePermission', {
        args: { userId, resourceId, namespaceId },
      });
      throw new AppException(
        message,
        'NO_WRITE_PERMISSION',
        HttpStatus.FORBIDDEN,
      );
    }
  }

  async info(apiKey: APIKey): Promise<APIKeyInfoResponseDto> {
    const currentInfo = await this.currentInfoService.getCurrentInfo(
      apiKey.userId,
      apiKey.namespaceId,
    );

    return Object.assign(new APIKeyInfoResponseDto(), {
      apiKey: APIKeyResponseDto.fromEntity(apiKey),
      ...currentInfo,
    });
  }
}
