(() => {
  if (window.__ZY_SELECTION_LOADED__) return;
  window.__ZY_SELECTION_LOADED__ = true;

  let selectionEnabled = true;

  // Shadow DOM refs
  let hostEl = null;
  let shadowRoot = null;
  let triggerEl = null;
  let cardEl = null;

  // Current selection & card state
  let pendingSelection = null; // { text, context, rect }
  let activeSession = null; // { id, text, context, mode, results: { translate, explain }, loading: { translate, explain }, errors: { translate, explain } }
  let sessionSeq = 0;
  let isPinned = false;
  let selectionTimer = null;

  // Drag state
  let dragging = false;
  let dragOffsetX = 0;
  let dragOffsetY = 0;

  const SHADOW_STYLES = `
    :host {
      all: initial;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    }

    * {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
    }

    .zy-hidden {
      display: none !important;
    }

    /* Floating Trigger Pill */
    .zy-trigger {
      position: fixed;
      z-index: 2147483646;
      display: inline-flex;
      align-items: center;
      gap: 2px;
      padding: 3px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.96);
      border: 1px solid rgba(15, 23, 42, 0.12);
      box-shadow: 0 6px 18px rgba(15, 23, 42, 0.16), 0 1px 3px rgba(15, 23, 42, 0.08);
      backdrop-filter: blur(8px);
      -webkit-backdrop-filter: blur(8px);
      animation: zy-pop-in 0.14s ease-out;
      user-select: none;
    }

    .zy-trigger-btn {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      border: none;
      background: transparent;
      color: #1e293b;
      font-family: inherit;
      font-size: 12px;
      font-weight: 600;
      line-height: 1;
      padding: 6px 9px;
      border-radius: 999px;
      cursor: pointer;
      transition: background-color 0.15s ease, color 0.15s ease;
    }

    .zy-trigger-btn:hover {
      background: #eff6ff;
      color: #1d4ed8;
    }

    .zy-trigger-btn.zy-trigger-primary {
      background: linear-gradient(135deg, #2563eb, #4f46e5);
      color: #ffffff;
    }

    .zy-trigger-btn.zy-trigger-primary:hover {
      filter: brightness(1.06);
      color: #ffffff;
    }

    .zy-trigger-divider {
      width: 1px;
      height: 14px;
      background: #e2e8f0;
      margin: 0 1px;
    }

    /* Main Floating Card */
    .zy-card {
      position: fixed;
      z-index: 2147483647;
      width: 372px;
      max-width: calc(100vw - 24px);
      max-height: min(470px, calc(100vh - 24px));
      display: flex;
      flex-direction: column;
      background: #ffffff;
      color: #0f172a;
      border: 1px solid #e2e8f0;
      border-radius: 13px;
      box-shadow: 0 18px 42px rgba(15, 23, 42, 0.18), 0 4px 12px rgba(15, 23, 42, 0.08);
      overflow: hidden;
      font-size: 13px;
      line-height: 1.55;
      animation: zy-pop-in 0.16s ease-out;
    }

    .zy-card-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 9px 11px;
      background: #f8fafc;
      border-bottom: 1px solid #e2e8f0;
      cursor: grab;
      user-select: none;
    }

    .zy-card-header:active {
      cursor: grabbing;
    }

    .zy-header-left {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }

    .zy-brand-badge {
      width: 22px;
      height: 22px;
      border-radius: 6px;
      background: linear-gradient(135deg, #2563eb, #4f46e5);
      color: #ffffff;
      font-size: 10.5px;
      font-weight: 800;
      letter-spacing: 0.02em;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }

    .zy-mode-tabs {
      display: inline-flex;
      background: #e2e8f0;
      padding: 2px;
      border-radius: 7px;
      gap: 2px;
    }

    .zy-mode-tab {
      border: none;
      background: transparent;
      color: #475569;
      font-family: inherit;
      font-size: 12px;
      font-weight: 600;
      padding: 4px 10px;
      border-radius: 5px;
      cursor: pointer;
      transition: all 0.15s ease;
    }

    .zy-mode-tab.active {
      background: #ffffff;
      color: #2563eb;
      box-shadow: 0 1px 2px rgba(15, 23, 42, 0.08);
    }

    .zy-header-actions {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      flex-shrink: 0;
    }

    .zy-icon-btn {
      width: 26px;
      height: 26px;
      border: none;
      border-radius: 6px;
      background: transparent;
      color: #64748b;
      font-size: 13px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      transition: background-color 0.15s ease, color 0.15s ease;
    }

    .zy-icon-btn:hover {
      background: #e2e8f0;
      color: #0f172a;
    }

    .zy-icon-btn.active {
      background: #dbeafe;
      color: #2563eb;
    }

    /* Source text bar */
    .zy-source-box {
      padding: 8px 12px;
      background: #f8fafc;
      border-bottom: 1px solid #f1f5f9;
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 8px;
    }

    .zy-source-text {
      font-size: 12px;
      color: #475569;
      line-height: 1.45;
      word-break: break-word;
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
      cursor: pointer;
    }

    .zy-source-text.expanded {
      display: block;
      -webkit-line-clamp: unset;
    }

    .zy-context-badge {
      flex-shrink: 0;
      font-size: 10.5px;
      font-weight: 600;
      color: #1d4ed8;
      background: #eff6ff;
      border: 1px solid #bfdbfe;
      padding: 1px 6px;
      border-radius: 999px;
      margin-top: 1px;
    }

    /* Body */
    .zy-card-body {
      padding: 12px;
      overflow-y: auto;
      flex: 1;
      min-height: 82px;
    }

    .zy-loading {
      display: flex;
      align-items: center;
      gap: 8px;
      color: #64748b;
      font-size: 12.5px;
      padding: 14px 2px;
    }

    .zy-spinner {
      width: 15px;
      height: 15px;
      border: 2px solid #cbd5e1;
      border-top-color: #2563eb;
      border-radius: 50%;
      animation: zy-spin 0.75s linear infinite;
      flex-shrink: 0;
    }

    .zy-error-box {
      background: #fef2f2;
      border: 1px solid #fecaca;
      color: #991b1b;
      border-radius: 8px;
      padding: 9px 10px;
      font-size: 12.5px;
      line-height: 1.5;
    }

    .zy-retry-btn {
      margin-top: 8px;
      border: 1px solid #fca5a5;
      background: #ffffff;
      color: #b91c1c;
      border-radius: 6px;
      padding: 4px 10px;
      font-family: inherit;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }

    .zy-retry-btn:hover {
      background: #fee2e2;
    }

    /* Translate mode content */
    .zy-phonetic {
      display: inline-block;
      font-size: 12px;
      color: #4f46e5;
      background: #eef2ff;
      padding: 2px 7px;
      border-radius: 5px;
      margin-bottom: 7px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    }

    .zy-main-translation {
      font-size: 14.5px;
      font-weight: 500;
      color: #0f172a;
      line-height: 1.65;
      white-space: pre-wrap;
      word-break: break-word;
    }

    .zy-alt-list {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-top: 9px;
    }

    .zy-alt-chip {
      font-size: 11.5px;
      color: #334155;
      background: #f1f5f9;
      border: 1px solid #e2e8f0;
      border-radius: 6px;
      padding: 2px 8px;
    }

    .zy-cta-explain {
      margin-top: 12px;
      width: 100%;
      border: 1px dashed #bfdbfe;
      background: #f8fafc;
      color: #2563eb;
      border-radius: 8px;
      padding: 6px 10px;
      font-family: inherit;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      text-align: center;
      transition: background-color 0.15s ease;
    }

    .zy-cta-explain:hover {
      background: #eff6ff;
    }

    /* Explain mode sections */
    .zy-section {
      margin-bottom: 11px;
    }

    .zy-section:last-child {
      margin-bottom: 0;
    }

    .zy-section-title {
      font-size: 11.5px;
      font-weight: 700;
      color: #64748b;
      margin-bottom: 5px;
      display: flex;
      align-items: center;
      gap: 5px;
    }

    .zy-section-title::before {
      content: "";
      width: 3px;
      height: 11px;
      border-radius: 2px;
      background: #2563eb;
      display: inline-block;
    }

    .zy-explain-trans {
      background: #eff6ff;
      border: 1px solid #dbeafe;
      color: #0f172a;
      border-radius: 8px;
      padding: 8px 10px;
      font-size: 13.5px;
      font-weight: 500;
      line-height: 1.6;
      white-space: pre-wrap;
      word-break: break-word;
    }

    .zy-explain-text {
      font-size: 13px;
      color: #1e293b;
      line-height: 1.65;
      white-space: pre-wrap;
      word-break: break-word;
    }

    .zy-kp-list {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }

    .zy-kp-item {
      background: #f8fafc;
      border: 1px solid #e2e8f0;
      border-radius: 8px;
      padding: 7px 9px;
      font-size: 12.5px;
      line-height: 1.55;
    }

    .zy-kp-term {
      display: inline-block;
      font-weight: 700;
      color: #1d4ed8;
      margin-right: 6px;
    }

    .zy-kp-note {
      color: #334155;
    }

    .zy-example-box {
      border-left: 3px solid #94a3b8;
      background: #f8fafc;
      padding: 6px 9px;
      border-radius: 0 6px 6px 0;
      font-size: 12.5px;
      color: #334155;
      line-height: 1.55;
      white-space: pre-wrap;
      word-break: break-word;
    }

    /* Footer */
    .zy-card-footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 7px 11px;
      background: #f8fafc;
      border-top: 1px solid #e2e8f0;
      font-size: 11px;
      color: #64748b;
    }

    .zy-footer-actions {
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }

    .zy-foot-btn {
      border: 1px solid #cbd5e1;
      background: #ffffff;
      color: #334155;
      border-radius: 6px;
      padding: 3px 8px;
      font-family: inherit;
      font-size: 11.5px;
      font-weight: 500;
      cursor: pointer;
      transition: background-color 0.15s ease, color 0.15s ease;
    }

    .zy-foot-btn:hover {
      background: #eff6ff;
      border-color: #93c5fd;
      color: #1d4ed8;
    }

    @keyframes zy-spin {
      to {
        transform: rotate(360deg);
      }
    }

    @keyframes zy-pop-in {
      from {
        opacity: 0;
        transform: translateY(4px) scale(0.98);
      }
      to {
        opacity: 1;
        transform: translateY(0) scale(1);
      }
    }

    @media (prefers-color-scheme: dark) {
      .zy-trigger {
        background: rgba(15, 23, 42, 0.94);
        border-color: rgba(148, 163, 184, 0.22);
      }

      .zy-trigger-btn {
        color: #e2e8f0;
      }

      .zy-trigger-btn:hover {
        background: rgba(59, 130, 246, 0.2);
        color: #93c5fd;
      }

      .zy-trigger-divider {
        background: #334155;
      }

      .zy-card {
        background: #0f172a;
        color: #f1f5f9;
        border-color: #334155;
        box-shadow: 0 20px 44px rgba(0, 0, 0, 0.5);
      }

      .zy-card-header,
      .zy-source-box,
      .zy-card-footer {
        background: #1e293b;
        border-color: #334155;
      }

      .zy-mode-tabs {
        background: #0f172a;
      }

      .zy-mode-tab {
        color: #94a3b8;
      }

      .zy-mode-tab.active {
        background: #334155;
        color: #93c5fd;
      }

      .zy-icon-btn {
        color: #94a3b8;
      }

      .zy-icon-btn:hover {
        background: #334155;
        color: #f8fafc;
      }

      .zy-icon-btn.active {
        background: rgba(59, 130, 246, 0.25);
        color: #93c5fd;
      }

      .zy-source-text {
        color: #cbd5e1;
      }

      .zy-context-badge {
        background: rgba(59, 130, 246, 0.2);
        border-color: rgba(96, 165, 250, 0.35);
        color: #93c5fd;
      }

      .zy-phonetic {
        background: rgba(99, 102, 241, 0.22);
        color: #a5b4fc;
      }

      .zy-main-translation {
        color: #f8fafc;
      }

      .zy-alt-chip {
        background: #1e293b;
        border-color: #334155;
        color: #cbd5e1;
      }

      .zy-cta-explain {
        background: #1e293b;
        border-color: #334155;
        color: #93c5fd;
      }

      .zy-cta-explain:hover {
        background: rgba(59, 130, 246, 0.16);
      }

      .zy-explain-trans {
        background: rgba(59, 130, 246, 0.14);
        border-color: rgba(96, 165, 250, 0.3);
        color: #f8fafc;
      }

      .zy-explain-text {
        color: #e2e8f0;
      }

      .zy-kp-item,
      .zy-example-box {
        background: #1e293b;
        border-color: #334155;
      }

      .zy-kp-term {
        color: #93c5fd;
      }

      .zy-kp-note,
      .zy-example-box {
        color: #cbd5e1;
      }

      .zy-error-box {
        background: rgba(153, 27, 27, 0.25);
        border-color: rgba(248, 113, 113, 0.35);
        color: #fecaca;
      }

      .zy-retry-btn {
        background: #1e293b;
        border-color: #f87171;
        color: #fecaca;
      }

      .zy-foot-btn {
        background: #0f172a;
        border-color: #475569;
        color: #e2e8f0;
      }

      .zy-foot-btn:hover {
        background: #334155;
        border-color: #60a5fa;
        color: #93c5fd;
      }
    }
  `;

  function ensureShadowUI() {
    if (hostEl && hostEl.isConnected && shadowRoot) return;

    hostEl = document.createElement("div");
    hostEl.id = "zy-selection-host";
    hostEl.setAttribute("translate", "no");
    shadowRoot = hostEl.attachShadow({ mode: "open" });

    const styleEl = document.createElement("style");
    styleEl.textContent = SHADOW_STYLES;
    shadowRoot.appendChild(styleEl);

    // Build trigger pill
    triggerEl = document.createElement("div");
    triggerEl.className = "zy-trigger zy-hidden";
    triggerEl.innerHTML = `
      <button type="button" class="zy-trigger-btn zy-trigger-primary" data-mode="translate" title="划词翻译">ZY 译</button>
      <span class="zy-trigger-divider"></span>
      <button type="button" class="zy-trigger-btn" data-mode="explain" title="结合上下文精讲">精讲</button>
    `;
    triggerEl.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    triggerEl.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-mode]");
      if (!btn || !pendingSelection) return;
      e.preventDefault();
      e.stopPropagation();
      const mode = btn.dataset.mode === "explain" ? "explain" : "translate";
      openCardForSelection(pendingSelection, mode);
    });
    shadowRoot.appendChild(triggerEl);

    // Build main card
    cardEl = document.createElement("div");
    cardEl.className = "zy-card zy-hidden";
    cardEl.innerHTML = `
      <div class="zy-card-header" id="zy-drag-handle">
        <div class="zy-header-left">
          <span class="zy-brand-badge">ZY</span>
          <div class="zy-mode-tabs">
            <button type="button" class="zy-mode-tab" data-tab="translate">划词翻译</button>
            <button type="button" class="zy-mode-tab" data-tab="explain">语境精讲</button>
          </div>
        </div>
        <div class="zy-header-actions">
          <button type="button" class="zy-icon-btn" id="zy-pin-btn" title="固定窗口（点击外部不关闭）">📌</button>
          <button type="button" class="zy-icon-btn" id="zy-close-btn" title="关闭 (Esc)">✕</button>
        </div>
      </div>
      <div class="zy-source-box">
        <div class="zy-source-text" id="zy-source-text" title="点击展开/收起选中原文"></div>
        <span class="zy-context-badge zy-hidden" id="zy-context-badge">含上下文</span>
      </div>
      <div class="zy-card-body" id="zy-card-body"></div>
      <div class="zy-card-footer">
        <span id="zy-meta-text">ZY Translate</span>
        <div class="zy-footer-actions">
          <button type="button" class="zy-foot-btn" id="zy-refresh-btn">重新生成</button>
          <button type="button" class="zy-foot-btn" id="zy-copy-btn">复制</button>
        </div>
      </div>
    `;

    cardEl.addEventListener("mousedown", (e) => {
      e.stopPropagation();
    });

    cardEl.querySelectorAll(".zy-mode-tab").forEach((tabBtn) => {
      tabBtn.addEventListener("click", () => {
        if (!activeSession) return;
        const nextMode = tabBtn.dataset.tab === "explain" ? "explain" : "translate";
        switchCardMode(nextMode);
      });
    });

    cardEl.querySelector("#zy-source-text").addEventListener("click", (e) => {
      e.currentTarget.classList.toggle("expanded");
    });

    cardEl.querySelector("#zy-pin-btn").addEventListener("click", (e) => {
      isPinned = !isPinned;
      e.currentTarget.classList.toggle("active", isPinned);
    });

    cardEl.querySelector("#zy-close-btn").addEventListener("click", () => {
      hideCard();
    });

    cardEl.querySelector("#zy-refresh-btn").addEventListener("click", () => {
      if (!activeSession) return;
      runQueryForMode(activeSession, activeSession.mode, true);
    });

    cardEl.querySelector("#zy-copy-btn").addEventListener("click", async () => {
      if (!activeSession) return;
      const copyText = buildCopyText(activeSession, activeSession.mode);
      if (!copyText) return;
      const btn = cardEl.querySelector("#zy-copy-btn");
      try {
        await navigator.clipboard.writeText(copyText);
        btn.textContent = "已复制 ✓";
        setTimeout(() => {
          btn.textContent = "复制";
        }, 1500);
      } catch {
        btn.textContent = "复制失败";
        setTimeout(() => {
          btn.textContent = "复制";
        }, 1500);
      }
    });

    // Dragging support on header
    const dragHandle = cardEl.querySelector("#zy-drag-handle");
    dragHandle.addEventListener("pointerdown", (e) => {
      if (e.target.closest("button")) return;
      dragging = true;
      const rect = cardEl.getBoundingClientRect();
      dragOffsetX = e.clientX - rect.left;
      dragOffsetY = e.clientY - rect.top;
      dragHandle.setPointerCapture?.(e.pointerId);
      e.preventDefault();
    });
    dragHandle.addEventListener("pointermove", (e) => {
      if (!dragging) return;
      const cardRect = cardEl.getBoundingClientRect();
      const maxLeft = Math.max(8, window.innerWidth - cardRect.width - 8);
      const maxTop = Math.max(8, window.innerHeight - cardRect.height - 8);
      const left = Math.max(8, Math.min(maxLeft, e.clientX - dragOffsetX));
      const top = Math.max(8, Math.min(maxTop, e.clientY - dragOffsetY));
      cardEl.style.left = `${left}px`;
      cardEl.style.top = `${top}px`;
    });
    dragHandle.addEventListener("pointerup", () => {
      dragging = false;
    });
    dragHandle.addEventListener("pointercancel", () => {
      dragging = false;
    });

    shadowRoot.appendChild(cardEl);
    (document.documentElement || document.body).appendChild(hostEl);
  }

  function isEventInsideHost(e) {
    if (!hostEl) return false;
    const path = typeof e.composedPath === "function" ? e.composedPath() : [];
    return path.includes(hostEl) || e.target === hostEl;
  }

  function isEditableTarget(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    const tag = el.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
    if (el.isContentEditable) return true;
    return Boolean(el.closest?.("input, textarea, [contenteditable='true'], [contenteditable='']"));
  }

  function extractCleanTextFromElement(el) {
    let text = "";
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        if (parent.closest(".bt-translation, script, style, noscript, svg")) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    let cur;
    while ((cur = walker.nextNode())) {
      text += cur.nodeValue;
    }
    return text.replace(/\s+/g, " ").trim();
  }

  function extractContextFromRange(range, selectedText) {
    if (!range) return "";
    let node = range.commonAncestorContainer;
    if (node.nodeType === Node.TEXT_NODE) {
      node = node.parentElement;
    }
    if (!node || node.nodeType !== Node.ELEMENT_NODE) return "";

    const container =
      node.closest?.(
        "p, li, blockquote, dd, dt, td, th, h1, h2, h3, h4, h5, h6, figcaption, article, section, div"
      ) || node;

    const full = extractCleanTextFromElement(container);
    if (!full || full.length <= selectedText.length + 6) {
      return "";
    }

    const idx = full.indexOf(selectedText);
    if (idx === -1) {
      return full.slice(0, 420);
    }

    const windowRadius = 190;
    const start = Math.max(0, idx - windowRadius);
    const end = Math.min(full.length, idx + selectedText.length + windowRadius);
    const prefix = start > 0 ? "..." : "";
    const suffix = end < full.length ? "..." : "";
    return `${prefix}${full.slice(start, end).trim()}${suffix}`;
  }

  function getSelectionSnapshot(fallbackText = "") {
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0 && !sel.isCollapsed) {
      const text = sel.toString().replace(/\s+/g, " ").trim();
      if (text && text.length <= 1500) {
        const range = sel.getRangeAt(0);
        const rect = range.getBoundingClientRect();
        const anchorEl =
          range.commonAncestorContainer.nodeType === Node.TEXT_NODE
            ? range.commonAncestorContainer.parentElement
            : range.commonAncestorContainer;
        const context = extractContextFromRange(range, text);
        return {
          text,
          context,
          rect:
            rect && (rect.width > 0 || rect.height > 0)
              ? {
                  left: rect.left,
                  right: rect.right,
                  top: rect.top,
                  bottom: rect.bottom,
                  width: rect.width,
                  height: rect.height
                }
              : null,
          anchorEl
        };
      }
    }

    const cleanFallback = String(fallbackText || "").replace(/\s+/g, " ").trim();
    if (cleanFallback) {
      return {
        text: cleanFallback.slice(0, 1500),
        context: "",
        rect: null,
        anchorEl: null
      };
    }
    return null;
  }

  function hideTrigger() {
    if (triggerEl) {
      triggerEl.classList.add("zy-hidden");
    }
  }

  function hideCard() {
    if (cardEl) {
      cardEl.classList.add("zy-hidden");
    }
    activeSession = null;
  }

  function positionTrigger(rect, mouseEvent) {
    ensureShadowUI();
    triggerEl.classList.remove("zy-hidden");

    const pillRect = triggerEl.getBoundingClientRect();
    const pillW = pillRect.width || 112;
    const pillH = pillRect.height || 30;

    let anchorX = mouseEvent ? mouseEvent.clientX : rect.right;
    let anchorBottom = rect ? rect.bottom : mouseEvent?.clientY || 120;
    let anchorTop = rect ? rect.top : mouseEvent?.clientY || 120;

    let left = anchorX - pillW / 2;
    let top = anchorBottom + 8;

    if (top + pillH > window.innerHeight - 10) {
      top = Math.max(10, anchorTop - pillH - 8);
    }
    left = Math.max(10, Math.min(window.innerWidth - pillW - 10, left));

    triggerEl.style.left = `${Math.round(left)}px`;
    triggerEl.style.top = `${Math.round(top)}px`;
  }

  function positionCard(rect) {
    ensureShadowUI();
    cardEl.classList.remove("zy-hidden");

    const cardWidth = Math.min(372, window.innerWidth - 24);
    const estHeight = 290;

    let left;
    let top;

    if (rect) {
      left = rect.left;
      top = rect.bottom + 10;
      if (top + estHeight > window.innerHeight - 12) {
        top = Math.max(12, rect.top - estHeight - 10);
      }
    } else {
      left = (window.innerWidth - cardWidth) / 2;
      top = Math.max(24, window.innerHeight * 0.2);
    }

    left = Math.max(12, Math.min(window.innerWidth - cardWidth - 12, left));
    top = Math.max(12, Math.min(window.innerHeight - 160, top));

    cardEl.style.left = `${Math.round(left)}px`;
    cardEl.style.top = `${Math.round(top)}px`;
  }

  function keepCardInViewport() {
    if (!cardEl || cardEl.classList.contains("zy-hidden")) return;
    const rect = cardEl.getBoundingClientRect();
    let left = rect.left;
    let top = rect.top;
    if (rect.bottom > window.innerHeight - 12) {
      top = Math.max(12, window.innerHeight - rect.height - 12);
    }
    if (rect.right > window.innerWidth - 12) {
      left = Math.max(12, window.innerWidth - rect.width - 12);
    }
    cardEl.style.left = `${Math.round(left)}px`;
    cardEl.style.top = `${Math.round(top)}px`;
  }

  function buildCopyText(session, mode) {
    const res = session.results[mode];
    if (!res?.data) return "";
    const d = res.data;
    if (mode === "translate") {
      const lines = [];
      if (d.phonetic) lines.push(d.phonetic);
      if (d.translation) lines.push(d.translation);
      if (Array.isArray(d.alternatives) && d.alternatives.length > 0) {
        lines.push(`常见释义：${d.alternatives.join("；")}`);
      }
      return lines.join("\n").trim();
    }

    const lines = [];
    if (d.translation) lines.push(`【精准译文】\n${d.translation}`);
    if (d.contextMeaning) lines.push(`【语境解析】\n${d.contextMeaning}`);
    if (Array.isArray(d.keyPoints) && d.keyPoints.length > 0) {
      lines.push(
        `【词汇与句法亮点】\n${d.keyPoints
          .map((kp) => `- ${kp.term ? `${kp.term}：` : ""}${kp.note}`)
          .join("\n")}`
      );
    }
    if (d.example) lines.push(`【实用例句】\n${d.example}`);
    return lines.join("\n\n").trim();
  }

  function renderCard(session) {
    if (!activeSession || activeSession.id !== session.id) return;

    const mode = session.mode;
    cardEl.querySelectorAll(".zy-mode-tab").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.tab === mode);
    });

    const sourceEl = cardEl.querySelector("#zy-source-text");
    sourceEl.textContent = session.text;

    const ctxBadge = cardEl.querySelector("#zy-context-badge");
    ctxBadge.classList.toggle("zy-hidden", !session.context);

    const bodyEl = cardEl.querySelector("#zy-card-body");
    const metaEl = cardEl.querySelector("#zy-meta-text");
    bodyEl.innerHTML = "";

    if (session.loading[mode]) {
      const loading = document.createElement("div");
      loading.className = "zy-loading";
      const spinner = document.createElement("span");
      spinner.className = "zy-spinner";
      const label = document.createElement("span");
      label.textContent =
        mode === "explain" ? "正在结合上下文深度精讲..." : "正在翻译选中内容...";
      loading.appendChild(spinner);
      loading.appendChild(label);
      bodyEl.appendChild(loading);
      metaEl.textContent = "请求中...";
      return;
    }

    if (session.errors[mode]) {
      const errBox = document.createElement("div");
      errBox.className = "zy-error-box";
      const errText = document.createElement("div");
      errText.textContent = session.errors[mode];
      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "zy-retry-btn";
      retryBtn.textContent = "点击重试";
      retryBtn.addEventListener("click", () => {
        runQueryForMode(session, mode, true);
      });
      errBox.appendChild(errText);
      errBox.appendChild(retryBtn);
      bodyEl.appendChild(errBox);
      metaEl.textContent = "请求失败";
      return;
    }

    const res = session.results[mode];
    if (!res?.data) {
      metaEl.textContent = "ZY Translate";
      return;
    }

    const d = res.data;

    if (mode === "translate") {
      if (d.phonetic) {
        const phoneticEl = document.createElement("div");
        phoneticEl.className = "zy-phonetic";
        phoneticEl.textContent = d.phonetic;
        bodyEl.appendChild(phoneticEl);
      }

      const transEl = document.createElement("div");
      transEl.className = "zy-main-translation";
      transEl.textContent = d.translation || "未获取到译文";
      bodyEl.appendChild(transEl);

      if (Array.isArray(d.alternatives) && d.alternatives.length > 0) {
        const altWrap = document.createElement("div");
        altWrap.className = "zy-alt-list";
        for (const alt of d.alternatives) {
          const chip = document.createElement("span");
          chip.className = "zy-alt-chip";
          chip.textContent = alt;
          altWrap.appendChild(chip);
        }
        bodyEl.appendChild(altWrap);
      }

      const cta = document.createElement("button");
      cta.type = "button";
      cta.className = "zy-cta-explain";
      cta.textContent = "想结合上下文深入理解？切换到「语境精讲」 →";
      cta.addEventListener("click", () => switchCardMode("explain"));
      bodyEl.appendChild(cta);
    } else {
      if (d.translation) {
        const sec = createSection("精准译文");
        const box = document.createElement("div");
        box.className = "zy-explain-trans";
        box.textContent = d.translation;
        sec.appendChild(box);
        bodyEl.appendChild(sec);
      }

      if (d.contextMeaning) {
        const sec = createSection("语境解析");
        const p = document.createElement("div");
        p.className = "zy-explain-text";
        p.textContent = d.contextMeaning;
        sec.appendChild(p);
        bodyEl.appendChild(sec);
      }

      if (Array.isArray(d.keyPoints) && d.keyPoints.length > 0) {
        const sec = createSection("词汇与句法亮点");
        const list = document.createElement("div");
        list.className = "zy-kp-list";
        for (const kp of d.keyPoints) {
          const item = document.createElement("div");
          item.className = "zy-kp-item";
          if (kp.term) {
            const termEl = document.createElement("span");
            termEl.className = "zy-kp-term";
            termEl.textContent = kp.term;
            item.appendChild(termEl);
          }
          if (kp.note) {
            const noteEl = document.createElement("span");
            noteEl.className = "zy-kp-note";
            noteEl.textContent = kp.note;
            item.appendChild(noteEl);
          }
          list.appendChild(item);
        }
        sec.appendChild(list);
        bodyEl.appendChild(sec);
      }

      if (d.example) {
        const sec = createSection("实用例句");
        const ex = document.createElement("div");
        ex.className = "zy-example-box";
        ex.textContent = d.example;
        sec.appendChild(ex);
        bodyEl.appendChild(sec);
      }
    }

    if (res.cached) {
      metaEl.textContent = "缓存命中";
    } else {
      const parts = [];
      if (res.latencyMs) parts.push(`${(res.latencyMs / 1000).toFixed(1)}s`);
      if (res.usage?.totalTokens) parts.push(`${res.usage.totalTokens} tokens`);
      metaEl.textContent = parts.length > 0 ? parts.join(" · ") : "ZY Translate";
    }

    requestAnimationFrame(keepCardInViewport);
  }

  function createSection(titleText) {
    const sec = document.createElement("div");
    sec.className = "zy-section";
    const title = document.createElement("div");
    title.className = "zy-section-title";
    title.textContent = titleText;
    sec.appendChild(title);
    return sec;
  }

  async function runQueryForMode(session, mode, forceRefresh = false) {
    if (!chrome?.runtime?.id) {
      session.errors[mode] = "扩展已重载，请刷新当前页面后再试。";
      session.loading[mode] = false;
      renderCard(session);
      return;
    }

    session.loading[mode] = true;
    session.errors[mode] = "";
    renderCard(session);

    try {
      const res = await chrome.runtime.sendMessage({
        type: "SELECTION_QUERY",
        text: session.text,
        context: session.context,
        mode,
        forceRefresh
      });
      if (!activeSession || activeSession.id !== session.id) return;

      if (!res?.ok) {
        throw new Error(res?.error || "请求失败");
      }
      session.results[mode] = res;
      session.errors[mode] = "";
    } catch (err) {
      if (!activeSession || activeSession.id !== session.id) return;
      session.errors[mode] = err?.message || String(err);
    } finally {
      if (activeSession && activeSession.id === session.id) {
        session.loading[mode] = false;
        renderCard(session);
      }
    }
  }

  function switchCardMode(nextMode) {
    if (!activeSession) return;
    activeSession.mode = nextMode;
    renderCard(activeSession);
    if (!activeSession.results[nextMode] && !activeSession.loading[nextMode]) {
      runQueryForMode(activeSession, nextMode, false);
    }
  }

  function openCardForSelection(snapshot, mode = "translate") {
    if (!snapshot?.text) return;
    hideTrigger();
    ensureShadowUI();

    const session = {
      id: ++sessionSeq,
      text: snapshot.text,
      context: snapshot.context || "",
      mode,
      results: { translate: null, explain: null },
      loading: { translate: false, explain: false },
      errors: { translate: "", explain: "" }
    };
    activeSession = session;

    cardEl.querySelector("#zy-source-text").classList.remove("expanded");
    positionCard(snapshot.rect);
    runQueryForMode(session, mode, false);
  }

  // Event Listeners
  document.addEventListener(
    "mouseup",
    (e) => {
      if (e.button !== 0) return;
      if (isEventInsideHost(e)) return;
      if (!selectionEnabled) return;

      clearTimeout(selectionTimer);
      selectionTimer = setTimeout(() => {
        const snapshot = getSelectionSnapshot();
        if (!snapshot || !snapshot.text || isEditableTarget(snapshot.anchorEl)) {
          pendingSelection = null;
          hideTrigger();
          return;
        }
        // Ignore pure punctuation / whitespace / single symbol
        if (!/[\p{L}\p{N}]/u.test(snapshot.text)) {
          pendingSelection = null;
          hideTrigger();
          return;
        }
        pendingSelection = snapshot;
        positionTrigger(snapshot.rect, e);
      }, 30);
    },
    true
  );

  document.addEventListener(
    "mousedown",
    (e) => {
      if (isEventInsideHost(e)) return;
      hideTrigger();
      if (!isPinned && cardEl && !cardEl.classList.contains("zy-hidden")) {
        hideCard();
      }
    },
    true
  );

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      hideTrigger();
      if (cardEl && !cardEl.classList.contains("zy-hidden")) {
        hideCard();
      }
    }
  });

  // Hide trigger when scrolling so it doesn't float detached from selection
  window.addEventListener(
    "scroll",
    () => {
      hideTrigger();
    },
    true
  );

  chrome.runtime.onMessage.addListener((message) => {
    if (!message || message.type !== "OPEN_SELECTION_CARD") return false;
    const mode = message.mode === "explain" ? "explain" : "translate";
    const snapshot = getSelectionSnapshot(message.text || "");
    if (snapshot) {
      openCardForSelection(snapshot, mode);
    }
    return false;
  });

  chrome.storage.local.get({ selectionTranslate: true }).then((stored) => {
    selectionEnabled = stored.selectionTranslate !== false;
  });

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local") return;
    if (changes.selectionTranslate) {
      selectionEnabled = changes.selectionTranslate.newValue !== false;
      if (!selectionEnabled) {
        hideTrigger();
      }
    }
  });
})();
