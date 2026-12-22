import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { context, propagation } from '@opentelemetry/api';
import { I18nContext, I18nService } from 'nestjs-i18n';
import { APIKey } from 'omniboxd/api-key/api-key.entity';
import { Applications } from 'omniboxd/applications/applications.entity';
import { getClientContext } from 'omniboxd/common/client-context';
import { AppException } from 'omniboxd/common/exceptions/app.exception';
import { GroupUser } from 'omniboxd/groups/entities/group-user.entity';
import { NamespaceResourcesService } from 'omniboxd/namespace-resources/namespace-resources.service';
import { ResourceSortPreferenceService } from 'omniboxd/namespace-resources/resource-sort-preference.service';
import { MeNamespaceResponseDto } from 'omniboxd/namespaces/dto/me.namespace.response.dto';
import { UserPermission } from 'omniboxd/permissions/entities/user-permission.entity';
import { PermissionsService } from 'omniboxd/permissions/permissions.service';
import { ResourcePermission } from 'omniboxd/permissions/resource-permission.enum';
import { ResourceMetaDto } from 'omniboxd/resources/dto/resource-meta.dto';
import { ResourceType } from 'omniboxd/resources/entities/resource.entity';
import { ResourceContributorsService } from 'omniboxd/resources/resource-contributors.service';
import {
  hasExplicitSortOptions,
  ResourceSortOptions,
  ResourceSortSpaceType,
} from 'omniboxd/resources/resource-sort';
import { ResourcesService } from 'omniboxd/resources/resources.service';
import { Share } from 'omniboxd/shares/entities/share.entity';
import { TasksService } from 'omniboxd/tasks/tasks.service';
import { UserService } from 'omniboxd/user/user.service';
import { isNameBlocked } from 'omniboxd/utils/blocked-names';
import { filterEmoji } from 'omniboxd/utils/emoji';
import { Transaction, transaction } from 'omniboxd/utils/transaction-utils';
import { DataSource, EntityManager, In, IsNull, Repository } from 'typeorm';

import { NamespaceMemberDto } from './dto/namespace-member.dto';
import { UpdateNamespaceDto } from './dto/update-namespace.dto';
import { Namespace } from './entities/namespace.entity';
import {
  NamespaceMember,
  NamespaceRole,
  ROLE_LEVEL,
} from './entities/namespace-member.entity';
import { NamespaceMemberNote } from './entities/namespace-member-note.entity';
import {
  freezeMemberDisplayNames,
  lockMemberUser,
} from './member-display-names';
import { createWelcomeContent } from './welcome-content';

@Injectable()
export class NamespacesService {
  private readonly welcomeContent: ReturnType<typeof createWelcomeContent>;
  private readonly proUrl: string | undefined;

  constructor(
    @InjectRepository(Namespace)
    private readonly namespaceRepository: Repository<Namespace>,

    @InjectRepository(NamespaceMember)
    private namespaceMemberRepository: Repository<NamespaceMember>,

    @InjectRepository(NamespaceMemberNote)
    private namespaceMemberNoteRepository: Repository<NamespaceMemberNote>,

    private readonly dataSource: DataSource,
    private readonly userService: UserService,

    private readonly namespaceResourcesService: NamespaceResourcesService,
    private readonly resourceSortPreferenceService: ResourceSortPreferenceService,
    private readonly resourcesService: ResourcesService,

    private readonly permissionsService: PermissionsService,
    private readonly tasksService: TasksService,
    private readonly i18n: I18nService,
    configService: ConfigService,
    private readonly resourceContributorsService: ResourceContributorsService,
  ) {
    this.welcomeContent = createWelcomeContent(
      configService.get<string>('OBB_BASE_URL'),
    );
    this.proUrl = configService.get<string>('OBB_PRO_URL');
  }

  private async hasOwner(
    namespaceId: string,
    entityManager: EntityManager,
  ): Promise<boolean> {
    const count = await entityManager.count(NamespaceMember, {
      where: { namespaceId, role: NamespaceRole.OWNER, deletedAt: IsNull() },
    });
    return count > 0;
  }

  /**
   * Destructor: Clean up user's data when leaving or being removed from a namespace.
   * - Soft-deletes API keys created by user in namespace
   * - Soft-deletes WeChat assistant applications
   * - Cancels ongoing tasks
   * - Disables shares created by user in namespace
   */
  private async destructor(
    namespaceId: string,
    userId: string,
    tx: Transaction,
  ): Promise<void> {
    const entityManager = tx.entityManager;

    // Soft-delete API keys for this user in this namespace
    await entityManager.softDelete(APIKey, { namespaceId, userId });

    // Soft-delete applications (WeChat assistant) for this user in this namespace
    await entityManager.softDelete(Applications, { namespaceId, userId });

    // Cancel ongoing tasks for this user in this namespace
    await this.tasksService.cancelUserTasks(namespaceId, userId, tx);

    // Disable shares created by this user in this namespace
    await entityManager.update(
      Share,
      { namespaceId, userId },
      { enabled: false },
    );
  }

