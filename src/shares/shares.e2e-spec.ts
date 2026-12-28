import { HttpStatus } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ResourcePermission } from 'omniboxd/permissions/resource-permission.enum';
import { ResourceType } from 'omniboxd/resources/entities/resource.entity';
import { Share } from 'omniboxd/shares/entities/share.entity';
import { ShareAccessTokenService } from 'omniboxd/shares/share-access-token.service';
import { TestClient } from 'test/test-client';
import { Repository } from 'typeorm';

describe('SharesController (e2e)', () => {
  let client: TestClient;
  let otherClient: TestClient;
  let noAccessClient: TestClient;
  let viewerClient: TestClient;
  let editorClient: TestClient;

  const invite = async (
    invitee: TestClient,
    permission: ResourcePermission,
  ) => {
    const invitation = await client
      .post(`/api/v1/namespaces/${client.namespace.id}/invitations`)
      .send({ namespaceRole: 'member', rootPermission: permission })
      .expect(HttpStatus.CREATED);
    await invitee
      .post(
        `/api/v1/namespaces/${client.namespace.id}/invitations/${invitation.body.id}/accept`,
      )
      .expect(HttpStatus.CREATED);
    await client
      .delete(
        `/api/v1/namespaces/${client.namespace.id}/invitations/${invitation.body.id}`,
      )
      .expect(HttpStatus.OK);
  };

  beforeAll(async () => {
    client = await TestClient.create();
    otherClient = await TestClient.create();
    noAccessClient = await TestClient.create();
    viewerClient = await TestClient.create();
    editorClient = await TestClient.create();

    await invite(noAccessClient, ResourcePermission.NO_ACCESS);
    await invite(viewerClient, ResourcePermission.CAN_VIEW);
    await invite(editorClient, ResourcePermission.CAN_EDIT);
  });

  afterAll(async () => {
    await editorClient?.close();
    await viewerClient?.close();
    await noAccessClient?.close();
    await otherClient?.close();
    await client?.close();
  });

  it('update and get share info', async () => {
    const password = 'test-password';
    let res = await client
      .patch(
        `/api/v1/namespaces/${client.namespace.id}/resources/${client.namespace.root_resource_id}/share`,
      )
      .send({
        enabled: true,
        password,
      });
    expect(res.status).toBe(200);

    res = await client.get(
      `/api/v1/namespaces/${client.namespace.id}/resources/${client.namespace.root_resource_id}/share`,
    );
    expect(res.status).toBe(200);
    expect(res.body.namespace_id).toBe(client.namespace.id);
    expect(res.body.resource_id).toBe(client.namespace.root_resource_id);
    expect(res.body.enabled).toBe(true);
    expect(res.body.password_enabled).toBe(true);
  });

  it('rejects cross-namespace and under-privileged access to GET/PATCH share', async () => {
    const privateRoot = (
      await client
        .get(`/api/v1/namespaces/${client.namespace.id}/private`)
        .expect(HttpStatus.OK)
    ).body;
    const privateDoc = (
      await client
        .post(`/api/v1/namespaces/${client.namespace.id}/resources`)
        .send({
          name: 'Secret Doc',
          resourceType: ResourceType.DOC,
          parentId: privateRoot.id,
          content: 'top secret content',
        })
        .expect(HttpStatus.CREATED)
    ).body;
    const teamDoc = (
      await client
        .post(`/api/v1/namespaces/${client.namespace.id}/resources`)
        .send({
          name: 'Team Doc',
          resourceType: ResourceType.DOC,
          parentId: client.namespace.root_resource_id,
          content: 'team doc content',
        })
        .expect(HttpStatus.CREATED)
    ).body;

    const privateShareUrl = `/api/v1/namespaces/${client.namespace.id}/resources/${privateDoc.id}/share`;
    const teamShareUrl = `/api/v1/namespaces/${client.namespace.id}/resources/${teamDoc.id}/share`;
    const shareRepo = client.app.get<Repository<Share>>(
      getRepositoryToken(Share),
    );

    // Cross-namespace attacker cannot read or enable share on privateDoc
    const crossGet = await otherClient
      .get(privateShareUrl)
      .expect(HttpStatus.FORBIDDEN);
    expect(crossGet.body.code).toBe('not_authorized');
    const crossPatch = await otherClient
      .patch(privateShareUrl)
      .send({ enabled: true })
      .expect(HttpStatus.FORBIDDEN);
    expect(crossPatch.body.code).toBe('not_authorized');
    expect(
      await shareRepo.findOne({ where: { resourceId: privateDoc.id } }),
    ).toBeNull();

    // Enable share on teamDoc as owner (FULL_ACCESS) to verify non-FULL_ACCESS
    // members cannot read share.id or mutate the share config
    const ownerShare = (
      await client
        .patch(teamShareUrl)
        .send({ enabled: true })
        .expect(HttpStatus.OK)
    ).body;
    expect(ownerShare.id).toBeTruthy();

    for (const member of [noAccessClient, viewerClient, editorClient]) {
      const getRes = await member
        .get(teamShareUrl)
        .expect(HttpStatus.FORBIDDEN);
      expect(getRes.body.code).toBe('not_authorized');
      expect(getRes.body.id).toBeUndefined();

      const patchRes = await member
        .patch(teamShareUrl)
        .send({ enabled: false })
        .expect(HttpStatus.FORBIDDEN);
      expect(patchRes.body.code).toBe('not_authorized');
    }

    // Anonymous access still works for the owner-enabled share until owner disables it
    await client
      .request()
      .get(`/api/v1/shares/${ownerShare.id}`)
      .expect(HttpStatus.OK);
    await client
      .patch(teamShareUrl)
      .send({ enabled: false })
      .expect(HttpStatus.OK);
    await client
      .request()
      .get(`/api/v1/shares/${ownerShare.id}`)
      .expect(HttpStatus.NOT_FOUND);

    // Member probing a cross-namespace or missing resource id under own namespace gets 404
    const probeUrl = `/api/v1/namespaces/${otherClient.namespace.id}/resources/${privateDoc.id}/share`;
    const probeGet = await otherClient
      .get(probeUrl)
      .expect(HttpStatus.NOT_FOUND);
    expect(probeGet.body.code).toBe('resource_not_found');
    const probePatch = await otherClient
      .patch(probeUrl)
      .send({ enabled: true })
      .expect(HttpStatus.NOT_FOUND);
    expect(probePatch.body.code).toBe('resource_not_found');
  });

  it('allows trusted internal reads for protected shares', async () => {
    const shareUrl = `/api/v1/namespaces/${client.namespace.id}/resources/${client.namespace.root_resource_id}/share`;
    const passwordShare = await client.patch(shareUrl).send({
      enabled: true,
      password: 'test-password',
      require_login: false,
    });
    expect(passwordShare.status).toBe(200);

    const shareId = passwordShare.body.id;
    const publicShareUrl = `/api/v1/shares/${shareId}`;
    const internalRootsUrl = `/internal/api/v1/shares/${shareId}/resources/roots`;

    const accessToken = client.app.get(ShareAccessTokenService).mint(shareId);
    const otherShareToken = client.app
      .get(ShareAccessTokenService)
      .mint('0000000000');
    const trusted = () =>
      client.request().get(internalRootsUrl).set('x-share-access', accessToken);

    await client.request().get(publicShareUrl).expect(403);
    // Only the token minted for this share after the visitor was validated
    // opens the trusted path; without it the share is validated as a visitor.
    await trusted().expect(200);
    await client.request().get(internalRootsUrl).expect(403);
    await client
      .request()
      .get(internalRootsUrl)
      .set('x-share-access', otherShareToken)
      .expect(403);
    await client
      .request()
      .get(internalRootsUrl)
      .set('x-user-id', client.user.id)
      .expect(403);

    const loginShare = await client.patch(shareUrl).send({
      password: null,
      require_login: true,
    });
    expect(loginShare.status).toBe(200);

    await client.request().get(publicShareUrl).expect(401);
    await trusted().expect(200);
    await client.request().get(internalRootsUrl).expect(401);
    await client
      .request()
      .get(internalRootsUrl)
      .set('x-user-id', client.user.id)
      .expect(200);

    await client.patch(shareUrl).send({ enabled: false }).expect(200);
    await trusted().expect(404);
  });
});
