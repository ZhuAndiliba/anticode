export function resolveNewChatProjectPath(
  selectedPath: string,
  configuredProjects: readonly string[],
  explicitPath?: string,
): string {
  if (explicitPath !== undefined) return explicitPath;
  return selectedPath && configuredProjects.includes(selectedPath) ? selectedPath : "";
}

export function canStartNewChatOnHost(params: {
  host: string;
  phase: string | undefined;
  model: string | undefined;
}): boolean {
  return Boolean(params.host) && params.phase === "online" && Boolean(params.model);
}

export function canChatInScope(params: {
  host: string;
  project: string;
  configuredProjects: readonly string[];
  persistedCascadeId: string;
  hasActiveCascade: boolean;
}): boolean {
  if (!params.host) return false;
  if (params.persistedCascadeId) return true;
  if (!params.project) return params.hasActiveCascade;
  return params.configuredProjects.includes(params.project);
}

export function canDispatchToTarget(params: {
  host: string;
  project: string;
  configuredProjects: readonly string[];
  backendCascadeId: string;
  phase: string | undefined;
  model: string | undefined;
}): boolean {
  if (!canStartNewChatOnHost(params)) return false;
  if (params.backendCascadeId) return true;
  if (!params.project) return true;
  return params.configuredProjects.includes(params.project);
}
