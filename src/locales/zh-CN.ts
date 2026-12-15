import { version } from "../../package.json";
import type { TargetKind } from "../types";

export const appUpdate = {
  check: "检查更新",
  checking: "正在检查更新…",
  available: (version: string) => `发现新版本 v${version}`,
  current: "当前已是最新版本。",
  checkError: "无法检查更新。请稍后重试，或前往 GitHub 发布页面查看。",
  install: "安装并重启",
  downloading: "正在下载更新…",
  installing: "正在安装更新…",
  installError: "无法完成更新。请重试，或前往 GitHub 发布页面安装。",
  close: "关闭",
};

export const serverUpdate = {
  installed: (version: string) => `语言服务器 ${version}`,
  upgrade: (version: string) => `更新 LS 至 ${version}`,
  confirmTitle: "更新语言服务器",
  confirmAction: "确认更新",
  confirm: (host: string, current: string, next: string) =>
    `将 ${host} 的语言服务器从 ${current} 更新至 ${next}？更新会重启该客户端上的语言服务器，并保留已有登录状态。`,
  updating: "正在更新语言服务器…",
  failed: "语言服务器更新失败",
};

export const swarm = {
  title: "协作看板",
  subtitle: "原生 Swarm",
  open: "打开协作看板",
  close: "关闭协作看板",
  refresh: "刷新",
  live: "实时同步",
  loading: "正在读取协作看板…",
  empty: "还没有协作成员",
  intro: "描述一个适合并行处理的任务，由 Antigravity 协调员拆分工作流并组织成员协作。",
  source: "成员状态与消息来自当前项目对话的运行记录。",
  team: "协作成员",
  coordinator: "协调员",
  running: "运行中",
  stopping: "正在停止",
  idle: "等待中",
  waiting: "等待中",
  killed: "已结束",
  unknown: "状态未知",
  noMembers: "暂无成员",
  launch: "启动协作",
  add: "添加成员",
  cancel: "取消",
  task: "任务说明",
  taskPlaceholder: "例如：分别检查前端与后端的测试覆盖，并汇总发现。",
  memberName: "成员名称",
  namePlaceholder: "例如：reviewer",
  busy: "协调员正在处理消息…",
  stop: "停止执行",
  stopShort: "停止",
  stopError: "无法停止执行",
  refreshError: "无法读取协作看板",
  launchError: "协调员未完成这次请求，请查看项目对话。",
  messages: "消息",
  noMessages: "还没有从运行记录读取到消息板内容。",
  transcript: "成员对话",
  transcriptError: "无法读取成员对话",
  noTranscript: "暂时没有可显示的对话内容。",
  back: "返回看板",
  user: "用户",
  agent: "智能体",
  error: "错误",
  tabOverview: "协作概览",
  tabFeed: "消息板",
  goalLabel: "协作目标",
  activeMembers: "活跃成员",
  otherActiveMembers: "核心成员",
  threadsTitle: "工作流分组",
  killedMembers: "已结束成员",
  noActiveMembers: "当前没有进行中的成员",
  threadDone: "已结束",
  threadPlanned: "待分派",
  sortNewest: "最新优先",
  sortOldest: "时间正序",
  expandMessage: "展开全文",
  collapseMessage: "收起",
  viewTranscript: "点击查看成员对话",
  noPreview: "暂无最新发言",
  composeAddTitle: "添加协作成员",
  composeLaunchTitle: "启动多智能体协作",
  totalMessages: (n: number) => `共 ${n} 条消息`,
  addPrompt: (name: string, task: string) =>
    `使用原生 Swarm 工具在当前团队中仅添加一名成员（如果团队还未建立，请先建立）。成员名称：${name}\n任务：${task}`,
};