  async getPrivateRootId(
    userId: string,
    namespaceId: string,
    manager?: EntityManager,
  ): Promise<string> {
    const repo = manager
      ? manager.getRepository(NamespaceMember)
      : this.namespaceMemberRepository;
    const member = await repo.findOne({
      where: {
        userId,
        namespaceId,
      },
    });
    if (member === null) {
      const message = this.i18n.t('namespace.errors.rootResourceNotFound');
      throw new AppException(
        message,
        'ROOT_RESOURCE_NOT_FOUND',
        HttpStatus.NOT_FOUND,
      );
    }
    return member.rootResourceId;
  }

  async getPrivateRoot(
    userId: string,
    namespaceId: string,
  ): Promise<ResourceMetaDto> {
    const rootResourceId = await this.getPrivateRootId(userId, namespaceId);
    return await this.resourcesService.getResourceMetaOrFail(
      namespaceId,
      rootResourceId,
    );
  }

  async getTeamspaceRoot(
    namespaceId: string,
    manager?: EntityManager,
  ): Promise<ResourceMetaDto> {
    const repo = manager
      ? manager.getRepository(Namespace)
      : this.namespaceRepository;
    const namespace = await repo.findOne({
      where: {
        id: namespaceId,
      },
    });
    if (!namespace) {
      const message = this.i18n.t('namespace.errors.workspaceNotFound');
      throw new AppException(
        message,
        'WORKSPACE_NOT_FOUND',
        HttpStatus.NOT_FOUND,
      );
    }
    if (!namespace.rootResourceId) {
      const message = this.i18n.t('namespace.errors.rootResourceNotFound');
      throw new AppException(
        message,
        'ROOT_RESOURCE_NOT_FOUND',
        HttpStatus.NOT_FOUND,
      );
    }
    return await this.resourcesService.getResourceMetaOrFail(
      namespaceId,
      namespace.rootResourceId,
      manager,
    );
  }

  async getNamespace(namespaceId: string, manager?: EntityManager) {
    const repo = manager
      ? manager.getRepository(Namespace)
      : this.namespaceRepository;
    const namespace = await repo.findOne({
      where: {
        id: namespaceId,
      },
    });
    if (!namespace) {
      const message = this.i18n.t('namespace.errors.workspaceNotFound');
      throw new AppException(
        message,
        'WORKSPACE_NOT_FOUND',
        HttpStatus.NOT_FOUND,
      );
    }
    return namespace;
  }

  async createUserNamespace(
    userId: string,
    userName: string | null,
    tx?: Transaction,
    lang?: string,
  ): Promise<Namespace> {
    if (!tx) {
      return await transaction(this.dataSource.manager, (tx) =>
        this.createUserNamespace(userId, userName, tx, lang),
      );
    }
    const namespaceName = this.i18n.t('namespace.userNamespaceName', {
      args: { userName },
    });
    const namespace = await this.createAndJoinNamespace(
      userId,
      namespaceName,
      tx,
    );

    // Every sign-up path funnels through here, so this is the only hook point
    // that gives the welcome doc to new users without also giving it to users
    // joining someone else's namespace.
    // QueryResolver returns req.query.lang verbatim, so a repeated ?lang=
    // param arrives here as an array rather than a string.
    const requestedLang = [lang ?? I18nContext.current()?.lang].flat()[0];
    const welcome = requestedLang?.startsWith('zh')
      ? this.welcomeContent.zh
      : this.welcomeContent.en;
    const privateRootId = await this.getPrivateRootId(
      userId,
      namespace.id,
      tx.entityManager,
    );
    await this.resourcesService.createResource(
      {
        namespaceId: namespace.id,
        parentId: privateRootId,
        userId,
        resourceType: ResourceType.DOC,
        name: welcome.name,
        content: welcome.content,
        attrs: { origin: 'welcome' },
      },
      tx,
    );

    return namespace;
  }

