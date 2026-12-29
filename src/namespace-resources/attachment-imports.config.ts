// Keep capability discovery and enforcement in sync. Cleanup stays enabled
// when new imports are switched off during a staged rollout.
export function attachmentImportsEnabled(): boolean {
  return process.env.OBB_ATTACHMENT_IMPORTS_ENABLED !== 'false';
}
