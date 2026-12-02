import { HttpStatus, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { I18nService } from 'nestjs-i18n';
import { APIKeyResponseDto } from 'omniboxd/api-key/api-key.dto';
import {
  APIKeyPermissionTarget,
  APIKeyPermissionType,
} from 'omniboxd/api-key/api-key.entity';
import { APIKeyService } from 'omniboxd/api-key/api-key.service';
import { ApplicationsResponseDto } from 'omniboxd/applications/applications.dto';
import { Applications } from 'omniboxd/applications/applications.entity';
import { BaseApp } from 'omniboxd/applications/apps/base-app';
import { AppException } from 'omniboxd/common/exceptions/app.exception';
import { NamespacesService } from 'omniboxd/namespaces/namespaces.service';
import { Repository } from 'typeorm';

export interface BotCallbackRequestDto {
  key: string;
  /** Binding session sent by the bot; kept in attrs after the binding. */
  session_key?: string;
  [key: string]: any;
}

const BINDING_IDENTITY_FIELDS = [
  'primary_key',
  'account_id',
  'openid',
] as const;

function isNonEmptyIdentity(value: unknown): boolean {
  if (typeof value === 'string') {
    return value.length > 0;
  }
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * A retried callback is the same binding only when it identifies the same
 * account: at least one identity field must be present in both the retry and
 * the stored attrs, and every field present in both must match.
 */
function bindingIdentityMatches(
  retry: Record<string, any>,
  attrs: Record<string, any> | null | undefined,
): boolean {
  if (!attrs) {
    return false;
  }
  let shared = 0;
  for (const field of BINDING_IDENTITY_FIELDS) {
    const retryValue = retry[field];
    const storedValue = attrs[field];
    if (!isNonEmptyIdentity(retryValue) || !isNonEmptyIdentity(storedValue)) {
      continue;
    }
    if (retryValue !== storedValue) {
      return false;
    }
    shared += 1;
  }
  return shared > 0;
}

export interface BotCallbackResponseDto {
  application: ApplicationsResponseDto;
  api_key: APIKeyResponseDto;
}

@Injectable()
export abstract class BotBase extends BaseApp {
  constructor(
    @InjectRepository(Applications)
    protected readonly applicationsRepository: Repository<Applications>,
    protected readonly apiKeyService: APIKeyService,
    protected readonly namespacesService: NamespacesService,
    protected readonly i18n: I18nService,
  ) {
    super();
  }

  async getApplicationByKey(key: string): Promise<Applications | null> {
    const constructor = this.constructor as typeof BaseApp;

    return await this.applicationsRepository
      .createQueryBuilder()
      .where('app_id = :appId', { appId: constructor.appId })
      .andWhere("attrs->>'key' = :key", { key })
      .getOne();
  }

  /**
   * The bound application of a binding session. The first successful callback
   * removes `attrs.key`, so a retried callback (the bot may have failed to
   * write its KV after the backend commit) can only be matched by the
   * `session_key` that the callback kept.
   */
  async getApplicationBySessionKey(
    sessionKey: string,
  ): Promise<Applications | null> {
    const constructor = this.constructor as typeof BaseApp;

    return await this.applicationsRepository
      .createQueryBuilder()
      .where('app_id = :appId', { appId: constructor.appId })
      .andWhere("attrs->>'session_key' = :sessionKey", { sessionKey })
      .getOne();
  }

  async generateUniqueKey(): Promise<string> {
    let key = '';
    let attempts = 0;
    const maxAttempts = 100;

    while (attempts < maxAttempts) {
      key = Math.floor(100000 + Math.random() * 900000).toString();
      const existingAuth = await this.getApplicationByKey(key);

      if (!existingAuth) {
        return key;
      }

      attempts++;
    }

    const message = this.i18n.t(
      'application.errors.failedToGenerateVerifyCode',
    );
    throw new AppException(
      message,
      'FAILED_TO_GENERATE_VERIFY_CODE',
      HttpStatus.INTERNAL_SERVER_ERROR,
    );
  }

  async getAttrs(
    // Part of the app contract; only some apps need the ids for a bot link.
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    namespaceId: string,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    userId: string,
  ): Promise<{ key: string } & Record<string, any>> {
    return { key: await this.generateUniqueKey() };
  }

  protected removeBindingCredentials(
    attrs: Record<string, any>,
  ): Record<string, any> {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { key: _, ...rest } = attrs;
    return rest;
  }

  async callback(data: BotCallbackRequestDto): Promise<BotCallbackResponseDto> {
    const { key, ...rest } = data;

    const entity = await this.getApplicationByKey(key);

    if (!entity) {
      // Idempotent retry of a callback that already bound this session: the
      // bot lost its KV write after the backend commit and is retrying with
      // the consumed key. The route is authenticated by the bot's service
      // token; the session_key is client-visible and only an idempotency key,
      // so the retry must also identify the account of the original binding.
      // Return the bound application and its current key instead of failing
      // the binding permanently.
      const sessionKey = rest.session_key;
      if (typeof sessionKey === 'string' && sessionKey) {
        const bound = await this.getApplicationBySessionKey(sessionKey);
        if (bound?.apiKeyId && bindingIdentityMatches(rest, bound.attrs)) {
          return {
            application: ApplicationsResponseDto.fromEntity(bound),
            api_key: await this.apiKeyService.findOne(bound.apiKeyId),
          };
        }
      }
      const message = this.i18n.t('application.errors.invalidVerifyCode');
      throw new AppException(
        message,
        'INVALID_VERIFY_CODE',
        HttpStatus.BAD_REQUEST,
      );
    }

    entity.attrs = {
      ...entity.attrs,
      ...rest,
    };

    const private_root_resource_id: string =
      await this.namespacesService.getPrivateRootId(
        entity.userId,
        entity.namespaceId,
      );

    const apiKeyResponse = await this.apiKeyService.create({
      user_id: entity.userId,
      namespace_id: entity.namespaceId,
      attrs: {
        related_app_id: entity.appId,
        root_resource_id: private_root_resource_id,
        permissions: [
          {
            target: APIKeyPermissionTarget.RESOURCES,
            permissions: [
              APIKeyPermissionType.CREATE,
              APIKeyPermissionType.READ,
            ],
          },
          {
            target: APIKeyPermissionTarget.CHAT,
            permissions: [APIKeyPermissionType.CREATE],
          },
        ],
      },
    });

    entity.apiKeyId = apiKeyResponse.id;
    // Only the bot's verified callback sets this; login trusts it.
    entity.boundAt = new Date();

    // Remove binding credentials after successful API key creation
    entity.attrs = this.removeBindingCredentials(entity.attrs);

    await this.applicationsRepository.save(entity);

    return {
      application: ApplicationsResponseDto.fromEntity(entity),
      api_key: apiKeyResponse,
    };
  }

  async postDelete(application: Applications): Promise<void> {
    if (application.apiKeyId) {
      await this.apiKeyService.delete(application.apiKeyId);
    }
  }
}