  async createAndJoinNamespace(
    ownerId: string,
    namespaceName: string,
    tx?: Transaction,
    skipHook?: boolean,
  ): Promise<Namespace> {
    if (!tx) {
      return await transaction(this.dataSource.manager, (tx) =>
        this.createAndJoinNamespace(ownerId, namespaceName, tx),
      );
    }
    const namespace = await this.createNamespace(namespaceName, tx);
    await this.addMember(
      namespace.id,
      ownerId,
      NamespaceRole.OWNER,
      ResourcePermission.FULL_ACCESS,
      tx,
    );
    if (this.proUrl && !skipHook) {
      // Captured here because the hook runs after commit, possibly outside the request's async context.
      const { installationId } = getClientContext();
      const traceHeaders: Record<string, string> = {};
      propagation.inject(context.active(), traceHeaders);
      const creationHookContext = {
        user_id: ownerId,
        installation_id: installationId,
      };
      tx.afterCommitHooks.push(async () => {
        const url = `${this.proUrl}/internal/api/v1/pro-namespaces/${namespace.id}/creation-hook`;
        const response = await fetch(url, {
          method: 'POST',
          headers: { ...traceHeaders, 'Content-Type': 'application/json' },
          body: JSON.stringify(creationHookContext),
        });
        if (!response.ok) {
          const data = await response.json().catch(() => ({}));
          throw new AppException(
            data.message ?? `Pro API error: ${response.statusText}`,
            data.code ?? 'PRO_CREATION_HOOK_FAILED',
            response.status as HttpStatus,
          );
        }
      });
    }
    return namespace;
  }

  async createNamespace(name: string, tx: Transaction): Promise<Namespace> {
    const manager = tx.entityManager;

    // Filter emoji from namespace name
    const filteredName = filterEmoji(name);

    if (
      isNameBlocked(filteredName) ||
      (await manager.countBy(Namespace, { name: filteredName })) > 0
    ) {
      const message = this.i18n.t('namespace.errors.namespaceConflict');
      throw new AppException(
        message,
        'NAMESPACE_CONFLICT',
        HttpStatus.CONFLICT,
      );
    }
    const namespace = await manager.save(
      manager.create(Namespace, { name: filteredName }),
    );
    const publicRoot = await this.resourcesService.createResource(
      {
        namespaceId: namespace.id,
        parentId: null,
        userId: null,
        resourceType: ResourceType.FOLDER,
      },
      tx,
    );
    await manager.update(Namespace, namespace.id, {
      rootResourceId: publicRoot.id,
    });
    return namespace;
  }

  async getNamespaceByName(
    name: string,
    entityManager?: EntityManager,
  ): Promise<Namespace | null> {
    const repo = entityManager
      ? entityManager.getRepository(Namespace)
      : this.namespaceRepository;
    return repo.findOne({ where: { name } });
  }

  async update(
    id: string,
    updateDto: UpdateNamespaceDto,
    manager?: EntityManager,
  ) {
    const repo = manager
      ? manager.getRepository(Namespace)
      : this.namespaceRepository;
    const namespace = await this.getNamespace(id, manager);
    if (updateDto.name && updateDto.name !== namespace.name) {
      // Filter emoji from namespace name
      const filteredName = filterEmoji(updateDto.name);

      if (
        isNameBlocked(filteredName) ||
        (await repo.countBy({ name: filteredName })) > 0
      ) {
        const message = this.i18n.t('namespace.errors.namespaceConflict');
        throw new AppException(
          message,
          'NAMESPACE_CONFLICT',
          HttpStatus.CONFLICT,
        );
      }
      namespace.name = filteredName;
    }
    return await repo.update(id, namespace);
  }

  async delete(namespaceId: string) {
    await transaction(this.dataSource.manager, async (tx) => {
      const entityManager = tx.entityManager;

      // Count members
      const memberCount = await entityManager.count(NamespaceMember, {
        where: { namespaceId },
      });

      // Block if more than 1 member
      if (memberCount > 1) {
        throw new AppException(
          this.i18n.t('namespace.errors.cannotDeleteWithMembers'),
          'CANNOT_DELETE_WITH_MEMBERS',
          HttpStatus.FORBIDDEN,
        );
      }

      // Get the last member (must exist since owner is calling this)
      const member = await entityManager.findOne(NamespaceMember, {
        where: { namespaceId },
      });

      if (member) {
        await freezeMemberDisplayNames(
          entityManager,
          member.userId,
          namespaceId,
        );
        // Run destructor to clean up member's data in this namespace
        await this.destructor(namespaceId, member.userId, tx);

        // Delete member's private root
        await this.resourcesService.deleteResource(
          member.userId,
          namespaceId,
          member.rootResourceId,
          tx,
        );
        await entityManager.softDelete(UserPermission, {
          namespaceId,
          userId: member.userId,
        });
        await entityManager.softDelete(GroupUser, {
          namespaceId,
          userId: member.userId,
        });
        await this.resourceContributorsService.freezeMember(
          namespaceId,
          member.userId,
          entityManager,
        );
        await entityManager.softDelete(NamespaceMember, {
          id: member.id,
          deletedAt: IsNull(),
        });

        // Delete teamspace root resource
        const namespace = await this.getNamespace(namespaceId, entityManager);
        if (namespace.rootResourceId) {
          await this.resourcesService.deleteResource(
            member.userId,
            namespaceId,
            namespace.rootResourceId,
            tx,
          );
        }
      }

      // Soft delete namespace
      await entityManager.softDelete(Namespace, namespaceId);
    });
  }

