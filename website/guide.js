(() => {
  const root = document.documentElement;
  const THEME_KEY = "anticode-site-theme";

  // 1. Theme Sync (shares localStorage["anticode-site-theme"] with index.html)
  const themeBtn = document.getElementById("theme-toggle");
  const themeLabel = document.getElementById("theme-toggle-label");

  function currentTheme() {
    return root.getAttribute("data-theme") === "dark" ? "dark" : "light";
  }

  let activeLightboxTrigger = null;

  function updateLightboxImageForTheme() {
    const lb = document.getElementById("guide-lightbox");
    const lbImg = document.getElementById("lightbox-img");
    const lbThemeTag = document.getElementById("lightbox-theme-tag");
    if (!lb || lb.hidden || !activeLightboxTrigger || !lbImg) return;
    const mode = currentTheme();
    const src =
      mode === "dark"
        ? activeLightboxTrigger.getAttribute("data-dark-src")
        : activeLightboxTrigger.getAttribute("data-light-src");
    if (src) lbImg.setAttribute("src", src);
    if (lbThemeTag) lbThemeTag.textContent = mode === "dark" ? "暗色实拍" : "浅色实拍";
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
    if (themeBtn) {
      themeBtn.setAttribute("aria-label", mode === "dark" ? "切换为浅色主题" : "切换为暗色主题");
    }
    updateLightboxImageForTheme();
  }

  applyTheme(currentTheme(), false);

  if (themeBtn) {
    themeBtn.addEventListener("click", () => {
      applyTheme(currentTheme() === "dark" ? "light" : "dark", true);
    });
  }

  // 2. OS-Aware Install Tabs (macOS / Windows / Linux)
  const osTabs = Array.from(document.querySelectorAll(".os-tab[data-os]"));
  const osPanels = Array.from(document.querySelectorAll(".os-panel[data-os-panel]"));

  function detectVisitorOS() {
    const ua = navigator.userAgent || "";
    const plat = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || "";
    if (/mac|darwin/i.test(plat) || /Mac OS X/i.test(ua)) return "macos";
    if (/win/i.test(plat) || /Windows/i.test(ua)) return "windows";
    if (/linux/i.test(plat) || /Linux/i.test(ua)) return "linux";
    return "macos";
  }

  function activateOsTab(os, focusTab = false) {
    osTabs.forEach((btn) => {
      const match = btn.getAttribute("data-os") === os;
      btn.setAttribute("aria-selected", String(match));
      btn.setAttribute("tabindex", match ? "0" : "-1");
      if (match && focusTab) btn.focus();
    });
    osPanels.forEach((panel) => {
      const match = panel.getAttribute("data-os-panel") === os;
      panel.hidden = !match;
    });
  }

  const detectedOs = detectVisitorOS();
  osTabs.forEach((btn) => {
    if (btn.getAttribute("data-os") === detectedOs) {
      const badge = btn.querySelector(".os-detected-badge");
      if (badge) badge.hidden = false;
    }
    btn.addEventListener("click", () => {
      activateOsTab(btn.getAttribute("data-os") || "macos", false);
    });
    btn.addEventListener("keydown", (event) => {
      const idx = osTabs.indexOf(btn);
      if (idx < 0) return;
      if (event.key === "ArrowRight") {
        event.preventDefault();
        const next = osTabs[(idx + 1) % osTabs.length];
        activateOsTab(next.getAttribute("data-os") || "macos", true);
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        const prev = osTabs[(idx - 1 + osTabs.length) % osTabs.length];
        activateOsTab(prev.getAttribute("data-os") || "macos", true);
      }
    });
  });

  if (osTabs.length > 0) {
    activateOsTab(detectedOs, false);
  }

  // 3. Copy Code Block Buttons
  function fallbackCopy(text) {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    area.style.pointerEvents = "none";
    document.body.appendChild(area);
    area.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    document.body.removeChild(area);
    return ok;
  }

  document.querySelectorAll(".copy-btn").forEach((btn) => {
    let timerId = null;
    btn.addEventListener("click", async () => {
      const block = btn.closest(".code-block");
      const explicitText = btn.getAttribute("data-copy-text");
      const codeEl = block ? block.querySelector("pre code") : null;
      const text = (explicitText || (codeEl ? codeEl.textContent : "") || "").trim();
      if (!text) return;

      let copied = false;
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        try {
          await navigator.clipboard.writeText(text);
          copied = true;
        } catch {
          copied = fallbackCopy(text);
        }
      } else {
        copied = fallbackCopy(text);
      }

      if (timerId) window.clearTimeout(timerId);
      btn.textContent = copied ? "已复制 ✓" : "复制失败";
      btn.classList.toggle("is-copied", copied);
      timerId = window.setTimeout(() => {
        btn.textContent = "复制";
        btn.classList.remove("is-copied");
      }, 2000);
    });
  });

  // 4. Interactive Workspace Hotspots (1-4 Bidirectional Highlight)
  const hotspotPins = Array.from(document.querySelectorAll(".hotspot-pin[data-hotspot]"));
  const hotspotCards = Array.from(document.querySelectorAll(".hotspot-card[data-hotspot-card]"));

  function selectHotspot(id) {
    hotspotPins.forEach((pin) => {
      const active = pin.getAttribute("data-hotspot") === id;
      pin.classList.toggle("is-active", active);
      pin.setAttribute("aria-pressed", String(active));
    });
    hotspotCards.forEach((card) => {
      const active = card.getAttribute("data-hotspot-card") === id;
      card.classList.toggle("is-active", active);
      card.setAttribute("aria-pressed", String(active));
    });
  }

  hotspotPins.forEach((pin) => {
    pin.addEventListener("click", (event) => {
      event.stopPropagation();
      const id = pin.getAttribute("data-hotspot");
      if (id) selectHotspot(id);
    });
  });

  hotspotCards.forEach((card) => {
    card.addEventListener("click", () => {
      const id = card.getAttribute("data-hotspot-card");
      if (id) selectHotspot(id);
    });
  });

  if (hotspotPins.length > 0) {
    selectHotspot("1");
  }

  // 5. Lightbox for All Real Screenshots
  const lightbox = document.getElementById("guide-lightbox");
  const lightboxImg = document.getElementById("lightbox-img");
  const lightboxCaption = document.getElementById("lightbox-caption");
  const lightboxThemeTag = document.getElementById("lightbox-theme-tag");
  const lightboxClose = document.getElementById("lightbox-close");
  let lastFocusedEl = null;

  function openLightbox(trigger) {
    if (!lightbox || !lightboxImg || !trigger) return;
    activeLightboxTrigger = trigger;
    lastFocusedEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const mode = currentTheme();
    const src =
      mode === "dark"
        ? trigger.getAttribute("data-dark-src")
        : trigger.getAttribute("data-light-src");
    const caption = trigger.getAttribute("data-caption") || "";
    const alt = trigger.getAttribute("data-alt") || caption || "AntiCode 界面实拍截图";

    if (src) lightboxImg.setAttribute("src", src);
    lightboxImg.setAttribute("alt", alt);
    if (lightboxCaption) lightboxCaption.textContent = caption;
    if (lightboxThemeTag) lightboxThemeTag.textContent = mode === "dark" ? "暗色实拍" : "浅色实拍";

    lightbox.hidden = false;
    document.body.style.overflow = "hidden";
    if (lightboxClose) lightboxClose.focus();
  }

  function closeLightbox() {
    if (!lightbox || lightbox.hidden) return;
    lightbox.hidden = true;
    document.body.style.overflow = "";
    activeLightboxTrigger = null;
    if (lastFocusedEl) {
      try {
        lastFocusedEl.focus();
      } catch {
        // Ignore focus restoration errors
      }
      lastFocusedEl = null;
    }
  }

  document.querySelectorAll("[data-lightbox-trigger]").forEach((trigger) => {
    trigger.addEventListener("click", (event) => {
      const target = event.target;
      if (target instanceof Element && target.closest(".hotspot-pin")) return;
      openLightbox(trigger);
    });
    trigger.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        const target = event.target;
        if (target instanceof Element && target.closest(".hotspot-pin")) return;
        event.preventDefault();
        openLightbox(trigger);
      }
    });
  });

  document.querySelectorAll("[data-lightbox-btn]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const figure = btn.closest(".doc-figure");
      const trigger = figure ? figure.querySelector("[data-lightbox-trigger]") : null;
      if (trigger) openLightbox(trigger);
    });
  });

  if (lightboxClose) {
    lightboxClose.addEventListener("click", closeLightbox);
  }

  if (lightbox) {
    lightbox.addEventListener("click", (event) => {
      if (event.target === lightbox) closeLightbox();
    });
  }

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && lightbox && !lightbox.hidden) {
      closeLightbox();
    }
  });

  // 6. Sticky TOC Scroll Spy (accurate position-based) & Mobile TOC Auto-Collapse
  const tocLinks = Array.from(document.querySelectorAll(".guide-toc [data-toc-target]"));
  const mobileToc = document.getElementById("mobile-toc");
  const observedEls = [];

  tocLinks.forEach((link) => {
    const targetId = link.getAttribute("data-toc-target");
    if (!targetId) return;
    const el = document.getElementById(targetId);
    if (el) observedEls.push(el);
  });

  let activeTocId = "";
  let lockedTocId = "";
  let unlockTimer = null;

  function setActiveToc(id) {
    if (!id || id === activeTocId) return;
    activeTocId = id;
    tocLinks.forEach((link) => {
      const match = link.getAttribute("data-toc-target") === id;
      link.classList.toggle("is-active", match);
      if (match) {
        link.setAttribute("aria-current", "location");
      } else {
        link.removeAttribute("aria-current");
      }
    });
  }

  function computeHeaderOffset() {
    const header = document.querySelector(".site-header");
    return (header ? header.getBoundingClientRect().height : 66) + 18;
  }

  function updateTocByScroll() {
    if (observedEls.length === 0) return;
    if (lockedTocId) {
      setActiveToc(lockedTocId);
      return;
    }

    const docEl = document.documentElement;
    const nearBottom = window.innerHeight + window.scrollY >= docEl.scrollHeight - 24;
    if (nearBottom) {
      setActiveToc(observedEls[observedEls.length - 1].id);
      return;
    }

    const threshold = computeHeaderOffset() + 52;
    let current = observedEls[0].id;
    for (let i = 0; i < observedEls.length; i += 1) {
      const rect = observedEls[i].getBoundingClientRect();
      if (rect.top <= threshold) {
        current = observedEls[i].id;
      } else {
        break;
      }
    }
    setActiveToc(current);
  }

  let rafPending = false;
  function scheduleTocUpdate() {
    if (rafPending) return;
    rafPending = true;
    window.requestAnimationFrame(() => {
      rafPending = false;
      updateTocByScroll();
    });
  }

  function clearTocLock() {
    if (!lockedTocId) return;
    lockedTocId = "";
    if (unlockTimer) {
      window.clearTimeout(unlockTimer);
      unlockTimer = null;
    }
    scheduleTocUpdate();
  }

  function lockTocBriefly(targetId) {
    lockedTocId = targetId;
    setActiveToc(targetId);
    if (unlockTimer) window.clearTimeout(unlockTimer);
    unlockTimer = window.setTimeout(() => {
      lockedTocId = "";
      unlockTimer = null;
      updateTocByScroll();
    }, 850);
  }

  tocLinks.forEach((link) => {
    link.addEventListener("click", () => {
      const targetId = link.getAttribute("data-toc-target");
      if (targetId) lockTocBriefly(targetId);
    });
  });

  if (observedEls.length > 0) {
    window.addEventListener("scroll", scheduleTocUpdate, { passive: true });
    window.addEventListener("resize", scheduleTocUpdate, { passive: true });
    window.addEventListener("wheel", clearTocLock, { passive: true });
    window.addEventListener("touchstart", clearTocLock, { passive: true });
    window.addEventListener("scrollend", () => {
      if (lockedTocId) {
        lockedTocId = "";
        if (unlockTimer) {
          window.clearTimeout(unlockTimer);
          unlockTimer = null;
        }
        updateTocByScroll();
      }
    });
    window.addEventListener("hashchange", () => {
      const id = (window.location.hash || "").replace(/^#/, "");
      if (id && observedEls.some((el) => el.id === id)) {
        lockTocBriefly(id);
      } else {
        scheduleTocUpdate();
      }
    });
    updateTocByScroll();
  }

  if (mobileToc) {
    mobileToc.querySelectorAll("a[href^='#']").forEach((link) => {
      link.addEventListener("click", (event) => {
        const href = link.getAttribute("href") || "";
        const targetId = href.slice(1);
        const targetEl = targetId ? document.getElementById(targetId) : null;
        if (!targetEl) {
          mobileToc.open = false;
          return;
        }
        event.preventDefault();
        mobileToc.open = false;
        window.requestAnimationFrame(() => {
          const offset = computeHeaderOffset();
          const top = Math.max(0, window.scrollY + targetEl.getBoundingClientRect().top - offset);
          window.scrollTo({ top, behavior: "smooth" });
          try {
            history.pushState(null, "", `#${targetId}`);
          } catch {
            // Ignore history restrictions
          }
          lockTocBriefly(targetId);
        });
      });
    });
  }

  // 7. Section 8 Troubleshooting Live Keyword Filter
  const searchInput = document.getElementById("trouble-search");
  const clearBtn = document.getElementById("trouble-clear");
  const countEl = document.getElementById("trouble-count");
  const emptyEl = document.getElementById("trouble-empty");
  const macosHintEl = document.getElementById("trouble-macos-hint");
  const macosJumpLink = document.getElementById("trouble-macos-jump");
  const troubleItems = Array.from(document.querySelectorAll(".trouble-item"));
  const filterChips = Array.from(document.querySelectorAll(".trouble-chip[data-filter-query]"));

  const MACOS_HINT_RE = /mac|macos|gatekeeper|损坏|未验证|开发者|打不开|放行|xattr|dmg/i;

  function filterTroubleshooting(rawQuery) {
    const query = (rawQuery || "").trim();
    const tokens = query
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);

    if (clearBtn) clearBtn.hidden = query.length === 0;

    let matched = 0;
    troubleItems.forEach((item, index) => {
      const keywords = (item.getAttribute("data-keywords") || "").toLowerCase();
      const bodyText = (item.textContent || "").toLowerCase();
      const haystack = `${keywords} ${bodyText}`;
      const isMatch = tokens.length === 0 || tokens.every((tk) => haystack.includes(tk));
      item.hidden = !isMatch;
      if (isMatch) {
        matched += 1;
      }
      if (tokens.length === 0) {
        item.open = index === 0;
      }
    });

    if (tokens.length > 0 && matched > 0 && matched <= 3) {
      troubleItems.forEach((item) => {
        if (!item.hidden) item.open = true;
      });
    }

    const showMacHint = query.length > 0 && MACOS_HINT_RE.test(query);
    if (macosHintEl) macosHintEl.hidden = !showMacHint;

    if (countEl) {
      if (tokens.length === 0) {
        countEl.textContent = `共 ${troubleItems.length} 条排障`;
      } else {
        countEl.textContent = `找到 ${matched} / ${troubleItems.length} 条`;
      }
    }

    if (emptyEl) {
      emptyEl.hidden = matched > 0 || showMacHint;
    }

    filterChips.forEach((chip) => {
      const q = (chip.getAttribute("data-filter-query") || "").trim();
      chip.classList.toggle("is-active", q.toLowerCase() === query.toLowerCase());
    });
  }

  if (searchInput) {
    searchInput.addEventListener("input", () => {
      filterTroubleshooting(searchInput.value);
    });
  }

  if (clearBtn && searchInput) {
    clearBtn.addEventListener("click", () => {
      searchInput.value = "";
      filterTroubleshooting("");
      searchInput.focus();
    });
  }

  filterChips.forEach((chip) => {
    chip.addEventListener("click", () => {
      const q = chip.getAttribute("data-filter-query") || "";
      if (searchInput) searchInput.value = q;
      filterTroubleshooting(q);
    });
  });

  if (macosJumpLink) {
    macosJumpLink.addEventListener("click", () => {
      activateOsTab("macos", false);
    });
  }

  if (troubleItems.length > 0) {
    filterTroubleshooting("");
  }
})();