export const editorText = {
  explorer: "资源管理器",
  editor: "代码编辑器",
  refresh: "刷新文件树",
  newFile: "新建文件",
  newFolder: "新建文件夹",
  rename: "重命名",
  delete: "删除",
  close: "关闭",
  save: "保存（Ctrl+S）",
  saving: "正在保存…",
  loading: "正在加载…",
  loadingEditor: "正在加载编辑器…",
  emptyDirectory: "此文件夹为空",
  noResults: "没有匹配的文件",
  filter: "筛选已加载的文件",
  emptyEditor: "从左侧打开文件",
  textOnly: "支持编辑不超过 2 MiB 的 UTF-8 文本文件。",
  unsaved: "有未保存的更改",
  discard: (name: string) => `“${name}”有未保存的更改。放弃更改并关闭？`,
  confirmDelete: (name: string, directory: boolean) => directory
    ? `永久删除文件夹“${name}”及其所有内容？`
    : `永久删除文件“${name}”？`,
  entryName: "名称",
  cancel: "取消",
  create: "创建",
  retry: "重试",
  reveal: "显示文件",
  hide: "隐藏文件",
  filesReady: "文件已连接",
  chatPending: "聊天尚未就绪。隐藏文件面板可查看连接和登录状态。",
  openError: "无法打开文件",
  saveError: "无法保存文件",
  listError: "无法读取文件夹",
  actionError: "文件操作失败",
  errors: {
    invalidPath: "请输入有效的文件或文件夹名称。",
    missingEntry: "路径已不存在，或不是常规文件或文件夹。",
    fileTooLarge: "文件超过 2 MiB。",
    notText: "无法编辑二进制文件或非 UTF-8 文本。",
    fileChanged: "目标文件已更改，未覆盖。请先复制本地修改，再关闭并重新打开文件。",
    entryExists: "此名称已存在。",
    entryOpen: "目标路径有已打开的文件。请先关闭对应标签页。",
    renameFailed: "无法重命名文件或文件夹。",
    unknownProject: "此项目不属于当前客户端。",
  } as Record<string, string>,
};