  async createOrRestorePrivateRoot(
    userId: string,
    namespaceId: string,
    namespaceMember: NamespaceMember | null,
    tx: Transaction,
  ): Promise<string> {
    if (namespaceMember) {
      await this.resourcesService.restoreResource(
        userId,
        namespaceId,
        namespaceMember.rootResourceId,
        tx,
      );
      return namespaceMember.rootResourceId;
    }
    const privateRoot = await this.resourcesService.createResource(
      {
        namespaceId,
        parentId: null,
        userId,
        resourceType: ResourceType.FOLDER,
      },
      tx,
    );
    return privateRoot.id;
  }

  async addMember(
    namespaceId: string,
    userId: string,
    role: NamespaceRole,
    permission: ResourcePermission,
    tx: Transaction,
  ) {
    const entityManager = tx.entityManager;

    await lockMemberUser(entityManager, userId);
    const count = await entityManager.count(NamespaceMember, {
      where: { namespaceId, userId },
    });
    if (count > 0) {
      return;
    }

    // Prevent adding new owners via invitation - auto-downgrade to ADMIN
    if (role === NamespaceRole.OWNER) {
      const ownerExists = await this.hasOwner(namespaceId, entityManager);
      if (ownerExists) {
        role = NamespaceRole.ADMIN;
      }
    }

    const namespaceMember = await entityManager.findOne(NamespaceMember, {
      where: { namespaceId, userId },
      order: { updatedAt: 'DESC' },
      withDeleted: true,
    });
    const privateRootId = await this.createOrRestorePrivateRoot(
      userId,
      namespaceId,
      namespaceMember,
      tx,
    );
    await entityManager.save(
      entityManager.create(NamespaceMember, {
        namespaceId,
        userId,
        role,
        rootResourceId: privateRootId,
      }),
    );
    await this.resourceContributorsService.clearSnapshot(
      namespaceId,
      userId,
      entityManager,
    );
    const teamspaceRoot = await this.getTeamspaceRoot(
      namespaceId,
      entityManager,
    );
    await this.permissionsService.updateUserPermission(
      namespaceId,
      teamspaceRoot.id,
      userId,
      permission,
      entityManager,
    );
    await this.permissionsService.updateUserPermission(
      namespaceId,
      privateRootId,
      userId,
      ResourcePermission.FULL_ACCESS,
      entityManager,
    );
  }

  async updateMemberRole(
    namespaceId: string,
    userId: string,
    role: NamespaceRole,
    currentUserId: string,
  ) {
    await this.dataSource.transaction(async (manager) => {
      const currentMember = await manager.findOne(NamespaceMember, {
        where: { namespaceId, userId, deletedAt: IsNull() },
      });

      if (!currentMember) {
        throw new AppException(
          this.i18n.t('namespace.errors.memberNotFound'),
          'MEMBER_NOT_FOUND',
          HttpStatus.NOT_FOUND,
        );
      }

      // Check role hierarchy permissions
      const currentUserMember = await manager.findOne(NamespaceMember, {
        where: { namespaceId, userId: currentUserId, deletedAt: IsNull() },
      });

      // Owners can modify anyone and assign any role
      if (currentUserMember?.role !== NamespaceRole.OWNER) {
        const currentUserLevel =
          ROLE_LEVEL[currentUserMember?.role ?? NamespaceRole.MEMBER];
        const targetUserLevel = ROLE_LEVEL[currentMember.role];
        const newRoleLevel = ROLE_LEVEL[role];

        // Non-owners can only modify users at levels strictly greater than their own
        if (currentUserLevel >= targetUserLevel) {
          throw new AppException(
            this.i18n.t('namespace.errors.insufficientPermission'),
            'INSUFFICIENT_PERMISSION',
            HttpStatus.FORBIDDEN,
          );
        }

        // Non-owners can only assign roles at levels strictly greater than their own
        if (currentUserLevel >= newRoleLevel) {
          throw new AppException(
            this.i18n.t('namespace.errors.cannotAssignHigherRole'),
            'CANNOT_ASSIGN_HIGHER_ROLE',
            HttpStatus.FORBIDDEN,
          );
        }
      }

      // Prevent promoting to owner if namespace already has an owner
      if (
        role === NamespaceRole.OWNER &&
        currentMember.role !== NamespaceRole.OWNER
      ) {
        const ownerExists = await this.hasOwner(namespaceId, manager);
        if (ownerExists) {
          throw new AppException(
            this.i18n.t('namespace.errors.namespaceHasOwner'),
            'NAMESPACE_HAS_OWNER',
            HttpStatus.UNPROCESSABLE_ENTITY,
          );
        }
      }

      await manager.update(NamespaceMember, { namespaceId, userId }, { role });
      const hasOwner = await this.hasOwner(namespaceId, manager);
      if (!hasOwner) {
        throw new AppException(
          this.i18n.t('namespace.errors.noOwnerAfterwards'),
          'NO_OWNER_AFTERWARDS',
          HttpStatus.UNPROCESSABLE_ENTITY,
        );
      }
    });
  }

