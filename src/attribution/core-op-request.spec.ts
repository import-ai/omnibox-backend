import { isCoreOpHttpRequest, isCoreOpWsPattern } from './core-op-request';

describe('core-op-request', () => {
  it.each([
    ['POST', '/api/v1/namespaces/ns-1/resources'],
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
    ['POST', '/internal/api/v1/attribution/core-ops'],
    ['PUT', '/api/v1/namespaces/ns-1/resources/manual-sort'],
  ])('does not match non-core-op HTTP route %s %s', (method, url) => {
    expect(isCoreOpHttpRequest(method, url)).toBe(false);
  });

  it('matches only ask, write, and share_ask websocket patterns', () => {
    expect(isCoreOpWsPattern('ask')).toBe(true);
    expect(isCoreOpWsPattern('write')).toBe(true);
    expect(isCoreOpWsPattern('share_ask')).toBe(true);
    expect(isCoreOpWsPattern('share_write')).toBe(false);
    expect(isCoreOpWsPattern('ping')).toBe(false);
  });
});