export const messages = {
  brand: {
    name: "Antigravity",
    subtitle: "桌面端",
    version: `v${version}`,
  },
  phase: {
    offline: "未连接",
    connecting: "连接中",
    starting: "启动中",
    signIn: "需要登录",
    authorizing: "登录中",
    online: "已连接",
  },
  sidebar: {
    newChat: "新建对话",
    clients: "客户端",
    addSshHost: "添加 SSH 主机",
    reloadClients: "刷新客户端列表",
    settings: "设置",
    expandHost: "展开客户端",
    collapseHost: "收起客户端",
    addProjectFolder: "添加项目目录",
    addProjectTo: (host: string) => `为 ${host} 添加项目目录`,
    noHostsHint: "暂无可用客户端，请在设置中扫描本机/WSL 或添加 SSH 主机。",
    otherConversations: "其他历史对话",
    refreshHistory: "刷新对话历史",
    loadingHistory: "加载历史中…",
    noConversations: "暂无历史对话",
    untitledConversation: "未命名对话",
    deleteConversation: "删除对话",
    confirmDeleteConversation: (title: string) => `确定要删除对话「${title}」吗？此操作无法撤销。`,
    newChatInProject: "在此项目中新建对话",
    resizeRail: "拖动调整侧栏宽度（双击重置）",
    resizeSplit: "拖动调整面板宽度（双击重置）",
  },
  topbar: {
    workspace: "工作区",
    disconnectHost: "断开当前客户端",
    openSettings: "打开设置",
    modeSwitchLabel: "工作区模式",
    modeAgent: "Agent",
    modeIde: "IDE",
    modeAgentTip: "Agent 模式：聚焦对话，按需展开右侧面板",
    modeIdeTip: "IDE 模式：文件/变更/终端居中，右侧停靠对话",
  },
  empty: {
    noHostTitle: "工作区",
    noHostDescription: "在设置中扫描本机 / WSL 客户端，或添加独立的 SSH 主机即可开始。",
    openSettings: "打开设置",
    addSshHost: "添加 SSH 主机",
    manageClientLs: "管理客户端与 LS",
    workspaceEyebrow: (kind?: TargetKind) =>
      kind === "local" ? "本机工作区" : kind === "wsl" ? "WSL 工作区" : "远程工作区",
    signInTitle: "登录 Antigravity",
    chooseProjectTitle: "选择一个项目目录",
    offlineDescription: (kind?: TargetKind) => {
      if (kind === "local") return "在本机直接启动官方语言服务器，零 SSH 配置即可开始开发。";
      if (kind === "wsl") return "在 WSL 发行版中启动官方语言服务器，直接操作 WSL 工作区。";
      return "通过软件内置 SSH 连接并在该远端主机上启动官方语言服务器。";
    },
    connectAction: (kind?: TargetKind) => {
      if (kind === "local") return "启动本机服务";
      if (kind === "wsl") return "连接 WSL";
      return "连接主机";
    },
    startingDescription: (kind?: TargetKind) => {
      if (kind === "local") return "正在本机准备并启动官方语言服务器，首次运行将自动校验版本。";
      if (kind === "wsl") return "正在 WSL 环境中准备并启动官方语言服务器。";
      return "首次连接会在远端主机上自动下载并校验官方语言服务器。";
    },
    onlineNoProjectDescription: (kind?: TargetKind) => {
      if (kind === "local") return "在左侧栏选择或添加一个本机项目目录即可开始对话。";
      if (kind === "wsl") return "在左侧栏选择或添加一个 WSL 内的项目目录即可开始对话。";
      return "项目是远端主机上的目录。在左侧栏选择或添加一个项目即可开始对话。";
    },
    signInDescription: "请在浏览器中完成登录。如果 localhost 页面无法打开，请从地址栏复制完整回调链接并粘贴到下方。",
    openGoogleSignIn: "打开 Google 登录",
    callbackUrlLabel: "回调链接",
    callbackUrlPlaceholder: "http://localhost:…/auth/callback?…",
    signingIn: "正在登录…",
    completeSignIn: "完成登录",
    authNote: (kind?: TargetKind) => {
      if (kind === "local") return "登录令牌仅保存在本机。";
      if (kind === "wsl") return "登录令牌仅保存在该 WSL 环境中。";
      return "登录令牌仅保存在该 SSH 主机上。";
    },
    hostNotReadyError: "语言服务器未就绪，请检查登录状态、LS 版本管理或重新连接。",
  },
  chat: {
    agentEyebrow: "ANTIGRAVITY 智能体",
    newConversationTitle: "新对话",
    historyCount: (count: number) => `${count} 条历史`,
    loadingConversation: "正在加载对话记录…",
    emptyTitle: "今天想做什么？",
    emptyDescriptionPrefix: "可以询问关于 ",
    emptyDescriptionSuffix: " 的任何问题，或从下方示例开始。",
    starterPrompts: ["总结这个项目的结构", "解释核心代码是如何组织的"],
    starterPromptCards: [
      {
        icon: "compass" as const,
        title: "了解项目架构",
        subtitle: "梳理目录结构与核心模块职责",
        prompt: "总结这个项目的结构",
      },
      {
        icon: "code" as const,
        title: "解读核心代码",
        subtitle: "追踪关键流程与数据流转方式",
        prompt: "解释核心代码是如何组织的",
      },
      {
        icon: "bug" as const,
        title: "排查潜在问题",
        subtitle: "审视边界条件、异常处理与优化点",
        prompt: "检查这个项目中的潜在问题与改进建议",
      },
      {
        icon: "list" as const,
        title: "规划下一步开发",
        subtitle: "结合当前代码整理可落地的推进清单",
        prompt: "基于当前代码库，帮我梳理接下来可以优先推进的任务",
      },
    ],
    roleAssistant: "Antigravity",
    roleYou: "你",
    roleError: "错误",
    thinking: "思考中…",
    inputAriaLabel: "输入对话消息",
    inputPlaceholder: "询问 Antigravity 关于此项目的问题…",
    modelAriaLabel: "选择模型",
    loadingModels: "加载模型中…",
    sendMessage: "发送消息",
    connectionMode: (kind?: TargetKind) => {
      if (kind === "local") return "本机直连";
      if (kind === "wsl") return "WSL 直连";
      return "通过 SSH 连接";
    },
    enterToSend: "Enter 发送",
    resumedBadge: "已恢复会话",
    readOnlyHint: "该对话所属目录未添加到左侧项目列表，添加后即可继续发送消息。",
    addThisProject: "添加为项目",
  },
  dialog: {
    close: "关闭",
    addProjectTitle: "添加项目目录",
    addProjectDesc: (label: string, kind?: TargetKind) => {
      if (kind === "local") return `输入本机上的项目绝对路径。`;
      if (kind === "wsl") return `输入 ${label} 中的项目绝对路径。`;
      return `输入客户端 ${label} 上的项目绝对路径。`;
    },
    projectPathLabel: "项目绝对路径",
    projectPathPlaceholder: (kind?: TargetKind) => {
      if (kind === "local") {
        const isWin = typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);
        return isWin ? "D:\\code\\my-app" : "/path/to/my-app";
      }
      return "/home/user/projects/my-app";
    },
    cancel: "取消",
    addFolder: "添加目录",
  },
  time: {
    justNow: "刚刚",
    minutesAgo: (n: number) => `${n}分钟前`,
    hoursAgo: (n: number) => `${n}小时前`,
    daysAgo: (n: number) => `${n}天前`,
  },
} as const;

