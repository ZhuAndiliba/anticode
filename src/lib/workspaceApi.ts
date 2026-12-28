import { invoke } from "./backend";
import type { AppSettings, Workspace } from "../types";
import type { HostDirEntry, HostDirListing } from "./remoteDirPicker";

export type { HostDirEntry, HostDirListing };

export type ListHostDirectoriesParams = {
  host: string;
  path?: string | null;
  includeHidden?: boolean;
  limit?: number;
};

export function listHostDirectories(
  params: ListHostDirectoriesParams,
): Promise<HostDirListing> {
  const payload: Record<string, unknown> = {
    host: params.host,
    path: params.path?.trim() ? params.path.trim() : null,
    includeHidden: Boolean(params.includeHidden),
  };
  if (typeof params.limit === "number" && Number.isFinite(params.limit) && params.limit > 0) {
    payload.limit = Math.floor(params.limit);
  }
  return invoke<HostDirListing>("list_host_directories", payload);
}

export function listHostWorkspaces(host: string): Promise<Workspace[]> {
  return invoke<Workspace[]>("list_host_workspaces", { host });
}

export function createWorkspace(params: {
  host: string;
  paths: string[];
  name?: string | null;
  primaryPath?: string | null;
}): Promise<Workspace> {
  return invoke<Workspace>("create_workspace", {
    host: params.host,
    paths: params.paths,
    name: params.name?.trim() || null,
    primaryPath: params.primaryPath?.trim() || null,
  });
}

export function renameWorkspace(host: string, workspaceId: string, name: string): Promise<Workspace> {
  return invoke<Workspace>("rename_workspace", {
    host,
    workspaceId,
    name,
  });
}

export function addWorkspaceDir(host: string, workspaceId: string, path: string): Promise<Workspace> {
  return invoke<Workspace>("add_workspace_dir", {
    host,
    workspaceId,
    path,
  });
}

export function removeWorkspaceDir(host: string, workspaceId: string, path: string): Promise<Workspace> {
  return invoke<Workspace>("remove_workspace_dir", {
    host,
    workspaceId,
    path,
  });
}

export function setWorkspacePrimaryDir(host: string, workspaceId: string, path: string): Promise<Workspace> {
  return invoke<Workspace>("set_workspace_primary_dir", {
    host,
    workspaceId,
    path,
  });
}

export function deleteWorkspace(
  host: string,
  workspaceId: string,
  hidePaths = true,
): Promise<AppSettings> {
  return invoke<AppSettings>("delete_workspace", {
    host,
    workspaceId,
    hidePaths,
  });
}
