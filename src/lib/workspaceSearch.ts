export function createWorkspaceSearchRequests<State>() {
  let sequence = 0;
  let lastStarted: State | undefined;
  return {
    invalidate() {
      sequence++;
    },
    markRefreshNeeded() {
      lastStarted = undefined;
    },
    shouldSchedule(state: State, visible: boolean) {
      // A visibility change alone neither invalidates nor repeats a dispatched search.
      return visible && lastStarted !== state;
    },
    start(state: State) {
      lastStarted = state;
      const token = ++sequence;
      return (currentState: State) => sequence === token && currentState === state;
    },
  };
}

type WorkspaceSearchState = {
  scope: { host: string; project: string; roots?: readonly string[] };
  connected: boolean;
  query: string;
  caseSensitive: boolean;
  isRegex: boolean;
};

export function canSearchWorkspace({ scope, connected, query }: WorkspaceSearchState): boolean {
  return connected && !!scope.host && !!(scope.project || scope.roots?.length) && !!query.trim();
}

export function workspaceReplaceSnapshot<State extends WorkspaceSearchState>(
  result: {
    submitted: State;
    matches: readonly { path: string; rootPath?: string }[];
    isCurrent: (currentState: State) => boolean;
  } | undefined,
  current: State,
  replacement: string,
) {
  if (!result || !result.isCurrent(current) || current.isRegex || !canSearchWorkspace(current)) return;
  const paths = [...new Set(result.matches.map(({ path }) => path))];
  if (!paths.length) return;
  const { scope, query, caseSensitive } = result.submitted;
  return { host: scope.host, project: scope.project, query, caseSensitive, replacement, paths };
}

export function workspaceMultiRootReplaceSnapshots<State extends WorkspaceSearchState>(
  result: {
    submitted: State;
    matches: readonly { path: string; rootPath?: string }[];
    isCurrent: (currentState: State) => boolean;
  } | undefined,
  current: State,
  replacement: string,
  target?: { path: string; rootPath?: string },
) {
  if (!result || !result.isCurrent(current) || current.isRegex || !canSearchWorkspace(current)) return;
  const { scope, query, caseSensitive } = result.submitted;
  const grouped = new Map<string, Set<string>>();
  for (const match of result.matches) {
    const project = match.rootPath || scope.project;
    if (target) {
      const targetProject = target.rootPath || scope.project;
      if (project !== targetProject || match.path !== target.path) continue;
    }
    let set = grouped.get(project);
    if (!set) {
      set = new Set<string>();
      grouped.set(project, set);
    }
    set.add(match.path);
  }
  if (!grouped.size) return;
  return [...grouped.entries()].map(([project, paths]) => ({
    host: scope.host,
    project,
    query,
    caseSensitive,
    replacement,
    paths: [...paths],
  }));
}

function isSingleLineLiteral(text: string | undefined): text is string {
  return !!text && !/[\r\n\u2028\u2029]/.test(text);
}

export function workspaceSearchLiteral(parameters: { query: string; caseSensitive: boolean; isRegex: boolean }): string | undefined {
  return parameters.caseSensitive && !parameters.isRegex && isSingleLineLiteral(parameters.query)
    ? parameters.query
    : undefined;
}

// The backend columns are 1-based Unicode scalars; Monaco columns are 1-based UTF-16 code units.
export function workspaceSearchColumns(line: string, scalarColumn = 1, literal?: string): { column: number; endColumn?: number } {
  const validColumn = Number.isSafeInteger(scalarColumn) && scalarColumn > 0;
  let remaining = validColumn ? scalarColumn - 1 : 0;
  let offset = 0;
  for (const scalar of line) {
    if (!remaining) break;
    offset += scalar.length;
    remaining--;
  }

  const column = offset + 1;
  if (validColumn && remaining === 0 && isSingleLineLiteral(literal) && line.startsWith(literal, offset)) {
    return { column, endColumn: column + literal.length };
  }
  return { column };
}