export function formatRelativeTime(iso?: string | null): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return messages.time.justNow;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return messages.time.minutesAgo(diffMin);
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return messages.time.hoursAgo(diffHour);
  const diffDay = Math.floor(diffHour / 24);
  return messages.time.daysAgo(diffDay);
}

export const app = {
  appTitle: "Antigravity 工作室",
  studio: "工作室",
  openProject: "打开项目",
  allProjects: "全部项目",
  byProject: "按项目分组",
  newConversation: "项目对话",
  Files: "文件",
  Usage: "用量",
  panel: "工作区面板",
  filesTitle: "项目文件，一目了然",
  filesDescription: "选择项目后，即可浏览文件与编辑代码；文件会保留在对应客户端上。",
  usageTitle: "看清每一次投入",
  usageDescription: "模型用量统计尚未接入。本版本不会显示未经核实的消耗数据。",
  notConnected: "尚未接入",
  remoteContext: "工作空间",
  projectContext: "项目上下文",
  noProjectContext: "选择项目后，在这里查看工作区上下文",
  conversationCount: "{count} 个项目会话",
  offline: "未连接",
  connecting: "正在连接",
  starting: "正在启动",
  signIn: "需要登录",
  authorizing: "正在登录",
  online: "已连接",
  serverNotReady: "语言服务尚未就绪，请检查登录状态或重新连接。",
  searchLabel: "搜索项目和会话",
  searchPlaceholder: "搜索项目或会话…",
  clearSearch: "清除搜索",
  projects: "项目",
  reload: "刷新客户端列表",
  expandHost: "展开 {host}",
  collapseHost: "收起 {host}",
  addProjectTo: "为 {host} 添加项目",
  addProjectFolder: "添加项目文件夹",
  configureHostBefore: "请在",
  configureHostAfter: "中添加客户端，然后刷新列表。",
  noProjects: "没有匹配的项目",
  conversations: "最近会话",
  noConversations: "没有匹配的会话",
  conversationsEmpty: "项目会话会显示在这里",
  sessionOnly: "会话仅保留在本次应用运行期间",
  sshWorkspaces: "客户端工作空间",
  localDevice: "仅存储在此设备",
  workspace: "工作空间",
  disconnect: "断开连接",
  hideDetails: "收起工作区面板",
  showDetails: "展开工作区面板",
  workspaceViews: "工作空间视图",
  Conversation: "对话",
  Swarm: "多智能体",
  Changes: "变更",
  Terminal: "终端",
  preview: "预览",
  workspacePreview: "工作空间预览",
  swarmTitle: "让多个智能体并肩协作",
  changesTitle: "每一处变更，尽在掌握",
  terminalTitle: "交互式终端",
  swarmDescription: "连接客户端并选择项目，使用 Antigravity 原生协作看板管理成员、分配任务和查看对话。",
  changesDescription: "这里将呈现文件差异与代码审阅。本版本尚未接入变更追踪功能。",
  terminalDescription: "在当前客户端上直接启动交互式终端会话。",
  backToConversation: "返回对话",
  remoteWorkspaces: "你的工作空间",
  addHostToStart: "选择或添加一个客户端，开始工作",
  remoteWorkspace: "工作空间",
  signInTitle: "登录 Antigravity",
  chooseFolder: "选择项目文件夹",
  projectConversation: "项目会话",
  focusTitle: "留一点空间，专注创造",
  agent: "智能体",
  readyWhenYouAre: "随时可以开始",
  buildingTitle: "今天想做些什么？",
  oneProject: "一个项目，一场清晰的对话。",
  startInProject: "从 {project} 开始。",
  exploreProject: "了解项目",
  summarizePrompt: "概述一下这个项目",
  understandCode: "理解代码",
  explainPrompt: "解释一下这个项目的代码结构",
  you: "你",
  thinking: "正在思考…",
  chatMessage: "聊天消息",
  chatPlaceholder: "继续描述你想做的事…",
  chatModel: "对话模型",
  loadingModels: "正在加载模型…",
  sendMessage: "发送消息",
  sshEncrypted: "SSH 已加密 · {host}",
  working: "Antigravity 正在处理…",
  sendHint: "Enter 发送 · Shift + Enter 换行",
  workspaceDetails: "工作空间详情",
  focus: "专注",
  connection: "连接",
  selectHostDetails: "选择一个客户端以查看详情",
  host: "客户端",
  user: "用户",
  port: "端口",
  currentProject: "当前项目",
  selectProject: "从侧栏选择一个项目文件夹",
  filesStayRemote: "文件保留在目标客户端上",
  agentActivity: "智能体动态",
  workingOnRequest: "正在处理你的请求",
  clearStartingPoint: "一切从这里开始",
  streamingDescription: "回复正在实时显示到对话中",
  activityDescription: "智能体动态将随对话展开",
  swarmPreview: "查看多智能体预览",
  fileChanges: "文件变更",
  roomForChanges: "为每一次改变留好位置",
  diffsNotConnected: "文件差异与审阅尚未接入",
  changesPreview: "查看变更预览",
  lessNoise: "少一点纷扰",
  moreFocus: "多一点专注",
  close: "关闭",
  addFolderDescription: "在 {host} 上选择一个绝对路径。",
  remotePath: "项目绝对路径",
  remotePathPlaceholder: "/home/user/projects/my-app",
  cancel: "取消",
  addFolder: "添加文件夹",
  connectDescription: "连接并在此客户端上启动官方语言服务。",
  connectToHost: "连接客户端",
  firstConnection: "首次连接会自动下载并校验官方语言服务。",
  chooseProjectDescription: "在侧栏选择或添加一个项目目录，即可开始对话。",
  loginDescription: "在浏览器中完成登录。如果本地回调页面无法打开，请复制地址栏中的完整网址并粘贴到这里。",
  openGoogleSignIn: "打开 Google 登录",
  callbackUrl: "回调网址",
  callbackPlaceholder: "http://localhost:…/auth/callback?…",
  signingIn: "正在登录…",
  completeSignIn: "完成登录",
  tokensStayRemote: "登录令牌仅保留在当前客户端上",
} as const;

