const CORE_OP_HTTP_PATTERNS: Readonly<Record<string, readonly RegExp[]>> = {
  POST: [
    /^\/api\/v1\/namespaces\/[^/]+\/(?:wizard\/)?conversations\/[^/]+\/messages$/,
    /^\/api\/v1\/namespaces\/[^/]+\/(?:smart|rss)-folders$/,
    /^\/api\/v1\/namespaces\/[^/]+\/resources\/[^/]+\/revisions\/[^/]+\/restore$/,
    /^\/api\/v1\/namespaces\/[^/]+\/resources$/,
    /^\/api\/v1\/namespaces\/[^/]+\/resources\/[^/]+\/duplicate$/,
    /^\/api\/v1\/namespaces\/[^/]+\/resources\/batch-folder$/,
    /^\/api\/v1\/namespaces\/[^/]+\/resources\/files$/,
    /^\/api\/v1\/namespaces\/[^/]+\/resources\/files\/merge$/,
    /^\/api\/v1\/namespaces\/[^/]+\/resources\/batch-trash$/,
    /^\/api\/v1\/namespaces\/[^/]+\/wizard\/collect\/url$/,
    /^\/api\/v1\/wizard\/collect$/,
    /^\/api\/v1\/wizard\/collect\/gzip$/,
    /^\/api\/v1\/wizard\/ask$/,
    /^\/api\/v1\/wizard\/write$/,
    /^\/api\/v1\/namespaces\/[^/]+\/wizard\/ask$/,
    /^\/api\/v1\/namespaces\/[^/]+\/wizard\/write$/,
    /^\/api\/v1\/shares\/[^/]+\/wizard\/ask$/,
    /^\/open\/api\/v1\/resources$/,
    /^\/open\/api\/v1\/resources\/upload$/,
    /^\/open\/api\/v1\/wizard\/collect$/,
    /^\/open\/api\/v1\/wizard\/collect\/url$/,
    /^\/open\/api\/v1\/wizard\/collect\/gzip$/,
    /^\/open\/api\/v1\/wizard\/ask$/,
    /^\/internal\/api\/v1\/namespaces\/[^/]+\/(?:vfs\/)?wizard\/collect\/url$/,
  ],
  PATCH: [
    /^\/open\/api\/v1\/resources\/[^/]+$/,
    /^\/api\/v1\/namespaces\/[^/]+\/resources\/[^/]+$/,
    /^\/api\/v1\/resources\/[^/]+$/,
  ],
  DELETE: [
    /^\/api\/v1\/namespaces\/[^/]+\/resources\/[^/]+$/,
    /^\/api\/v1\/namespaces\/[^/]+\/resources\/trash$/,
    /^\/api\/v1\/namespaces\/[^/]+\/resources\/trash\/[^/]+$/,
    /^\/open\/api\/v1\/resources\/[^/]+$/,
  ],
};

/**
 * Matches HTTP routes counted as core_ops in Metabase Question #311
 * (resource create/upload/collect, edit, delete/trash, and conversation start).
 */
export function isCoreOpHttpRequest(method: string, url: string): boolean {
  const patterns = CORE_OP_HTTP_PATTERNS[method.toUpperCase()];
  if (!patterns) return false;
  const path = url.split('?')[0].replace(/\/+$/, '');
  return patterns.some((pattern) => pattern.test(path));
}
