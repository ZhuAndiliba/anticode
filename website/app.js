(() => {
  const root = document.documentElement;
  const THEME_KEY = "anticode-site-theme";

  // 1. Theme Toggle (Light / Dark)
  const themeBtn = document.getElementById("theme-toggle");
  const themeLabel = document.getElementById("theme-toggle-label");
  const modeToggleBtn = document.getElementById("showcase-mode-toggle");
  const modeToggleLabel = document.getElementById("showcase-mode-label");
  let sandboxAvailable = false;

  function currentTheme() {
    return root.getAttribute("data-theme") === "dark" ? "dark" : "light";
  }

  function syncSandboxTheme(mode) {
    if (!sandboxAvailable) return;
    const api = window.AntiCodeShowcase;
    if (api && typeof api.setTheme === "function") {
      try {
        api.setTheme(mode);
      } catch {
        // Ignore sandbox theme sync failures
      }
    }
  }

  function applyTheme(next, persist = false) {
    const mode = next === "dark" ? "dark" : "light";
    root.setAttribute("data-theme", mode);
    if (persist) {
      try {
        localStorage.setItem(THEME_KEY, mode);
      } catch {
        // Ignore storage restrictions
      }
    }
    if (themeLabel) themeLabel.textContent = mode === "dark" ? "暗色" : "浅色";
    if (themeBtn) themeBtn.setAttribute("aria-label", mode === "dark" ? "切换为浅色主题" : "切换为暗色主题");
    if (!sandboxAvailable && modeToggleLabel) {
      modeToggleLabel.textContent = mode === "dark" ? "暗色实拍" : "浅色实拍";
    }
    syncSandboxTheme(mode);
  }

  applyTheme(currentTheme(), false);

  themeBtn?.addEventListener("click", () => {
    applyTheme(currentTheme() === "dark" ? "light" : "dark", true);
  });

  // 2. OS-aware Hero Download Button
  const heroDlMeta = document.getElementById("hero-dl-meta");
  const heroDlIcon = document.getElementById("hero-dl-icon");

  function detectPlatform() {
    const ua = navigator.userAgent || "";
    const plat = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || "";
    if (/mac|darwin/i.test(plat) || /Mac OS X/i.test(ua)) {
      return { os: "macos", icon: "⌘", meta: "macOS · Apple Silicon / Intel (.dmg)" };
    }
    if (/win/i.test(plat) || /Windows/i.test(ua)) {
      return { os: "windows", icon: "⊞", meta: "Windows 10 / 11 · x64 (.exe / .msi)" };
    }
    if (/linux/i.test(plat) || /Linux/i.test(ua)) {
      return { os: "linux", icon: ">_", meta: "Linux · x64 / ARM64 (.deb / .rpm / AppImage)" };
    }
    return { os: "macos", icon: "⌘", meta: "macOS · Windows · Linux 开源客户端" };
  }

  const detected = detectPlatform();
  if (heroDlMeta) heroDlMeta.textContent = detected.meta;
  if (heroDlIcon) heroDlIcon.textContent = detected.icon;
  document.querySelectorAll("[data-dl-os]").forEach((card) => {
    if (card.getAttribute("data-dl-os") === detected.os) {
      card.classList.add("is-recommended");
      const badge = card.querySelector(".dl-rec-badge");
      if (badge) badge.hidden = false;
    }
  });

  // 3. Dynamic Latest Release Version (silent fallback to static HTML version)
  const siteVersionEl = document.getElementById("site-version");
  if (siteVersionEl && typeof fetch === "function") {
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timeoutId = controller ? window.setTimeout(() => controller.abort(), 6000) : null;
    fetch("https://api.github.com/repos/ZhuAndiliba/anticode/releases/latest", {
      headers: { Accept: "application/vnd.github+json" },
      signal: controller ? controller.signal : undefined,
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        const tag = data && typeof data.tag_name === "string" ? data.tag_name.trim() : "";
        if (/^v?\d+\.\d+\.\d+([-.][0-9A-Za-z.]+)?$/.test(tag)) {
          siteVersionEl.textContent = tag.startsWith("v") ? tag : `v${tag}`;
        }
      })
      .catch(() => {
        // Keep static default version silently
      })
      .finally(() => {
        if (timeoutId) clearTimeout(timeoutId);
      });
  }

  // 4. Hero Interactive Sandbox & Real-Screenshot Stage
  const SHOWCASE_META = {
    workspace: {
      title: "AntiCode — 本机 / AntiCode (2 目录) · IDE 模式",
      lead: "多目录工作区与 Monaco 编辑器",
      desc: "左侧集中切换本机、WSL2 与 SSH 主机，中间查看代码与文件树，右侧进行 Agent 对话并按对话配置工具审批策略。",
    },
    swarm: {
      title: "AntiCode — 原生 3D Swarm 协作蜂群",
      lead: "原生 Swarm 协议与 Three.js 3D 蜂巢",
      desc: "直接对接官方 Swarm 协调员与并行成员，在 3D 体素视图里查看各成员状态、看板消息与实时对话，现已适配暗色模式与皮肤插件。",
    },
    usage: {
      title: "AntiCode — 用量概览与模型池额度",
      lead: "模型池 5 小时 / 周限额与缓存统计",
      desc: "同步 Claude 与 Gemini 模型池剩余额度、缓存命中率与预估费用，可开关缓存保活及 256K / 512K / 1M 自动压缩阈值。",
    },
    settings: {
      title: "AntiCode — 配置中心 · 客户端与语言服务器",
      lead: "多宿主托管与官方数据目录模式",
      desc: "在同一配置页管理本机、WSL2 与独立 SSH 的 language_server 版本，并按需切换共享官方或隔离数据目录。",
    },
  };

  const tabButtons = Array.from(document.querySelectorAll(".showcase-tab"));
  const slides = Array.from(document.querySelectorAll(".shot-slide"));
  const viewportEl = document.getElementById("window-viewport");
  const sandboxLayer = document.getElementById("sandbox-layer");
  const winTitle = document.getElementById("window-title-text");
  const capLead = document.getElementById("showcase-caption-lead");
  const capDesc = document.getElementById("showcase-caption-desc");
  const capNote = document.getElementById("showcase-caption-note");

  const CAPTION_NOTE_INTERACTIVE = "可点击体验 · 模拟数据";
  const CAPTION_NOTE_SCREENSHOT = "真实前端渲染 · 演示数据已脱敏";
  const sandboxTitles = {};
  let currentShowcase = "workspace";
  let isInteractive = false;
  let userToggledMode = false;

  function renderWindowTitle() {
    if (!winTitle) return;
    const fallback = SHOWCASE_META[currentShowcase] ? SHOWCASE_META[currentShowcase].title : "";
    winTitle.textContent = isInteractive && sandboxTitles[currentShowcase] ? sandboxTitles[currentShowcase] : fallback;
  }

  function updateModeControls() {
    if (viewportEl) {
      viewportEl.classList.toggle("is-interactive", isInteractive);
    }
    if (sandboxLayer) {
      sandboxLayer.setAttribute("aria-hidden", String(!isInteractive));
    }
    if (capNote) {
      capNote.textContent = isInteractive ? CAPTION_NOTE_INTERACTIVE : CAPTION_NOTE_SCREENSHOT;
    }
    if (modeToggleBtn) {
      modeToggleBtn.disabled = !sandboxAvailable;
      modeToggleBtn.setAttribute("aria-pressed", String(isInteractive));
      if (!sandboxAvailable) {
        const mode = currentTheme();
        if (modeToggleLabel) modeToggleLabel.textContent = mode === "dark" ? "暗色实拍" : "浅色实拍";
        modeToggleBtn.setAttribute("aria-label", mode === "dark" ? "当前为暗色实拍截图" : "当前为浅色实拍截图");
        modeToggleBtn.title = "实拍截图模式";
      } else if (isInteractive) {
        if (modeToggleLabel) modeToggleLabel.textContent = "交互体验";
        modeToggleBtn.setAttribute("aria-label", "当前为交互体验模式，点击切换为实拍截图");
        modeToggleBtn.title = "点击切换为实拍截图";
      } else {
        if (modeToggleLabel) modeToggleLabel.textContent = "实拍截图";
        modeToggleBtn.setAttribute("aria-label", "当前为实拍截图模式，点击切换为交互体验");
        modeToggleBtn.title = "点击切换为交互体验";
      }
    }
    renderWindowTitle();
  }

  function setInteractiveMode(next, opts = {}) {
    if (opts.userInitiated) {
      userToggledMode = true;
    }
    const target = Boolean(next) && sandboxAvailable;
    isInteractive = target;
    updateModeControls();

    const api = window.AntiCodeShowcase;
    if (sandboxAvailable && api && typeof api.setActive === "function") {
      try {
        api.setActive(isInteractive);
      } catch {
        // Fallback safely to screenshot mode if sandbox activation fails
        if (isInteractive) {
          isInteractive = false;
          updateModeControls();
        }
      }
    }
  }

  function selectShowcase(key) {
    if (!SHOWCASE_META[key]) return;
    currentShowcase = key;
    tabButtons.forEach((btn) => {
      btn.setAttribute("aria-selected", String(btn.dataset.shot === key));
    });
    slides.forEach((slide) => {
      slide.classList.toggle("is-active", slide.dataset.shot === key);
    });
    const info = SHOWCASE_META[key];
    if (info) {
      if (capLead) capLead.textContent = info.lead;
      if (capDesc) capDesc.textContent = ` — ${info.desc}`;
    }
    renderWindowTitle();

    const api = window.AntiCodeShowcase;
    if (sandboxAvailable && api && typeof api.selectTab === "function") {
      try {
        api.selectTab(key);
      } catch {
        // Keep screenshot slide usable even if sandbox tab switch throws
      }
    }
  }

  tabButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      if (btn.dataset.shot) selectShowcase(btn.dataset.shot);
    });
  });

  modeToggleBtn?.addEventListener("click", () => {
    if (!sandboxAvailable) return;
    setInteractiveMode(!isInteractive, { userInitiated: true });
  });

  const desktopShowcaseQuery = window.matchMedia ? window.matchMedia("(min-width: 761px)") : null;
  function isDesktopShowcaseViewport() {
    if (desktopShowcaseQuery) return desktopShowcaseQuery.matches;
    return window.innerWidth > 760;
  }

  // Mount interactive sandbox safely; seamlessly fall back to screenshots if unavailable
  let fallbackRequested = false;
  const showcaseApi = window.AntiCodeShowcase;
  if (sandboxLayer && showcaseApi && typeof showcaseApi.mount === "function") {
    try {
      showcaseApi.mount(sandboxLayer, {
        initialTab: currentShowcase,
        initialTheme: currentTheme(),
        swarmUrl: "demos/swarm-3d.html",
        onTitleChange(title) {
          if (typeof title === "string" && title.trim()) {
            sandboxTitles[currentShowcase] = title.trim();
            if (isInteractive && winTitle) {
              winTitle.textContent = sandboxTitles[currentShowcase];
            }
          }
        },
        onFallbackToScreenshot() {
          fallbackRequested = true;
          setInteractiveMode(false, { userInitiated: true });
        },
      });
      sandboxAvailable = true;
    } catch {
      sandboxAvailable = false;
    }
  }

  setInteractiveMode(sandboxAvailable && !fallbackRequested && isDesktopShowcaseViewport());

  if (desktopShowcaseQuery) {
    const onViewportChange = (ev) => {
      if (!sandboxAvailable || userToggledMode) return;
      setInteractiveMode(ev.matches);
    };
    if (typeof desktopShowcaseQuery.addEventListener === "function") {
      desktopShowcaseQuery.addEventListener("change", onViewportChange);
    } else if (typeof desktopShowcaseQuery.addListener === "function") {
      desktopShowcaseQuery.addListener(onViewportChange);
    }
  }

  // 5. Interactive Animated Architecture Flow Diagram (5 Modes)
  const FLOW_MODES = {
    local: {
      leftTitle: "AntiCode 桌面端",
      leftSub: "Tauri 2 · SolidJS · Monaco",
      leftChips: ["流式对话", "多格式工作台", "3D Swarm", "用量与插件"],
      rightTitle: "官方 language_server",
      rightSub: "本机 · macOS / Windows / Linux",
      d1Title: "按需提取或导入官方 LS",
      d1Desc: "macOS 经 HTTP Range 仅下约 82 MB（原包 226 MB），Windows 解析内嵌 7z，Linux 直连下载；也支持免下载导入本机官方应用，内置推荐 LS v2.43.0。",
      d2Title: "SHA-256 校验 + 回环 HTTPS",
      d2Desc: "下载产物对照内置 SHA-256 白名单校验；控制面走本机 loopback HTTPS 与当次自签证书，CSRF 令牌留在 Rust 后端，不暴露给前端。",
      d3Title: "全部留在本机，支持双开",
      d3Desc: "源码与原生 PTY 终端直接运行在本机项目目录；数据目录可在「共享官方」与「隔离双开」间切换，互不覆盖。",
    },
    wsl: {
      leftTitle: "AntiCode 桌面端",
      leftSub: "Windows · Tauri 2 + Rust",
      leftChips: ["流式对话", "多格式工作台", "3D Swarm", "用量与插件"],
      rightTitle: "官方 language_server",
      rightSub: "Windows 本机 · WSL2 Linux 文件系统",
      d1Title: "wsl.exe 自动发现发行版",
      d1Desc: "Windows 端自动扫描已安装的 Ubuntu、Debian 等 WSL2 发行版，无需在 WSL 内安装或维护 sshd。",
      d2Title: "原生回环隧道隔离",
      d2Desc: "官方 language_server 直接在目标 WSL2 发行版内运行并经自签证书校验通信，同样支持 SHA-256 校验与失败回滚。",
      d3Title: "留在 WSL2 Linux 文件系统",
      d3Desc: "语言服务器与交互终端都在 WSL2 目录原生运行，不跨盘读写、无需转换路径，直接沿用 Linux 下的 Docker、Python 与 Rust 工具链。",
    },
    ssh: {
      leftTitle: "AntiCode 桌面端",
      leftSub: "本机界面 · 内置 russh",
      leftChips: ["流式对话", "多格式工作台", "3D Swarm", "用量与插件"],
      rightTitle: "官方 language_server",
      rightSub: "远程服务器 · Linux x86-64 / ARM64",
      d1Title: "内置纯 Rust SSH (russh)",
      d1Desc: "无需系统安装 OpenSSH，完全不读写 ~/.ssh 配置与 known_hosts；支持应用专属 Ed25519 密钥、密码与带口令私钥。",
      d2Title: "指纹确认 + 双通道隔离",
      d2Desc: "应用内弹窗核对主机指纹并对变更告警；通过 SSH 端口转发访问远端回环 HTTPS，终端走独立 russh 会话，日志刷屏不拖卡对话。",
      d3Title: "全部留在远程 Linux 服务器",
      d3Desc: "项目源码、构建缓存与登录令牌都保留在远端服务器，本地不拉代码、不落盘密钥；暂不支持 ProxyJump 与 SSH 主机证书。",
    },
    remote: {
      leftTitle: "本机 AntiCode（接入端）",
      leftSub: "公司 / 外出电脑 · 顶栏一键切换",
      leftChips: ["本地原生渲染", "8 位一次性配对码", "anticode:// 链接", "不落盘源码"],
      rightTitle: "被接管电脑 · AntiCode + LS",
      rightSub: "家里 / 主力机 · 端口 47600",
      d1Title: "8 位配对码或链接直连",
      d1Desc: "在主力电脑开启远程接管网关（默认端口 47600），另一台电脑输入 8 位一次性配对码或打开 anticode://connect 链接完成配对，顶栏随时切回本机。",
      d2Title: "TLS 1.3 + 证书指纹固定",
      d2Desc: "链路采用 TLS 1.3 WebSocket，首次配对后即固定主机证书的 SHA-256 指纹，不依赖公共 CA，防止中间人劫持。",
      d3Title: "全量留在被接管的电脑",
      d3Desc: "接入端只在本地原生渲染工作区，项目代码、终端环境以及主力机下挂载的 WSL2 与 SSH 主机全部留在家里或主力机。",
    },
    mobile: {
      leftTitle: "BaoCode 手机端",
      leftSub: "扫码配对 · 12 位安全校验码",
      leftChips: ["多主机项目与对话", "工具与问答审批", "浏览与撤销 Diff", "原生 Swarm 看板"],
      rightTitle: "桌面主机 · AntiCode + LS",
      rightSub: "托管本机 / WSL2 / SSH 工作区",
      d1Title: "BaoCode Link v2 扫码绑定",
      d1Desc: "手机扫描客户端二维码（baocode://pair）并核对 12 位安全码即可配对，支持随时查看多主机对话、审批工具与 ask_question、撤销 Diff 与看 Swarm。",
      d2Title: "原生 Iroh P2P（QUIC 端到端加密）",
      d2Desc: "优先局域网直连（默认 UDP 47500）或 P2P 打洞，受限网络自动切换加密中继（支持自建中继）；全程端到端加密，中继节点无法读取明文。",
      d3Title: "代码与凭证只留在电脑",
      d3Desc: "手机端不落盘项目源码与账号凭证，所有文件访问、工具放行与 Diff 撤销均由桌面主机本地校验并执行。",
    },
  };

  const flowModeButtons = Array.from(document.querySelectorAll(".flow-mode-btn"));
  const transportLanes = Array.from(document.querySelectorAll(".transport-lane"));
  const leftTitleEl = document.getElementById("flow-left-title");
  const leftSubEl = document.getElementById("flow-left-sub");
  const leftChipsEl = document.getElementById("flow-left-chips");
  const rightTitleEl = document.getElementById("flow-right-title");
  const rightEnvSub = document.getElementById("flow-right-sub");
  const d1Title = document.getElementById("flow-d1-title");
  const d1Desc = document.getElementById("flow-d1-desc");
  const d2Title = document.getElementById("flow-d2-title");
  const d2Desc = document.getElementById("flow-d2-desc");
  const d3Title = document.getElementById("flow-d3-title");
  const d3Desc = document.getElementById("flow-d3-desc");

  const FLOW_ORDER = ["local", "wsl", "ssh", "remote", "mobile"];
  let currentFlow = "local";
  let autoFlowTimer = null;
  let flowPaused = false;

  function renderChips(container, items) {
    if (!container || !Array.isArray(items)) return;
    container.textContent = "";
    items.forEach((label) => {
      const span = document.createElement("span");
      span.className = "flow-chip";
      span.textContent = label;
      container.appendChild(span);
    });
  }

  function selectFlowMode(mode) {
    currentFlow = mode;
    flowModeButtons.forEach((btn) => {
      btn.setAttribute("aria-selected", String(btn.dataset.mode === mode));
    });
    transportLanes.forEach((lane) => {
      lane.classList.toggle("is-active", lane.dataset.mode === mode);
    });
    document.querySelectorAll("[data-pipe-mode]").forEach((el) => {
      const m = el.getAttribute("data-pipe-mode");
      el.classList.toggle("is-active", m === mode || m === "all");
    });
    const info = FLOW_MODES[mode];
    if (info) {
      if (leftTitleEl) leftTitleEl.textContent = info.leftTitle;
      if (leftSubEl) leftSubEl.textContent = info.leftSub;
      renderChips(leftChipsEl, info.leftChips);
      if (rightTitleEl) rightTitleEl.textContent = info.rightTitle;
      if (rightEnvSub) rightEnvSub.textContent = info.rightSub;
      if (d1Title) d1Title.textContent = info.d1Title;
      if (d1Desc) d1Desc.textContent = info.d1Desc;
      if (d2Title) d2Title.textContent = info.d2Title;
      if (d2Desc) d2Desc.textContent = info.d2Desc;
      if (d3Title) d3Title.textContent = info.d3Title;
      if (d3Desc) d3Desc.textContent = info.d3Desc;
    }
  }

  flowModeButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      flowPaused = true;
      if (btn.dataset.mode) selectFlowMode(btn.dataset.mode);
    });
  });

  transportLanes.forEach((lane) => {
    lane.addEventListener("click", () => {
      flowPaused = true;
      if (lane.dataset.mode) selectFlowMode(lane.dataset.mode);
    });
  });

  selectFlowMode("local");

  const reducedMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const flowBoard = document.getElementById("flow-board");
  if (!reducedMotion && flowBoard) {
    flowBoard.addEventListener("mouseenter", () => {
      flowPaused = true;
    });
    flowBoard.addEventListener("focusin", () => {
      flowPaused = true;
    });
    autoFlowTimer = window.setInterval(() => {
      if (flowPaused) return;
      const idx = FLOW_ORDER.indexOf(currentFlow);
      selectFlowMode(FLOW_ORDER[(idx + 1) % FLOW_ORDER.length]);
    }, 5200);
  }

  // 6. Gentle Scroll Reveal
  const revealNodes = Array.from(document.querySelectorAll(".reveal"));
  if (reducedMotion || typeof IntersectionObserver === "undefined") {
    revealNodes.forEach((el) => el.classList.add("is-visible"));
  } else {
    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            entry.target.classList.add("is-visible");
            observer.unobserve(entry.target);
          }
        });
      },
      { threshold: 0.08, rootMargin: "0px 0px -32px 0px" },
    );
    revealNodes.forEach((el) => observer.observe(el));
  }

  window.addEventListener("beforeunload", () => {
    if (autoFlowTimer) clearInterval(autoFlowTimer);
  });
})();