export const terminal = {
  title: "终端",
  newTab: "新建终端",
  closeTab: "关闭终端",
  clear: "清空输出",
  reconnect: "重新连接",
  connecting: "正在连接…",
  connected: "运行中",
  exited: "已退出",
  error: "连接失败",
  exitedWithCode: (code: number) => `进程已退出（退出码 ${code}）`,
  exitedWithReason: (reason: string) => `进程已退出（${reason}）`,
  disconnected: "终端连接已关闭",
  noHostTitle: "未选择客户端",
  noHostDesc: "请先在左侧选择一个客户端，再打开终端。",
  emptyTitle: (kind?: TargetKind) => {
    if (kind === "local") return "本机终端";
    if (kind === "wsl") return "WSL 终端";
    return "SSH 终端";
  },
  emptyDesc: (label: string, kind?: TargetKind, cwd?: string) => {
    if (kind === "local") {
      return cwd ? `将在本机目录 ${cwd} 启动交互式 Shell` : "将在本机启动交互式 Shell";
    }
    return cwd ? `将在 ${label} 的 ${cwd} 启动交互式 Shell` : `将在 ${label} 启动交互式 Shell`;
  },
  openFirst: (kind?: TargetKind) => {
    if (kind === "local") return "新建本机终端";
    if (kind === "wsl") return "新建 WSL 终端";
    return "新建 SSH 终端";
  },
  tabLabel: (index: number) => `终端 ${index}`,
};