  async listNamespaces(userId: string): Promise<Namespace[]> {
    const memberRecords = await this.namespaceMemberRepository.find({
      where: {
        userId,
      },
      select: ['namespaceId'],
      order: { createdAt: 'DESC' },
    });
    const namespaceIds = memberRecords.map((v) => v.namespaceId);
    return await this.namespaceRepository.find({
      where: {
        id: In(namespaceIds),
      },
    });
  }

  async countMembers(namespaceId: string): Promise<number> {
    return await this.namespaceMemberRepository.countBy({ namespaceId });
  }

  async getNamespaceOwnerUserId(namespaceId: string): Promise<string | null> {
    await this.getNamespace(namespaceId);
    const owner = await this.namespaceMemberRepository.findOne({
      where: {
        namespaceId,
        role: NamespaceRole.OWNER,
        deletedAt: IsNull(),
      },
      select: ['userId'],
    });
    return owner?.userId ?? null;
  }

  async getNamespaceIdsOwnedByUser(userId: string): Promise<string[]> {
    const members = await this.namespaceMemberRepository.find({
      where: { userId, role: NamespaceRole.OWNER },
      select: ['namespaceId'],
    });
    return members.map((m) => m.namespaceId);
  }

  async listNamespaceIds(offset: number, limit: number): Promise<string[]> {
    const namespaces = await this.namespaceRepository.find({
      select: ['id'],
      order: { id: 'ASC' },
      skip: offset,
      take: limit,
    });
    return namespaces.map((namespace) => namespace.id);
  }

  async getMemberUserIds(namespaceId: string): Promise<string[]> {
    const members = await this.namespaceMemberRepository.find({
      where: { namespaceId },
      select: ['userId'],
    });
    return members.map((member) => member.userId);
  }

  async listMembers(
    namespaceId: string,
    viewerUserId?: string,
  ): Promise<NamespaceMemberDto[]> {
    const members = await this.namespaceMemberRepository.find({
      where: { namespaceId },
    });
    const userIds = members.map((member) => member.userId);
    const users = await this.userService.findByIds(userIds);
    const userMap = new Map(users.map((user) => [user.id, user]));

    const teamspaceRoot = await this.getTeamspaceRoot(namespaceId);
    const permissionMap = await this.permissionsService.getUserPermissions(
      namespaceId,
      [teamspaceRoot.id],
      userIds,
    );

    const noteMap = new Map<string, string>();
    if (viewerUserId) {
      const notes = await this.namespaceMemberNoteRepository.find({
        where: {
          namespaceId,
          authorUserId: viewerUserId,
          deletedAt: IsNull(),
        },
      });
      for (const note of notes) {
        noteMap.set(note.targetUserId, note.note);
      }
    }

    const memberDtos: NamespaceMemberDto[] = [];
    for (const member of members) {
      const user = userMap.get(member.userId);
      if (!user) {
        continue;
      }
      const permission =
        permissionMap.get(member.userId) || ResourcePermission.NO_ACCESS;
      memberDtos.push({
        joinedAt: member.createdAt,
        userId: user.id,
        email: user.email,
        username: user.username,
        nickname: member.nickname ?? null,
        note: noteMap.get(member.userId) ?? null,
        role: member.role,
        permission: permission,
      });
    }
    return memberDtos;
  }

