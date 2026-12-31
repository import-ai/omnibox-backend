import { HttpStatus, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { I18nService } from 'nestjs-i18n';
import { AppException } from 'omniboxd/common/exceptions/app.exception';
import { Group } from 'omniboxd/groups/entities/group.entity';
import { GroupUser } from 'omniboxd/groups/entities/group-user.entity';
import {
  NamespaceMember,
  NamespaceRole,
  ROLE_LEVEL,
} from 'omniboxd/namespaces/entities/namespace-member.entity';
import { ResourceMetaDto } from 'omniboxd/resources/dto/resource-meta.dto';
import { Resource } from 'omniboxd/resources/entities/resource.entity';
import { ResourcesService } from 'omniboxd/resources/resources.service';
import { User } from 'omniboxd/user/entities/user.entity';
import { UserService } from 'omniboxd/user/user.service';
import { DataSource, EntityManager, In, IsNull, Repository } from 'typeorm';

import {
  GroupPermissionDto,
  ListRespDto,
  UserPermissionDto,
} from './dto/list-resp.dto';
import { PermissionDto } from './dto/permission.dto';
import { GroupPermission } from './entities/group-permission.entity';
import { UserPermission } from './entities/user-permission.entity';
import {
  comparePermission,
  maxPermissions,
  ResourcePermission,
} from './resource-permission.enum';

/**
 * Written as `EXISTS` rather than `SELECT DISTINCT parent_id` over the matching
 * children: both return the same parents, but only the semi-join is free to
 * stop at the first match instead of reading every child.
 */
const PARENTS_WITH_INHERITING_CHILD_SQL = `
  WITH requested_parents AS (
    SELECT UNNEST($3::text[]) AS id
  ),
  user_groups AS (
    SELECT group_id
    FROM group_users
    WHERE namespace_id = $1
      AND user_id = $2
      AND deleted_at IS NULL
  )
  SELECT requested_parents.id AS "parentId"
  FROM requested_parents
  WHERE EXISTS (
    SELECT 1
    FROM resources
    WHERE resources.namespace_id = $1
      AND resources.parent_id = requested_parents.id
      AND resources.deleted_at IS NULL
      AND resources.global_permission IS NULL
      AND NOT EXISTS (
        SELECT 1
        FROM user_permissions
        WHERE user_permissions.namespace_id = $1
          AND user_permissions.resource_id = resources.id
          AND user_permissions.user_id = $2
          AND user_permissions.deleted_at IS NULL
      )
      AND NOT EXISTS (
        SELECT 1
        FROM group_permissions
        INNER JOIN user_groups
          ON user_groups.group_id = group_permissions.group_id
        WHERE group_permissions.namespace_id = $1
          AND group_permissions.resource_id = resources.id
          AND group_permissions.deleted_at IS NULL
      )
  )
`;

@Injectable()
export class PermissionsService {
  constructor(
    @InjectRepository(UserPermission)
    private readonly userPermiRepo: Repository<UserPermission>,
    @InjectRepository(GroupPermission)
    private readonly groupPermiRepo: Repository<GroupPermission>,
    @InjectRepository(GroupUser)
    private readonly groupUserRepository: Repository<GroupUser>,
    @InjectRepository(Resource)
    private readonly resourceRepository: Repository<Resource>,
    @InjectRepository(Group)
    private readonly groupRepository: Repository<Group>,
    @InjectRepository(NamespaceMember)
    private readonly namespaceMembersRepository: Repository<NamespaceMember>,
    private readonly dataSource: DataSource,
    private readonly userService: UserService,
    private readonly resourcesService: ResourcesService,
    private readonly i18n: I18nService,
  ) {}

  async getGroupPermissions(
    namespaceId: string,
    parentResourceIds: string[],
    groupIds?: string[],
    entityManager?: EntityManager,
  ): Promise<Map<string, ResourcePermission>> {
    const groupPermiRepo = entityManager
      ? entityManager.getRepository(GroupPermission)
      : this.groupPermiRepo;
    const permissions = await groupPermiRepo.find({
      where: {
        namespaceId,
        resourceId: In(parentResourceIds),
        groupId: groupIds ? In(groupIds) : undefined,
      },
    });

    // resourceId -> GroupPermission[]
    const permissionMap: Map<string, GroupPermission[]> = new Map();
    for (const permission of permissions) {
      const resourceId = permission.resourceId;
      if (!permissionMap.has(resourceId)) {
        permissionMap.set(resourceId, []);
      }
      permissionMap.get(resourceId)!.push(permission);
    }

    // groupId -> Permission
    const groupPermissionMap: Map<string, ResourcePermission> = new Map();
    for (const resourceId of parentResourceIds) {
      for (const permission of permissionMap.get(resourceId) || []) {
        const groupId = permission.groupId;
        if (!groupPermissionMap.has(groupId)) {
          groupPermissionMap.set(groupId, permission.permission);
        }
      }
    }
    return groupPermissionMap;
  }

  async getUserPermissions(
    namespaceId: string,
    parentResourceIds: string[],
    userIds?: string[],
    entityManager?: EntityManager,
  ): Promise<Map<string, ResourcePermission>> {
    const userPermiRepo = entityManager
      ? entityManager.getRepository(UserPermission)
      : this.userPermiRepo;
    const permissions = await userPermiRepo.find({
      where: {
        namespaceId,
        resourceId: In(parentResourceIds),
        userId: userIds ? In(userIds) : undefined,
      },
    });

    // resourceId -> UserPermission[]
    const permissionMap: Map<string, UserPermission[]> = new Map();
    for (const permission of permissions) {
      const resourceId = permission.resourceId;
      if (!permissionMap.has(resourceId)) {
        permissionMap.set(resourceId, []);
      }
      permissionMap.get(resourceId)!.push(permission);
    }

    // userId -> Permission
    const userPermissionMap: Map<string, ResourcePermission> = new Map();
    for (const resourceId of parentResourceIds) {
      for (const permission of permissionMap.get(resourceId) || []) {
        const userId = permission.userId;
        if (!userPermissionMap.has(userId)) {
          userPermissionMap.set(userId, permission.permission);
        }
      }
    }
    return userPermissionMap;
  }

  async getCurrentPermission(
    namespaceId: string,
    resources: ResourceMetaDto[],
    userId: string,
    entityManager?: EntityManager,
  ): Promise<ResourcePermission> {
    const groupUserRepository = entityManager
      ? entityManager.getRepository(GroupUser)
      : this.groupUserRepository;
    const groups = await groupUserRepository.find({
      where: {
        namespaceId,
        userId,
      },
    });
    const groupIds = groups.map((group) => group.groupId);
    const resourceIds = resources.map((resource) => resource.id);

    const globalPermission = getGlobalPermission(resources);
    const userPermissionMap = await this.getUserPermissions(
      namespaceId,
      resourceIds,
      [userId],
      entityManager,
    );
    const userPermission = userPermissionMap.get(userId);
    if (userPermission === ResourcePermission.NO_ACCESS) {
      return ResourcePermission.NO_ACCESS;
    }
    const groupPermissionMap = await this.getGroupPermissions(
      namespaceId,
      resourceIds,
      groupIds,
      entityManager,
    );
    const curPermission = maxPermissions([
      globalPermission,
      userPermissionMap.get(userId) || null,
      ...groupPermissionMap.values(),
    ]);
    return curPermission || ResourcePermission.NO_ACCESS;
  }

  /**
   * Get the current permissions for each specified resource.
   * For each non-root resource specified, it's required that all its parents are also specified.
   */
  async getCurrentPermissions(
    userId: string,
    namespaceId: string,
    resources: ResourceMetaDto[],
    entityManager?: EntityManager,
  ): Promise<Map<string, ResourcePermission>> {
    if (!entityManager) {
      return await this.dataSource.transaction((entityManager) =>
        this.getCurrentPermissions(
          userId,
          namespaceId,
          resources,
          entityManager,
        ),
      );
    }

    const groups = await entityManager.find(GroupUser, {
      where: {
        namespaceId,
        userId,
      },
    });
    const groupIds = groups.map((group) => group.groupId);
    const resourceIds = resources.map((resource) => resource.id);

    const [groupPermissions, userPermissions] = await Promise.all([
      groupIds.length > 0
        ? entityManager.find(GroupPermission, {
            where: {
              namespaceId,
              groupId: In(groupIds),
              resourceId: In(resourceIds),
            },
          })
        : Promise.resolve([]),
      entityManager.find(UserPermission, {
        where: {
          namespaceId,
          userId,
          resourceId: In(resourceIds),
        },
      }),
    ]);

    // resourceId + groupId -> GroupPermission
    const groupPermissionKeyMap: Map<string, GroupPermission> = new Map();
    for (const permission of groupPermissions) {
      groupPermissionKeyMap.set(
        `${permission.resourceId}||${permission.groupId}`,
        permission,
      );
    }
    // resourceId -> UserPermission
    const userPermissionMap: Map<string, UserPermission> = new Map();
    for (const permission of userPermissions) {
      userPermissionMap.set(permission.resourceId, permission);
    }
    // resourceId -> ResourceMetaDto
    const resourceMap: Map<string, ResourceMetaDto> = new Map();
    for (const resource of resources) {
      resourceMap.set(resource.id, resource);
    }

    const calcUserPermission = (resource: ResourceMetaDto) => {
      while (true) {
        const userPermission = userPermissionMap.get(resource.id);
        if (userPermission) {
          return userPermission.permission;
        }
        if (!resource.parentId) {
          return null;
        }
        const parent = resourceMap.get(resource.parentId);
        if (!parent) {
          return null;
        }
        resource = parent;
      }
    };

    const calcGroupPermission = (
      resource: ResourceMetaDto,
      groupId: string,
    ) => {
      while (true) {
        const groupPermission = groupPermissionKeyMap.get(
          `${resource.id}||${groupId}`,
        );
        if (groupPermission) {
          return groupPermission.permission;
        }
        if (!resource.parentId) {
          return null;
        }
        const parent = resourceMap.get(resource.parentId);
        if (!parent) {
          return null;
        }
        resource = parent;
      }
    };

    const calcGlobalPermission = (resource: ResourceMetaDto) => {
      while (true) {
        if (resource.globalPermission) {
          return resource.globalPermission;
        }
        if (!resource.parentId) {
          return null;
        }
        const parent = resourceMap.get(resource.parentId);
        if (!parent) {
          return null;
        }
        resource = parent;
      }
    };

    const permissions: Map<string, ResourcePermission> = new Map();
    for (let i = 0; i < resources.length; i++) {
      const resource = resources[i];
      const userPermission = calcUserPermission(resource);
      const groupPermissions = groupIds.map((groupId) =>
        calcGroupPermission(resource, groupId),
      );
      const globalPermission = calcGlobalPermission(resource);
      const permission =
        userPermission === ResourcePermission.NO_ACCESS
          ? ResourcePermission.NO_ACCESS
          : maxPermissions([
              globalPermission,
              userPermission,
              ...groupPermissions,
            ]);
      permissions.set(resource.id, permission || ResourcePermission.NO_ACCESS);
    }
    return permissions;
  }

  /**
   * Whether each parent has at least one visible child, for the expand arrow in
   * the resource tree.
   *
   * Callers guarantee every parent is itself visible, and pass the chain above
   * them as `ancestors`. That is what makes the first query decisive: a child
   * carrying no rule of its own inherits every channel from its parent
   * unchanged, so it resolves to whatever the parent resolves to.
   */
  async batchGetHasChildren(
    namespaceId: string,
    userId: string,
    parents: ResourceMetaDto[],
    ancestors: ResourceMetaDto[],
    entityManager?: EntityManager,
  ): Promise<Map<string, boolean>> {
    const result = new Map(parents.map((parent) => [parent.id, false]));
    if (parents.length === 0) {
      return result;
    }

    const manager = entityManager ?? this.dataSource.manager;

    const settled: { parentId: string }[] = await manager.query(
      PARENTS_WITH_INHERITING_CHILD_SQL,
      [namespaceId, userId, parents.map((parent) => parent.id)],
    );
    for (const row of settled) {
      result.set(row.parentId, true);
    }

    // Overrides are the exception, so a parent reaching this point holds few
    // children, or none at all, and can be resolved directly.
    const remainingParents = parents.filter((parent) => !result.get(parent.id));
    if (remainingParents.length === 0) {
      return result;
    }

    const children = await this.resourcesService.getChildren(
      namespaceId,
      remainingParents.map((parent) => parent.id),
      {},
      manager,
    );
    if (children.length === 0) {
      return result;
    }

    const permissions = await this.getCurrentPermissions(
      userId,
      namespaceId,
      [
        ...ancestors,
        ...parents,
        ...children.map((child) => ResourceMetaDto.fromEntity(child)),
      ],
      manager,
    );
    for (const child of children) {
      const permission = permissions.get(child.id);
      if (
        child.parentId &&
        permission &&
        comparePermission(permission, ResourcePermission.CAN_VIEW) >= 0
      ) {
        result.set(child.parentId, true);
      }
    }
    return result;
  }

  async updateGlobalPermission(
    namespaceId: string,
    resourceId: string,
    permission: PermissionDto,
  ) {
    await this.resourceRepository.update(
      { namespaceId, id: resourceId },
      { globalPermission: permission.permission },
    );
  }

  async updateGroupPermission(
    namespaceId: string,
    resourceId: string,
    groupId: string,
    permission: ResourcePermission,
  ): Promise<void> {
    const result = await this.groupPermiRepo.update(
      { namespaceId, resourceId, groupId, deletedAt: IsNull() },
      { permission: permission },
    );
    if (result.affected === 0) {
      const groupPermission = this.groupPermiRepo.create({
        namespaceId,
        resourceId,
        groupId,
        permission: permission,
      });
      await this.groupPermiRepo.save(groupPermission);
    }
  }

  async updateUserPermission(
    namespaceId: string,
    resourceId: string,
    userId: string,
    permission: ResourcePermission,
    manager: EntityManager = this.dataSource.manager,
  ) {
    const repo = manager.getRepository(UserPermission);
    const result = await repo.update(
      { namespaceId, resourceId, userId, deletedAt: IsNull() },
      { permission: permission },
    );
    if (result.affected === 0) {
      const userPermission = repo.create({
        namespaceId,
        resourceId,
        userId,
        permission: permission,
      });
      await repo.save(userPermission);
    }
  }

  async deleteGroupPermission(
    namespaceId: string,
    resourceId: string,
    groupId: string,
  ) {
    await this.groupPermiRepo.delete({
      namespaceId,
      resourceId,
      groupId,
    });
  }

  async deleteUserPermission(
    namespaceId: string,
    resourceId: string,
    userId: string,
  ) {
    await this.userPermiRepo.delete({
      namespaceId,
      resourceId,
      userId,
    });
  }

  async listPermissions(
    namespaceId: string,
    resourceId: string,
    userId: string,
    entityManager?: EntityManager,
  ): Promise<ListRespDto> {
    // Get resources
    const resources = await this.resourcesService.getParentResourcesOrFail(
      namespaceId,
      resourceId,
      entityManager,
    );
    if (resources.length === 0 || resources[resources.length - 1].parentId) {
      // Parent resource has been deleted
      const message = this.i18n.t('resource.errors.resourceNotFound');
      throw new AppException(
        message,
        'RESOURCE_NOT_FOUND',
        HttpStatus.NOT_FOUND,
      );
    }
    const resourceIds = resources.map((resource) => resource.id);

    // Get permissions
    const globalPermission = getGlobalPermission(resources);
    const userPermissionMap = await this.getUserPermissions(
      namespaceId,
      resourceIds,
      undefined,
      entityManager,
    );
    const groupPermissionMap = await this.getGroupPermissions(
      namespaceId,
      resourceIds,
      undefined,
      entityManager,
    );

    // Get user information
    const userIds = Array.from(userPermissionMap.keys());
    const users = await this.userService.findByIds(userIds);
    const userMap = new Map<string, User>(users.map((user) => [user.id, user]));

    // Get namespace member roles for all users with permissions
    const namespaceMembersRepo = entityManager
      ? entityManager.getRepository(NamespaceMember)
      : this.namespaceMembersRepository;
    const namespaceMembers = await namespaceMembersRepo.find({
      where: { namespaceId, userId: In([...userIds, userId]) },
    });
    const memberRoleMap = new Map<string, NamespaceRole>(
      namespaceMembers.map((m) => [m.userId, m.role]),
    );

    // Get current user's permission on the resource
    const currentPermission = await this.getCurrentPermission(
      namespaceId,
      resources,
      userId,
      entityManager,
    );
    const currentRole = memberRoleMap.get(userId) || NamespaceRole.MEMBER;

    // Get group information
    const groupIds = Array.from(groupPermissionMap.keys());
    const groups = await this.groupRepository.find({
      where: { namespaceId, id: In(groupIds) },
      select: ['id', 'title'],
    });
    const groupMap = new Map<string, Group>(
      groups.map((group) => [group.id, group]),
    );

    // Prepare response
    const userPermissions: UserPermissionDto[] = [];
    for (const [permUserId, permission] of userPermissionMap) {
      const user = userMap.get(permUserId);
      if (user) {
        const role = memberRoleMap.get(permUserId);
        userPermissions.push(UserPermissionDto.new(user, permission, role));
      }
    }
    const groupPermissions: GroupPermissionDto[] = [];
    for (const [groupId, permission] of groupPermissionMap) {
      const group = groupMap.get(groupId);
      if (group) {
        groupPermissions.push(GroupPermissionDto.new(group, permission));
      }
    }
    userPermissions.sort((a, b) => {
      // Current user first
      if (a.user.id == userId) {
        return -1;
      }
      if (b.user.id == userId) {
        return 1;
      }
      if (a.user.email && b.user.email) {
        // Sort by email if both have email
        return a.user.email.localeCompare(b.user.email);
      }
      return 0;
    });
    return {
      globalPermission: globalPermission || ResourcePermission.NO_ACCESS,
      users: userPermissions,
      groups: groupPermissions,
      currentPermission,
      currentRole,
    };
  }

  async userHasPermission(
    namespaceId: string,
    resourceId: string,
    userId: string,
    requiredPermission: ResourcePermission = ResourcePermission.CAN_VIEW,
    resources?: ResourceMetaDto[],
    entityManager?: EntityManager,
  ) {
    // Check if the user is a member of the namespace
    const namespaceMembersRepository = entityManager
      ? entityManager.getRepository(NamespaceMember)
      : this.namespaceMembersRepository;
    const count = await namespaceMembersRepository.count({
      where: { namespaceId, userId },
    });
    if (count == 0) {
      return false;
    }
    if (!resources) {
      resources = await this.resourcesService.getParentResourcesOrFail(
        namespaceId,
        resourceId,
        entityManager,
      );
    }
    if (resources.length === 0 || resources[resources.length - 1].parentId) {
      // Parent resource has been deleted
      return false;
    }
    const permission = await this.getCurrentPermission(
      namespaceId,
      resources,
      userId,
      entityManager,
    );
    return comparePermission(permission, requiredPermission) >= 0;
  }

  async userHasPermissionOrFail(
    namespaceId: string,
    resourceId: string,
    userId: string,
    permission: ResourcePermission = ResourcePermission.CAN_VIEW,
    entityManager?: EntityManager,
  ) {
    const hasPermission = await this.userHasPermission(
      namespaceId,
      resourceId,
      userId,
      permission,
      undefined,
      entityManager,
    );
    if (!hasPermission) {
      const message = this.i18n.t('auth.errors.notAuthorized');
      throw new AppException(message, 'NOT_AUTHORIZED', HttpStatus.FORBIDDEN);
    }
  }

  /**
   * Filter resources by permission.
   * For each non-root resource specified, it's required that all its parents are also specified.
   */
  async filterResourcesByPermission(
    userId: string,
    namespaceId: string,
    resources: ResourceMetaDto[],
    requiredPermission: ResourcePermission = ResourcePermission.CAN_VIEW,
    entityManager?: EntityManager,
  ): Promise<ResourceMetaDto[]> {
    const permissions = await this.getCurrentPermissions(
      userId,
      namespaceId,
      resources,
      entityManager,
    );
    return resources.filter((res) => {
      const permission = permissions.get(res.id);
      return (
        permission && comparePermission(permission, requiredPermission) >= 0
      );
    });
  }

  async userInNamespace(
    userId: string,
    namespaceId: string,
    entityManager?: EntityManager,
  ): Promise<boolean> {
    const namespaceMembersRepository = entityManager
      ? entityManager.getRepository(NamespaceMember)
      : this.namespaceMembersRepository;
    const count = await namespaceMembersRepository.count({
      where: { namespaceId, userId },
    });
    return count > 0;
  }

  async getMemberRole(
    namespaceId: string,
    userId: string,
  ): Promise<NamespaceRole | null> {
    const member = await this.namespaceMembersRepository.findOne({
      where: { namespaceId, userId, deletedAt: IsNull() },
      select: ['role'],
    });
    return member?.role ?? null;
  }

  /**
   * Check if a group exists in the namespace
   */
  async groupExistsInNamespace(
    groupId: string,
    namespaceId: string,
  ): Promise<boolean> {
    const count = await this.groupRepository.count({
      where: { id: groupId, namespaceId },
    });
    return count > 0;
  }

  /**
   * Ensure the resource is not a namespace root resource. Root permissions are
   * managed through the namespace-level permission API so the owner protections
   * cannot be bypassed.
   */
  async assertResourceNotRoot(
    namespaceId: string,
    resourceId: string,
  ): Promise<void> {
    const resource = await this.resourcesService.getResourceMetaOrFail(
      namespaceId,
      resourceId,
    );
    if (!resource.parentId) {
      const message = this.i18n.t('resource.errors.cannotModifyRootPermission');
      throw new AppException(
        message,
        'CANNOT_MODIFY_ROOT_PERMISSION',
        HttpStatus.BAD_REQUEST,
      );
    }
  }

  async updateUserPermissionWithChecks(
    namespaceId: string,
    resourceId: string,
    curUserId: string,
    targetUserId: string,
    permission: ResourcePermission,
  ): Promise<void> {
    const hasPermission = await this.userHasPermission(
      namespaceId,
      resourceId,
      curUserId,
      ResourcePermission.FULL_ACCESS,
    );
    if (!hasPermission) {
      const message = this.i18n.t('auth.errors.notAuthorized');
      throw new AppException(message, 'NOT_AUTHORIZED', HttpStatus.FORBIDDEN);
    }
    const userExists = await this.userExists(targetUserId);
    if (!userExists) {
      const message = this.i18n.t('user.errors.userNotFound');
      throw new AppException(message, 'USER_NOT_FOUND', HttpStatus.NOT_FOUND);
    }
    const canModify = await this.canModifyUserPermission(
      namespaceId,
      curUserId,
      targetUserId,
    );
    if (!canModify) {
      const message = this.i18n.t('auth.errors.notAuthorized');
      throw new AppException(message, 'NOT_AUTHORIZED', HttpStatus.FORBIDDEN);
    }

    await this.updateUserPermission(
      namespaceId,
      resourceId,
      targetUserId,
      permission,
    );
  }

  async deleteUserPermissionWithChecks(
    namespaceId: string,
    resourceId: string,
    curUserId: string,
    targetUserId: string,
  ): Promise<void> {
    const hasPermission = await this.userHasPermission(
      namespaceId,
      resourceId,
      curUserId,
      ResourcePermission.FULL_ACCESS,
    );
    if (!hasPermission) {
      const message = this.i18n.t('auth.errors.notAuthorized');
      throw new AppException(message, 'NOT_AUTHORIZED', HttpStatus.FORBIDDEN);
    }
    const canModify = await this.canModifyUserPermission(
      namespaceId,
      curUserId,
      targetUserId,
    );
    if (!canModify) {
      const message = this.i18n.t('auth.errors.notAuthorized');
      throw new AppException(message, 'NOT_AUTHORIZED', HttpStatus.FORBIDDEN);
    }
    await this.deleteUserPermission(namespaceId, resourceId, targetUserId);
  }

  /**
   * Deny a user on this resource without changing permissions inherited from
   * the namespace or an ancestor resource.
   */
  async denyUserPermissionWithChecks(
    namespaceId: string,
    resourceId: string,
    curUserId: string,
    targetUserId: string,
  ): Promise<void> {
    if (curUserId === targetUserId) {
      const message = this.i18n.t('auth.errors.notAuthorized');
      throw new AppException(message, 'NOT_AUTHORIZED', HttpStatus.FORBIDDEN);
    }
    await this.updateUserPermissionWithChecks(
      namespaceId,
      resourceId,
      curUserId,
      targetUserId,
      ResourcePermission.NO_ACCESS,
    );
  }

  /**
   * Check if a user exists (regardless of namespace membership)
   */
  async userExists(userId: string): Promise<boolean> {
    try {
      const users = await this.userService.findByIds([userId]);
      return users.length > 0;
    } catch {
      // Invalid ID format (not a UUID) - user doesn't exist
      return false;
    }
  }

  /**
   * Check if the current user can modify the target user's permission.
   * Role hierarchy: Owner > Admin > Member
   * - Owner can modify anyone
   * - Admin can only modify members
   * - Member cannot modify anyone
   */
  async canModifyUserPermission(
    namespaceId: string,
    currentUserId: string,
    targetUserId: string,
  ): Promise<boolean> {
    const [currentMember, targetMember] = await Promise.all([
      this.namespaceMembersRepository.findOne({
        where: { namespaceId, userId: currentUserId },
      }),
      this.namespaceMembersRepository.findOne({
        where: { namespaceId, userId: targetUserId },
      }),
    ]);

    if (!currentMember) {
      return false;
    }

    // If target user is not in the namespace, allow (they might be being added)
    if (!targetMember) {
      // Only owner and admin can add new users
      return currentMember.role !== NamespaceRole.MEMBER;
    }

    const currentRoleLevel = ROLE_LEVEL[currentMember.role];
    const targetRoleLevel = ROLE_LEVEL[targetMember.role];

    // Owner (level 0) can modify anyone
    if (currentMember.role === NamespaceRole.OWNER) {
      return true;
    }

    // Admin (level 1) can only modify members (level 2)
    // Member (level 2) cannot modify anyone
    // Current user must have a strictly lower level (higher rank) than target
    return currentRoleLevel < targetRoleLevel;
  }

  /**
   * Group permissions can only be managed by namespace owners/admins who have
   * full access to the resource being changed.
   */
  async canManageGroupPermission(
    namespaceId: string,
    resourceId: string,
    userId: string,
  ): Promise<boolean> {
    const [hasPermission, member] = await Promise.all([
      this.userHasPermission(
        namespaceId,
        resourceId,
        userId,
        ResourcePermission.FULL_ACCESS,
      ),
      this.namespaceMembersRepository.findOne({
        where: { namespaceId, userId, deletedAt: IsNull() },
      }),
    ]);

    return (
      hasPermission &&
      !!member &&
      (member.role === NamespaceRole.OWNER ||
        member.role === NamespaceRole.ADMIN)
    );
  }
}

function getGlobalPermission(
  parentResources: ResourceMetaDto[],
): ResourcePermission | null {
  for (const resource of parentResources) {
    if (resource.globalPermission) {
      return resource.globalPermission;
    }
  }
  return null;
}
