import { invoke } from "@tauri-apps/api/core";
import type { AppSettings, Workspace } from "../types";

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
