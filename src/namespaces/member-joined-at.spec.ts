import { GroupsController } from 'omniboxd/groups/groups.controller';
import { GroupsService } from 'omniboxd/groups/groups.service';
import { transformKeysToSnakeCase } from 'omniboxd/interceptor/utils';

import { NamespacesService } from './namespaces.service';

it('exposes the membership time for each list independently of account creation', async () => {
  const user = { id: 'u', username: 'U', createdAt: new Date('2025-01-01') };
  const membership = {
    userId: user.id,
    role: 'admin',
    createdAt: new Date('2026-01-01'),
  };
  const groupEntry = { userId: user.id, createdAt: new Date('2026-02-01') };
  const namespaceService: NamespacesService = Object.assign(
    Object.create(NamespacesService.prototype),
    {
      namespaceMemberRepository: {
        find: jest.fn().mockResolvedValue([membership]),
      },
      userService: { findByIds: jest.fn().mockResolvedValue([user]) },
      getTeamspaceRoot: jest.fn().mockResolvedValue({ id: 'root' }),
      permissionsService: {
        getUserPermissions: jest.fn().mockResolvedValue(new Map()),
      },
      getMemberByUserId: jest.fn().mockResolvedValue(membership),
    },
  );
  const groups: GroupsService = Object.assign(
    Object.create(GroupsService.prototype),
    {
      groupUserRepository: { find: jest.fn().mockResolvedValue([groupEntry]) },
      namespaceService,
      UserService: { find: jest.fn().mockResolvedValue(user) },
    },
  );
  const members = await namespaceService.listMembers('space');
  const users = await new GroupsController(groups).listGroupUsers(
    'space',
    'group',
  );
  expect(transformKeysToSnakeCase(members)).toMatchObject([
    { user_id: 'u', joined_at: '2026-01-01T00:00:00.000Z' },
  ]);
  expect(transformKeysToSnakeCase(users)).toMatchObject([
    { id: 'u', role: 'admin', joined_at: '2026-02-01T00:00:00.000Z' },
  ]);
});
