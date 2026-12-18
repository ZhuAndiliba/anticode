(() => {
  const root = document.documentElement;
  const THEME_KEY = "anticode-site-theme";

  // 1. Theme Toggle (Light / Dark)
  const themeBtn = document.getElementById("theme-toggle");
  const themeLabel = document.getElementById("theme-toggle-label");
  const windowThemePill = document.getElementById("window-theme-pill");

  function currentTheme() {
    return root.getAttribute("data-theme") === "dark" ? "dark" : "light";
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
    if (windowThemePill) windowThemePill.textContent = mode === "dark" ? "暗色实拍" : "浅色实拍";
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

  // 3. Hero Interactive Real-Screenshot Tabs
  const SHOWCASE_META = {
    workspace: {
      title: "AntiCode — 本机 / AntiCode (2 目录) · IDE 模式",
      lead: "多目录工作区与 Monaco 代码编辑器",
      desc: "同一窗口并行处理 Agent 对话、多根目录文件树、语法高亮编辑与代码变更，Cmd+W 仅关闭当前标签页。",
    },
    swarm: {
      title: "AntiCode — 原生 3D Swarm 多智能体蜂群",
      lead: "原生 Swarm 协作 + Three.js 3D 体素蜂巢",
      desc: "直连官方 Swarm 协调员与并行成员，在实时 3D 蜂巢空间里追踪成员状态、对话与看板消息。",
    },
    usage: {
      title: "AntiCode — 用量概览与实时配额守护",
      lead: "5 小时 / 周模型池限额与缓存洞察",
      desc: "实时同步 Claude / Gemini 模型池额度，内置缓存保活与 256K / 512K / 1M 自动压缩阈值守护。",
    },
    settings: {
      title: "AntiCode — 配置中心 · 客户端与语言服务器管理",
      lead: "本机 · WSL2 · 独立 SSH 统一托管",
      desc: "在一个配置中心管理全部目标环境与官方 language_server 多版本，支持在线提取、免下载导入与安全回滚。",
    },
  };

  const tabButtons = Array.from(document.querySelectorAll(".showcase-tab"));
  const slides = Array.from(document.querySelectorAll(".shot-slide"));
  const winTitle = document.getElementById("window-title-text");
  const capLead = document.getElementById("showcase-caption-lead");
  const capDesc = document.getElementById("showcase-caption-desc");

  function selectShowcase(key) {
    tabButtons.forEach((btn) => {
      btn.setAttribute("aria-selected", String(btn.dataset.shot === key));
    });
    slides.forEach((slide) => {
      slide.classList.toggle("is-active", slide.dataset.shot === key);
    });
    const info = SHOWCASE_META[key];
    if (info) {
      if (winTitle) winTitle.textContent = info.title;
      if (capLead) capLead.textContent = info.lead;
      if (capDesc) capDesc.textContent = ` — ${info.desc}`;
    }
  }

  tabButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      if (btn.dataset.shot) selectShowcase(btn.dataset.shot);
    });
  });

  // 4. Interactive Animated Architecture Flow Diagram
  const FLOW_MODES = {
    local: {
      d1Title: "按需提取官方 LS",
      d1Desc: "macOS 用 HTTP Range 仅下 82 MB 压缩段（省 60% 流量），Windows 解析内嵌 7z，Linux 直连下载，全部校验 SHA-256。",
      d2Title: "本机 loopback HTTPS",
      d2Desc: "直接拉起托管目录中的 language_server，仅信任当前会话证书，CSRF 令牌留在 Rust 后端不暴露给 WebView。",
      d3Title: "本地原生 PTY 终端",
      d3Desc: "通过 portable-pty 直接在项目目录打开本机 Shell，与语言服务器控制通道互不干扰。",
      rightSub: "本机 · macOS / Windows / Linux",
    },
    wsl: {
      d1Title: "自动发现 WSL2 发行版",
      d1Desc: "在 Windows 上经 wsl.exe 自动扫描已安装的 Ubuntu / Debian 等发行版，无需在 WSL 内安装或维护 sshd。",
      d2Title: "零 SSH 直连 Linux 内核",
      d2Desc: "官方 language_server 原生运行在 WSL2 Linux 文件系统内，告别跨文件系统 I/O 卡顿与路径转换麻烦。",
      d3Title: "原生 WSL 交互终端",
      d3Desc: "终端直接进入目标 WSL2 发行版的项目目录，完整沿用 Linux 下的 Docker、Python、Rust 与 Node 工具链。",
      rightSub: "Windows 本机 · WSL2 Linux",
    },
    ssh: {
      d1Title: "内置纯 Rust SSH (russh)",
      d1Desc: "完全不读写 ~/.ssh/config 与系统 known_hosts；内置软件专属 Ed25519 密钥、密码与自定义私钥，应用内指纹弹窗确认。",
      d2Title: "Direct TCP Forwarding 隧道",
      d2Desc: "通过 SSH 端口转发直连远端 loopback HTTPS，项目源码、构建缓存与登录令牌全部留在服务器，无需同步到本地。",
      d3Title: "控制与终端双通道隔离",
      d3Desc: "每个远程终端单独建立专属 russh 会话，哪怕终端跑满构建日志，也不会拖慢或卡死 Agent 对话控制面。",
      rightSub: "远程服务器 · Linux x86-64 / ARM64",
    },
  };

  const flowModeButtons = Array.from(document.querySelectorAll(".flow-mode-btn"));
  const transportLanes = Array.from(document.querySelectorAll(".transport-lane"));
  const rightEnvSub = document.getElementById("flow-right-sub");
  const d1Title = document.getElementById("flow-d1-title");
  const d1Desc = document.getElementById("flow-d1-desc");
  const d2Title = document.getElementById("flow-d2-title");
  const d2Desc = document.getElementById("flow-d2-desc");
  const d3Title = document.getElementById("flow-d3-title");
  const d3Desc = document.getElementById("flow-d3-desc");

  const FLOW_ORDER = ["local", "wsl", "ssh"];
  let currentFlow = "local";
  let autoFlowTimer = null;
  let flowPaused = false;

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
    autoFlowTimer = window.setInterval(() => {
      if (flowPaused) return;
      const idx = FLOW_ORDER.indexOf(currentFlow);
      selectFlowMode(FLOW_ORDER[(idx + 1) % FLOW_ORDER.length]);
    }, 4800);
  }

  // 5. Gentle Scroll Reveal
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
