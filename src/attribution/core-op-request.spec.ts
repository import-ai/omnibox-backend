import { isCoreOpHttpRequest } from './core-op-request';

describe('core-op-request', () => {
  it.each([
    ['POST', '/api/v1/namespaces/ns-1/resources'],
    ['POST', '/api/v1/namespaces/ns-1/wizard/conversations/c-1/messages'],
    ['POST', '/api/v1/namespaces/ns-1/conversations/c-1/messages'],
    ['POST', '/api/v1/namespaces/ns-1/smart-folders'],
    ['POST', '/api/v1/namespaces/ns-1/rss-folders'],
    ['POST', '/api/v1/namespaces/ns-1/resources/r-1/revisions/v-1/restore'],
    ['PATCH', '/open/api/v1/resources/r-1'],
    ['POST', '/api/v1/namespaces/ns-1/resources?source=web'],
    ['POST', '/api/v1/namespaces/ns-1/resources/res-1/duplicate'],
    ['POST', '/api/v1/namespaces/ns-1/resources/batch-folder'],
    ['POST', '/api/v1/namespaces/ns-1/resources/files'],
    ['POST', '/api/v1/namespaces/ns-1/resources/files/merge'],
    ['POST', '/api/v1/namespaces/ns-1/resources/batch-trash'],
    ['POST', '/api/v1/namespaces/ns-1/wizard/collect/url'],
    ['POST', '/api/v1/wizard/collect'],
    ['POST', '/api/v1/wizard/collect/gzip'],
    ['POST', '/api/v1/wizard/ask'],
    ['POST', '/api/v1/wizard/write'],
    ['POST', '/api/v1/namespaces/ns-1/wizard/ask'],
    ['POST', '/api/v1/namespaces/ns-1/wizard/write'],
    ['POST', '/api/v1/shares/sh-1/wizard/ask'],
    ['POST', '/open/api/v1/resources'],
    ['POST', '/open/api/v1/resources/upload'],
    ['POST', '/open/api/v1/wizard/collect'],
    ['POST', '/open/api/v1/wizard/collect/url'],
    ['POST', '/open/api/v1/wizard/collect/gzip'],
    ['POST', '/open/api/v1/wizard/ask'],
    ['POST', '/internal/api/v1/namespaces/ns-1/wizard/collect/url'],
    ['POST', '/internal/api/v1/namespaces/ns-1/vfs/wizard/collect/url'],
    ['PATCH', '/api/v1/namespaces/ns-1/resources/res-1'],
    ['PATCH', '/api/v1/resources/res-1'],
    ['DELETE', '/api/v1/namespaces/ns-1/resources/res-1'],
    ['DELETE', '/api/v1/namespaces/ns-1/resources/trash'],
    ['DELETE', '/api/v1/namespaces/ns-1/resources/trash/res-1'],
    ['DELETE', '/open/api/v1/resources/res-1'],
  ])('matches core op HTTP route %s %s', (method, url) => {
    expect(isCoreOpHttpRequest(method, url)).toBe(true);
  });

  it.each([
    ['GET', '/api/v1/namespaces/ns-1/resources'],
    ['GET', '/api/v1/namespaces/ns-1/root'],
    ['GET', '/api/v1/user/me'],
    ['POST', '/api/v1/trace'],
    ['POST', '/api/v1/namespaces/ns-1/resources/batch-trash/check'],
    ['PATCH', '/api/v1/namespaces/ns-1/resources/res-1/share'],
    ['POST', '/api/v1/namespaces/ns-1/wizard/stream/resume'],
    ['POST', '/api/v1/namespaces/ns-1/wizard/stream/cancel'],
    ['POST', '/api/v1/namespaces/ns-1/wizard/conversations'],
    ['POST', '/api/v1/namespaces/ns-1/conversations'],
    ['GET', '/api/v1/namespaces/ns-1/wizard/conversations/c-1/messages'],
    [
      'POST',
      '/api/v1/namespaces/ns-1/wizard/conversations/c-1/runs/run-1/messages',
    ],
    ['POST', '/internal/api/v1/namespaces/ns-1/conversations/c-1/messages'],
    ['POST', '/api/v1/namespaces/ns-1/resources/r-1/restore'],
    ['PATCH', '/api/v1/namespaces/ns-1/rss-folders/r-1/config'],
    ['POST', '/internal/api/v1/attribution/core-ops'],
    ['PUT', '/api/v1/namespaces/ns-1/resources/manual-sort'],
  ])('does not match non-core-op HTTP route %s %s', (method, url) => {
    expect(isCoreOpHttpRequest(method, url)).toBe(false);
  });
});