  private normalizeProfileText(
    value: string | null | undefined,
    maxLength: number,
  ): string | null | undefined {
    if (value === undefined) {
      return undefined;
    }
    if (value === null) {
      return null;
    }
    const normalized = filterEmoji(value).slice(0, maxLength).trim();
    return normalized.length > 0 ? normalized : null;
  }

  async updateMemberProfile(
    namespaceId: string,
    targetUserId: string,
    currentUserId: string,
    dto: { nickname?: string | null; note?: string | null },
  ): Promise<NamespaceMemberDto> {
    if (dto.nickname === undefined && dto.note === undefined) {
      throw new AppException(
        this.i18n.t('validation.errors.name.isNotEmpty'),
        'INVALID_PROFILE',
        HttpStatus.BAD_REQUEST,
      );
    }

    const nickname = this.normalizeProfileText(dto.nickname, 64);
    const note = this.normalizeProfileText(dto.note, 128);

    await transaction(this.dataSource.manager, async (tx) => {
      const entityManager = tx.entityManager;
      await lockMemberUser(entityManager, targetUserId);
      const currentUserMember = await entityManager.findOne(NamespaceMember, {
        where: { namespaceId, userId: currentUserId, deletedAt: IsNull() },
      });
      if (!currentUserMember) {
        throw new AppException(
          this.i18n.t('namespace.errors.notAMember'),
          'NOT_A_MEMBER',
          HttpStatus.FORBIDDEN,
        );
      }

      const targetMember = await entityManager.findOne(NamespaceMember, {
        where: { namespaceId, userId: targetUserId, deletedAt: IsNull() },
        lock: { mode: 'pessimistic_write' },
      });
      if (!targetMember) {
        throw new AppException(
          this.i18n.t('namespace.errors.memberNotFound'),
          'MEMBER_NOT_FOUND',
          HttpStatus.NOT_FOUND,
        );
      }

      if (nickname !== undefined) {
        if (targetUserId !== currentUserId) {
          throw new AppException(
            this.i18n.t('namespace.errors.insufficientPermission'),
            'INSUFFICIENT_PERMISSION',
            HttpStatus.FORBIDDEN,
          );
        }
        await entityManager.update(
          NamespaceMember,
          { id: targetMember.id, deletedAt: IsNull() },
          { nickname },
        );
      }

      if (note !== undefined) {
        const existing = await entityManager.findOne(NamespaceMemberNote, {
          where: {
            namespaceId,
            authorUserId: currentUserId,
            targetUserId,
            deletedAt: IsNull(),
          },
        });
        if (note === null) {
          if (existing) {
            await entityManager.softDelete(NamespaceMemberNote, {
              id: existing.id,
            });
          }
        } else if (existing) {
          await entityManager.update(
            NamespaceMemberNote,
            { id: existing.id },
            { note },
          );
        } else {
          await entityManager.save(
            entityManager.create(NamespaceMemberNote, {
              namespaceId,
              authorUserId: currentUserId,
              targetUserId,
              note,
            }),
          );
        }
      }
    });

    const members = await this.listMembers(namespaceId, currentUserId);
    const updated = members.find((member) => member.userId === targetUserId);
    if (!updated) {
      throw new AppException(
        this.i18n.t('namespace.errors.memberNotFound'),
        'MEMBER_NOT_FOUND',
        HttpStatus.NOT_FOUND,
      );
    }
    return updated;
  }

