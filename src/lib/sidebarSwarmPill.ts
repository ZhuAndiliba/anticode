export type SidebarSwarmMeta = {
  state: "working" | "standby" | "finished" | string;
  workingCount: number;
  standbyCount: number;
};

export type SidebarSwarmPill = {
  label: string;
  title: string;
};

/**
 * Only active ("working") swarm conversations show a sidebar pill badge.
 * Standby/idle swarm rows rely solely on the left status dot (no green "待机" pill).
 */
export function resolveSidebarSwarmPill(
  hostOnline: boolean,
  swarm?: SidebarSwarmMeta | null,
): SidebarSwarmPill | null {
  if (!hostOnline || !swarm || swarm.state !== "working") {
    return null;
  }
  const total = swarm.workingCount + swarm.standbyCount;
  return {
    label: `蜂群 ${swarm.workingCount}/${total}`,
    title: `蜂群工作中：${swarm.workingCount} 工作中，${swarm.standbyCount} 待机`,
  };
}