  async updateUserPermission(
    namespaceId: string,
    curUserId: string,
    targetUserId: string,
    permission: ResourcePermission,
  ): Promise<void> {
    // The owner must always retain full access.
    if (
      permission !== ResourcePermission.FULL_ACCESS &&
      (await this.userIsOwner(namespaceId, targetUserId))
    ) {
      throw new AppException(
        this.i18n.t('namespace.errors.ownerFullAccessRequired'),
        'OWNER_FULL_ACCESS_REQUIRED',
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }

    const { id: resourceId } = await this.getTeamspaceRoot(namespaceId);
    await this.permissionsService.updateUserPermissionWithChecks(
      namespaceId,
      resourceId,
      curUserId,
      targetUserId,
      permission,
    );
  }

  async deleteUserPermission(
    namespaceId: string,
    curUserId: string,
    targetUserId: string,
  ): Promise<void> {
    if (await this.userIsOwner(namespaceId, targetUserId)) {
      throw new AppException(
        this.i18n.t('namespace.errors.ownerFullAccessRequired'),
        'OWNER_FULL_ACCESS_REQUIRED',
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }
    const { id: resourceId } = await this.getTeamspaceRoot(namespaceId);
    await this.permissionsService.deleteUserPermissionWithChecks(
      namespaceId,
      resourceId,
      curUserId,
      targetUserId,
    );
  }

  async getMemberByUserId(namespaceId: string, userId: string) {
    return await this.namespaceMemberRepository.findOne({
      where: {
        namespaceId,
        userId,
        deletedAt: IsNull(),
      },
    });
  }

  async getMe(
    namespaceId: string,
    userId: string,
  ): Promise<MeNamespaceResponseDto> {
    const user = await this.userService.find(userId);
    const member: NamespaceMember | null = await this.getMemberByUserId(
      namespaceId,
      userId,
    );
    if (!member) {
      throw new AppException(
        this.i18n.t('namespace.errors.notAMember'),
        'NOT_A_MEMBER',
        HttpStatus.FORBIDDEN,
      );
    }
    return {
      userId,
      namespaceId,
      email: user.email,
      username: user.username,
      role: member.role,
    } as MeNamespaceResponseDto;
  }

  async deleteMember(
    namespaceId: string,
    userId: string,
    currentUserId: string,
  ) {
    await transaction(this.dataSource.manager, async (tx) => {
      const entityManager = tx.entityManager;

      await lockMemberUser(entityManager, userId);
      const isSelfRemoval = userId === currentUserId;

      const member = await entityManager.findOne(NamespaceMember, {
        where: { namespaceId, userId },
      });
      if (!member) {
        if (isSelfRemoval) {
          throw new AppException(
            this.i18n.t('namespace.errors.notAMember'),
            'NOT_A_MEMBER',
            HttpStatus.FORBIDDEN,
          );
        }
        return;
      }

      // Authorization check: only owner/admin can remove others
      if (!isSelfRemoval) {
        const isOwnerOrAdmin = await this.userIsOwnerOrAdmin(
          namespaceId,
          currentUserId,
        );
        if (!isOwnerOrAdmin) {
          throw new AppException(
            this.i18n.t('namespace.errors.userNotOwnerOrAdmin'),
            'USER_NOT_OWNER_OR_ADMIN',
            HttpStatus.FORBIDDEN,
          );
        }

        // Admins cannot remove the owner
        if (member.role === NamespaceRole.OWNER) {
          const isOwner = await this.userIsOwner(namespaceId, currentUserId);
          if (!isOwner) {
            throw new AppException(
              this.i18n.t('namespace.errors.cannotRemoveOwner'),
              'CANNOT_REMOVE_OWNER',
              HttpStatus.FORBIDDEN,
            );
          }
        }

        // Admins cannot remove other admins (only owner can)
        if (member.role === NamespaceRole.ADMIN) {
          const isOwner = await this.userIsOwner(namespaceId, currentUserId);
          if (!isOwner) {
            throw new AppException(
              this.i18n.t('namespace.errors.adminCannotRemoveAdmin'),
              'ADMIN_CANNOT_REMOVE_ADMIN',
              HttpStatus.FORBIDDEN,
            );
          }
        }
      }

      if (isSelfRemoval) {
        // Self-removal validations
        const memberCount = await entityManager.count(NamespaceMember, {
          where: { namespaceId },
        });
        if (memberCount === 1) {
          throw new AppException(
            this.i18n.t('namespace.errors.lastMemberCannotQuit'),
            'LAST_MEMBER_CANNOT_QUIT',
            HttpStatus.UNPROCESSABLE_ENTITY,
          );
        }
        if (member.role === NamespaceRole.OWNER) {
          const ownerCount = await entityManager.count(NamespaceMember, {
            where: { namespaceId, role: NamespaceRole.OWNER },
          });
          if (ownerCount === 1) {
            throw new AppException(
              this.i18n.t('namespace.errors.lastOwnerCannotQuit'),
              'LAST_OWNER_CANNOT_QUIT',
              HttpStatus.FORBIDDEN,
            );
          }
        }
      }

      await freezeMemberDisplayNames(entityManager, userId, namespaceId);

      // Run destructor to clean up user's data in this namespace
      await this.destructor(namespaceId, userId, tx);

      // Cleanup
      await this.resourcesService.deleteResource(
        userId,
        namespaceId,
        member.rootResourceId,
        tx,
      );
      await entityManager.softDelete(UserPermission, {
        namespaceId,
        userId,
      });
      await entityManager.softDelete(GroupUser, {
        namespaceId,
        userId,
      });
      await entityManager.softDelete(NamespaceMemberNote, {
        namespaceId,
        authorUserId: userId,
      });
      await entityManager.softDelete(NamespaceMemberNote, {
        namespaceId,
        targetUserId: userId,
      });
      await this.resourceContributorsService.freezeMember(
        namespaceId,
        userId,
        entityManager,
      );
      await entityManager.softDelete(NamespaceMember, {
        id: member.id,
        deletedAt: IsNull(),
      });

      // Admin removal validation
      if (!isSelfRemoval) {
        const hasOwner = await this.hasOwner(namespaceId, entityManager);
        if (!hasOwner) {
          throw new AppException(
            this.i18n.t('namespace.errors.noOwnerAfterwards'),
            'NO_OWNER_AFTERWARDS',
            HttpStatus.UNPROCESSABLE_ENTITY,
          );
        }
      }
    });
  }

  async getRoot(
    namespaceId: string,
    userId: string,
    sortOptions?: {
      private?: ResourceSortOptions;
      teamspace?: ResourceSortOptions;
    },
  ) {
    const privateRoot = await this.getPrivateRoot(userId, namespaceId);
    const privateSortOptions = hasExplicitSortOptions(sortOptions?.private)
      ? sortOptions?.private
      : await this.resourceSortPreferenceService.getSortOptions(
          userId,
          namespaceId,
          ResourceSortSpaceType.PRIVATE,
        );
    const privateChildren = await this.namespaceResourcesService.listChildren(
      namespaceId,
      privateRoot.id,
      userId,
      privateSortOptions,
    );
    const teamspaceRoot = await this.getTeamspaceRoot(namespaceId);
    const teamspaceSortOptions = hasExplicitSortOptions(sortOptions?.teamspace)
      ? sortOptions?.teamspace
      : await this.resourceSortPreferenceService.getSortOptions(
          userId,
          namespaceId,
          ResourceSortSpaceType.TEAMSPACE,
        );
    const teamspaceChildren = await this.namespaceResourcesService.listChildren(
      namespaceId,
      teamspaceRoot.id,
      userId,
      teamspaceSortOptions,
    );
    const spaces: any = {
      private: { ...privateRoot, parentId: '0', children: privateChildren },
    };
    const memberCount = await this.namespaceMemberRepository.countBy({
      namespaceId,
    });
    if (memberCount > 1 || teamspaceChildren.length > 0) {
      spaces.teamspace = {
        ...teamspaceRoot,
        parentId: '0',
        children: teamspaceChildren,
      };
    }
    return spaces;
  }

  async userIsOwner(namespaceId: string, userId: string): Promise<boolean> {
    const user = await this.namespaceMemberRepository.findOne({
      where: {
        namespaceId,
        userId,
        deletedAt: IsNull(),
      },
    });
    if (!user) {
      return false;
    }
    return user.role === NamespaceRole.OWNER;
  }

  async userIsOwnerOrAdmin(
    namespaceId: string,
    userId: string,
  ): Promise<boolean> {
    const member = await this.namespaceMemberRepository.findOne({
      where: {
        namespaceId,
        userId,
        deletedAt: IsNull(),
      },
    });
    if (!member) {
      return false;
    }
    return (
      member.role === NamespaceRole.OWNER || member.role === NamespaceRole.ADMIN
    );
  }

  async transferOwnership(
    namespaceId: string,
    currentOwnerId: string,
    newOwnerId: string,
  ) {
    await this.dataSource.transaction(async (manager) => {
      // Verify current user is owner
      const currentOwner = await manager.findOne(NamespaceMember, {
        where: { namespaceId, userId: currentOwnerId, deletedAt: IsNull() },
      });
      if (!currentOwner || currentOwner.role !== NamespaceRole.OWNER) {
        throw new AppException(
          this.i18n.t('namespace.errors.userNotOwner'),
          'USER_NOT_OWNER',
          HttpStatus.FORBIDDEN,
        );
      }

      // Verify target is a member
      const newOwner = await manager.findOne(NamespaceMember, {
        where: { namespaceId, userId: newOwnerId, deletedAt: IsNull() },
      });
      if (!newOwner) {
        throw new AppException(
          this.i18n.t('namespace.errors.targetNotMember'),
          'TARGET_NOT_MEMBER',
          HttpStatus.UNPROCESSABLE_ENTITY,
        );
      }

      // Transfer: new owner becomes OWNER, old owner becomes ADMIN
      await manager.update(
        NamespaceMember,
        { namespaceId, userId: newOwnerId },
        { role: NamespaceRole.OWNER },
      );
      await manager.update(
        NamespaceMember,
        { namespaceId, userId: currentOwnerId },
        { role: NamespaceRole.ADMIN },
      );
    });
  }
}
