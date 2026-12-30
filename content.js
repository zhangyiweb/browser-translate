(() => {
  if (window.__BT_IMMERSIVE_LOADED__) return;
  window.__BT_IMMERSIVE_LOADED__ = true;

  function getDefaultLlmConfig() {
    const raw =
      typeof ZY_DEFAULT_LLM_CONFIG !== "undefined" &&
      ZY_DEFAULT_LLM_CONFIG &&
      typeof ZY_DEFAULT_LLM_CONFIG === "object"
        ? ZY_DEFAULT_LLM_CONFIG
        : null;
    return {
      apiEndpoint: typeof raw?.apiEndpoint === "string" ? raw.apiEndpoint.trim() : "",
      model: typeof raw?.model === "string" ? raw.model.trim() : "",
      apiKey: typeof raw?.apiKey === "string" ? raw.apiKey.trim() : ""
    };
  }

  function resolveSettings(stored) {
    const fileLlm = getDefaultLlmConfig();
    const merged = { ...DEFAULT_SETTINGS, ...(stored || {}) };

    let useCustomApi;
    if (typeof stored?.hasCustomApiConfig === "boolean") {
      useCustomApi = stored.hasCustomApiConfig;
    } else {
      useCustomApi = Boolean(
        (stored?.apiEndpoint || "").trim() ||
          (stored?.model || "").trim() ||
          (stored?.apiKey || "").trim()
      );
    }

    if (useCustomApi) {
      merged.apiEndpoint = typeof stored?.apiEndpoint === "string" ? stored.apiEndpoint : "";
      merged.model = typeof stored?.model === "string" ? stored.model : "";
      merged.apiKey = typeof stored?.apiKey === "string" ? stored.apiKey : "";
    } else {
      merged.apiEndpoint = fileLlm.apiEndpoint;
      merged.model = fileLlm.model;
      merged.apiKey = fileLlm.apiKey;
    }

    merged.hasCustomApiConfig = useCustomApi;
    return merged;
  }

  const DEFAULT_SETTINGS = {
    apiEndpoint: "",
    apiKey: "",
    model: "",
    autoTranslate: false,
    styleTheme: "highlight",
    textColor: "",
    accentColor: "",
    batchSize: 1,
    excludedHosts: []
  };

  const BLOCK_TAGS = new Set([
    "P",
    "H1",
    "H2",
    "H3",
    "H4",
    "H5",
    "H6",
    "LI",
    "BLOCKQUOTE",
    "FIGCAPTION",
    "DD",
    "DT",
    "TD",
    "TH",
    "SUMMARY",
    "LABEL",
    "LEGEND",
    "CAPTION",
    "BUTTON"
  ]);

  const COMPACT_UI_TAGS = new Set(["BUTTON", "A"]);

  const TEXT_CONTAINER_ANCESTOR_SELECTOR =
    "p, h1, h2, h3, h4, h5, h6, li, blockquote, figcaption, dd, dt, td, th, summary, label, legend, caption, button";

  const CONTAINER_BLOCK_TAGS = new Set([
    "P",
    "DIV",
    "H1",
    "H2",
    "H3",
    "H4",
    "H5",
    "H6",
    "UL",
    "OL",
    "LI",
    "TABLE",
    "THEAD",
    "TBODY",
    "TR",
    "TD",
    "TH",
    "BLOCKQUOTE",
    "SECTION",
    "ARTICLE",
    "MAIN",
    "NAV",
    "ASIDE",
    "HEADER",
    "FOOTER",
    "PRE",
    "FORM",
    "FIGURE",
    "DL"
  ]);

  const HARD_SKIP_SELECTOR = [
    "script",
    "style",
    "noscript",
    "iframe",
    "svg",
    "canvas",
    "code",
    "pre",
    "kbd",
    "samp",
    "var",
    "textarea",
    "input",
    "select",
    "option",
    "[contenteditable='true']",
    "[contenteditable='']",
    "[translate='no']",
    ".notranslate",
    ".bt-translation",
    "#zy-selection-host"
  ].join(",");

  const isTopFrame = window === window.top;
  let topHost = window.location.hostname || "local-file";
  let topLang = (document.documentElement.lang || "").toLowerCase();

  let rawStoredSettings = {};
  let settings = { ...DEFAULT_SETTINGS };
  let isActive = false;
  let sessionId = 0;

  let intersectionObserver = null;
  let mutationObserver = null;
  let mutationTimer = null;
  let batchTimer = null;
  let lastErrorNoticeAt = 0;

  // Port connection to MV3 Service Worker
  let bgPort = null;
  let portPingTimer = null;
  let requestSeq = 0;
  const inFlightRequests = new Map(); // requestId -> { batch, sessionId, timer, retried }

  // Track elements & stats
  let elementMeta = new WeakMap(); // el -> { status: 'queued'|'translating'|'done'|'error', sourceText, node }
  let pendingSet = new WeakSet();
  const pendingQueue = [];
  const trackedIncomplete = new Set(); // Elements currently queued/translating so stopTranslation can cleanly revert them
  let stats = { total: 0, done: 0, inFlight: 0, errors: 0 };
  let pageTokens = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };

  function reportNotice(text, type = "info") {
    if (!text) return;
    try {
      chrome.runtime
        .sendMessage({ type: "REPORT_TAB_NOTICE", text, level: type })
        .catch?.(() => {});
    } catch {
      // ignore if extension context invalidated
    }
  }

  // --- Long-lived Port Management ---
  function startPortKeepalive() {
    if (portPingTimer) return;
    portPingTimer = setInterval(() => {
      if (inFlightRequests.size === 0 || !bgPort) {
        clearInterval(portPingTimer);
        portPingTimer = null;
        return;
      }
      try {
        bgPort.postMessage({ type: "PING" });
      } catch {
        // Disconnect handler will recover
      }
    }, 18000);
  }

  function ensurePort() {
    if (bgPort) return bgPort;
    if (!chrome?.runtime?.id) {
      throw new Error("扩展已更新或重载，请刷新当前网页");
    }

    const port = chrome.runtime.connect({ name: "bt-translate" });
    bgPort = port;

    port.onMessage.addListener((msg) => {
      if (!msg || msg.type !== "TRANSLATE_RESULT") return;
      const entry = inFlightRequests.get(msg.requestId);
      if (!entry) return;

      clearTimeout(entry.timer);
      inFlightRequests.delete(msg.requestId);

      if (entry.sessionId !== sessionId) {
        stats.inFlight = Math.max(0, stats.inFlight - entry.batch.length);
        return;
      }

      if (msg.ok) {
        if (msg.usage) {
          pageTokens.promptTokens += msg.usage.promptTokens || 0;
          pageTokens.completionTokens += msg.usage.completionTokens || 0;
          pageTokens.totalTokens += msg.usage.totalTokens || 0;
        }
        finishBatchSuccess(entry.batch, msg.translations || []);
      } else {
        finishBatchError(entry.batch, msg.error || "翻译服务返回错误");
      }
    });

    port.onDisconnect.addListener(() => {
      if (bgPort === port) {
        bgPort = null;
      }
      if (portPingTimer) {
        clearInterval(portPingTimer);
        portPingTimer = null;
      }

      // Recover or fail any in-flight batches immediately so nothing stays stuck on "翻译中..."
      const stranded = Array.from(inFlightRequests.entries());
      inFlightRequests.clear();

      const contextAlive = Boolean(chrome?.runtime?.id);
      for (const [, entry] of stranded) {
        clearTimeout(entry.timer);
        if (entry.sessionId !== sessionId) {
          stats.inFlight = Math.max(0, stats.inFlight - entry.batch.length);
          continue;
        }

        if (contextAlive && !entry.retried && isActive) {
          // Retry once seamlessly if MV3 service worker briefly restarted
          stats.inFlight = Math.max(0, stats.inFlight - entry.batch.length);
          sendBatchOverPort(entry.batch, entry.sessionId, true);
        } else {
          const reason = contextAlive
            ? "后台服务连接中断（点击重试）"
            : "扩展已重载，请刷新当前页面";
          finishBatchError(entry.batch, reason);
        }
      }
    });

    return port;
  }

  function finishBatchSuccess(batch, translations) {
    batch.forEach(({ el, meta }, idx) => {
      trackedIncomplete.delete(el);
      const translated = translations[idx];
      if (typeof translated === "string" && translated.trim()) {
        setNodeTranslated(meta.node, translated.trim());
        meta.status = "done";
        stats.done++;
      } else {
        setNodeError(el, meta.node, "未获取到有效译文");
        meta.status = "error";
        stats.errors++;
      }
    });
    stats.inFlight = Math.max(0, stats.inFlight - batch.length);
  }

  function finishBatchError(batch, errorMsg) {
    batch.forEach(({ el, meta }) => {
      trackedIncomplete.delete(el);
      setNodeError(el, meta.node, errorMsg);
      meta.status = "error";
      stats.errors++;
    });
    stats.inFlight = Math.max(0, stats.inFlight - batch.length);

    const now = Date.now();
    if (now - lastErrorNoticeAt > 5000) {
      lastErrorNoticeAt = now;
      reportNotice(`翻译出错：${errorMsg}`, "err");
    }
  }

  function sendBatchOverPort(batch, currentSession, retried = false) {
    stats.inFlight += batch.length;

    const requestId = ++requestSeq;
    const texts = batch.map((item) => item.meta.sourceText);

    // Client-side watchdog guarantees a node can NEVER remain stuck on "翻译中..."
    const watchdogMs = batch.length > 1 ? 45000 : 35000;
    const timer = setTimeout(() => {
      const entry = inFlightRequests.get(requestId);
      if (!entry) return;
      inFlightRequests.delete(requestId);
      if (entry.sessionId !== sessionId) {
        stats.inFlight = Math.max(0, stats.inFlight - entry.batch.length);
        return;
      }
      finishBatchError(entry.batch, "等待大模型响应超时（点击重试）");
    }, watchdogMs);

    inFlightRequests.set(requestId, {
      batch,
      sessionId: currentSession,
      timer,
      retried
    });

    try {
      const port = ensurePort();
      startPortKeepalive();
      port.postMessage({
        type: "TRANSLATE_BATCH",
        requestId,
        texts
      });
    } catch (err) {
      clearTimeout(timer);
      inFlightRequests.delete(requestId);
      finishBatchError(batch, err?.message || String(err));
    }
  }

  // --- DOM Scanning & Language Filtering ---
  function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      Number(style.opacity) === 0
    ) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function extractOriginalText(el) {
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

    let current;
    while ((current = walker.nextNode())) {
      text += current.nodeValue;
    }
    return text.replace(/\s+/g, " ").trim();
  }

  function isTranslatableEnglish(text) {
    if (!text) return false;
    if (text.length > 4500) return false;

    // Skip URLs, emails, pure version numbers, or snake_case identifiers
    if (
      /^(https?:\/\/\S+|[\w.+-]+@[\w.-]+\.[a-z]{2,}|v?\d+(\.\d+)+|[a-z0-9]+_[a-z0-9_]+)$/i.test(
        text
      )
    ) {
      return false;
    }

    if (text.length < 3) return false;

    const latinMatches = text.match(/[A-Za-z]/g) || [];
    const cjkMatches = text.match(/[\u4e00-\u9fff]/g) || [];
    const latinCount = latinMatches.length;
    const cjkCount = cjkMatches.length;

    // Skip text that is already Chinese
    if (cjkCount >= 2 && cjkCount / (cjkCount + latinCount) > 0.25) {
      return false;
    }

    // Require at least one real English word (3+ consecutive letters)
    if (latinCount < 3 || !/[A-Za-z]{3,}/.test(text)) {
      return false;
    }

    const nonSpaceLen = text.replace(/\s+/g, "").length;
    if (nonSpaceLen === 0) return false;

    if (latinCount / nonSpaceLen < 0.35) return false;

    return true;
  }

  function hasBlockChildren(el) {
    for (const child of el.children) {
      if (child.classList.contains("bt-translation")) continue;
      if (CONTAINER_BLOCK_TAGS.has(child.tagName)) {
        return true;
      }
    }
    return false;
  }

  function hasDirectText(el) {
    for (const node of el.childNodes) {
      if (node.nodeType === Node.TEXT_NODE && node.nodeValue.trim().length > 0) {
        return true;
      }
    }
    return false;
  }

  function isPureLinkOrButtonGroup(el) {
    let count = 0;
    for (const child of el.children) {
      if (child.classList.contains("bt-translation")) continue;
      if (child.tagName !== "A" && child.tagName !== "BUTTON") {
        return false;
      }
      count++;
    }
    return count > 0;
  }

  function hasStandaloneUiChildren(el) {
    if (isPureLinkOrButtonGroup(el)) return true;
    for (const child of el.children) {
      if (child.classList.contains("bt-translation")) continue;
      const t = child.tagName;
      if (t === "BUTTON" || t === "LABEL") return true;
      if (t === "A" || t === "SPAN") {
        const display = window.getComputedStyle(child).display;
        if (display && display !== "inline") {
          return true;
        }
      }
    }
    return false;
  }

  function isCandidateElement(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    if (el.matches(HARD_SKIP_SELECTOR) || el.closest(HARD_SKIP_SELECTOR)) {
      return false;
    }

    const tag = el.tagName;
    if (BLOCK_TAGS.has(tag)) {
      if (hasBlockChildren(el)) {
        const innerTextBlocks = el.querySelectorAll(
          "p, h1, h2, h3, h4, h5, h6, li, blockquote, label, button"
        );
        if (innerTextBlocks.length > 0) return false;
      }
    } else if (tag === "DIV") {
      if (hasBlockChildren(el)) return false;
      // If a div only wraps buttons / nav links / block spans without direct text,
      // let each child UI element be translated separately instead of merging their labels.
      if (!hasDirectText(el)) {
        if (hasStandaloneUiChildren(el)) return false;
        if (el.querySelectorAll("span, a").length === 0) return false;
      }
    } else if (tag === "A" || tag === "SPAN") {
      // Never break inline links/spans out of a normal text block
      if (el.parentElement?.closest(TEXT_CONTAINER_ANCESTOR_SELECTOR)) {
        return false;
      }
      if (tag === "SPAN" && el.parentElement?.closest("a")) {
        return false;
      }
      if (hasBlockChildren(el)) return false;

      const parent = el.parentElement;
      if (parent && parent.tagName === "DIV" && hasDirectText(parent)) {
        return false;
      }
      // Allow inline <a> inside nav/header/footer or pure link-bar divs;
      // otherwise skip inline links/spans inside a sentence-div so the div translates as one sentence.
      if (parent && parent.tagName === "DIV") {
        const display = window.getComputedStyle(el).display;
        const isNavLink = tag === "A" && isPureLinkOrButtonGroup(parent);
        if (display === "inline" && !isNavLink) {
          return false;
        }
      }
    } else {
      return false;
    }

    if (!isElementVisible(el)) return false;

    const text = extractOriginalText(el);
    return isTranslatableEnglish(text);
  }

  function collectTranslatableElements(root = document.body) {
    if (!root) return [];
    const selector =
      "p, h1, h2, h3, h4, h5, h6, li, blockquote, figcaption, dd, dt, td, th, summary, label, legend, caption, button, div, a, span";
    const rawList = [];
    if (root.nodeType === Node.ELEMENT_NODE && root.matches(selector)) {
      rawList.push(root);
    }
    rawList.push(...root.querySelectorAll(selector));

    const candidates = [];
    const candidateSet = new Set();

    for (const el of rawList) {
      if (!isCandidateElement(el)) continue;
      candidates.push(el);
      candidateSet.add(el);
    }

    const ancestorsOfCandidates = new Set();
    for (const el of candidates) {
      let parent = el.parentElement;
      while (parent && parent !== root.parentElement) {
        if (candidateSet.has(parent)) {
          ancestorsOfCandidates.add(parent);
        }
        parent = parent.parentElement;
      }
    }

    return candidates.filter((el) => !ancestorsOfCandidates.has(el));
  }

  // --- Rendering Nodes ---
  function isCompactUiElement(el) {
    if (!el) return false;
    if (COMPACT_UI_TAGS.has(el.tagName)) return true;
    return false;
  }

  function getOrCreateTranslationNode(el) {
    const meta = elementMeta.get(el);
    if (meta?.node && meta.node.isConnected) {
      return meta.node;
    }
    const compact = isCompactUiElement(el);
    if (compact) {
      const style = window.getComputedStyle(el);
      const isRowFlex =
        (style.display === "flex" || style.display === "inline-flex") &&
        style.flexDirection !== "column" &&
        !el.querySelector("svg, img");
      if (isRowFlex) {
        el.classList.add("bt-stack-host");
      } else if (style.display === "inline") {
        el.classList.add("bt-inline-host");
      }
    }

    const span = document.createElement("span");
    span.className = "bt-translation";
    span.setAttribute("data-bt-theme", settings.styleTheme || "highlight");
    if (compact) {
      span.setAttribute("data-bt-compact", "true");
    }
    span.setAttribute("translate", "no");
    el.appendChild(span);
    return span;
  }

  function setNodeLoading(node) {
    node.className = "bt-translation bt-loading";
    node.setAttribute("data-bt-theme", settings.styleTheme || "highlight");
    node.innerHTML = `<span class="bt-spinner"></span><span>翻译中...</span>`;
    node.onclick = null;
  }

  function setNodeTranslated(node, translatedText) {
    node.className = "bt-translation";
    node.setAttribute("data-bt-theme", settings.styleTheme || "highlight");
    node.textContent = translatedText;
    node.onclick = null;
  }

  function setNodeError(el, node, errorMsg) {
    node.className = "bt-translation bt-error";
    node.setAttribute("data-bt-theme", settings.styleTheme || "highlight");
    const shortReason = errorMsg && errorMsg.length <= 28 ? errorMsg : "翻译失败（点击重试）";
    node.textContent = shortReason;
    node.title = errorMsg || "点击重试";
    node.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      const meta = elementMeta.get(el);
      if (meta) {
        meta.status = "error";
        stats.errors = Math.max(0, stats.errors - 1);
      }
      enqueueElementForTranslation(el);
    };
  }

  function enqueueElementForTranslation(el) {
    if (!isActive || !el.isConnected) return;
    const existing = elementMeta.get(el);
    if (existing && (existing.status === "translating" || existing.status === "done")) {
      return;
    }
    if (pendingSet.has(el)) return;

    const sourceText = extractOriginalText(el);
    if (!isTranslatableEnglish(sourceText)) return;

    const node = getOrCreateTranslationNode(el);
    setNodeLoading(node);

    const isNew = !existing;
    elementMeta.set(el, { status: "queued", sourceText, node });
    trackedIncomplete.add(el);
    if (isNew) {
      stats.total++;
    }

    pendingSet.add(el);
    pendingQueue.push(el);
    scheduleBatchFlush();
  }

  function scheduleBatchFlush() {
    const maxBatch = Math.max(1, Math.min(10, Number(settings.batchSize) || 1));
    if (pendingQueue.length >= maxBatch) {
      clearTimeout(batchTimer);
      batchTimer = null;
      flushPendingBatches();
      return;
    }
    if (!batchTimer) {
      batchTimer = setTimeout(() => {
        batchTimer = null;
        flushPendingBatches();
      }, 120);
    }
  }

  function flushPendingBatches() {
    if (!isActive || pendingQueue.length === 0) return;

    const maxBatch = Math.max(1, Math.min(10, Number(settings.batchSize) || 1));
    const maxCharsPerBatch = 1600;
    const currentSession = sessionId;

    while (pendingQueue.length > 0) {
      const batch = [];
      let charCount = 0;

      while (pendingQueue.length > 0 && batch.length < maxBatch) {
        const el = pendingQueue[0];
        const meta = elementMeta.get(el);
        const len = meta?.sourceText?.length || 0;
        if (batch.length > 0 && charCount + len > maxCharsPerBatch) {
          break;
        }
        pendingQueue.shift();
        pendingSet.delete(el);
        if (!el.isConnected || !meta) continue;
        meta.status = "translating";
        batch.push({ el, meta });
        charCount += len;
      }

      if (batch.length > 0) {
        sendBatchOverPort(batch, currentSession, false);
      }
    }
  }

  function observeElements(elements) {
    if (!intersectionObserver) {
      intersectionObserver = new IntersectionObserver(
        (entries) => {
          if (!isActive) return;
          for (const entry of entries) {
            if (entry.isIntersecting) {
              intersectionObserver.unobserve(entry.target);
              enqueueElementForTranslation(entry.target);
            }
          }
        },
        {
          root: null,
          rootMargin: "350px 0px",
          threshold: 0.01
        }
      );
    }

    for (const el of elements) {
      const meta = elementMeta.get(el);
      if (meta && (meta.status === "done" || meta.status === "translating")) {
        continue;
      }
      intersectionObserver.observe(el);
    }
  }

  function startMutationObserver() {
    if (mutationObserver || !document.body) return;
    mutationObserver = new MutationObserver((mutations) => {
      if (!isActive) return;
      let hasAddedNodes = false;
      for (const m of mutations) {
        for (const node of m.addedNodes) {
          if (
            node.nodeType === Node.ELEMENT_NODE &&
            !node.classList?.contains("bt-translation")
          ) {
            hasAddedNodes = true;
            break;
          }
        }
        if (hasAddedNodes) break;
      }

      if (hasAddedNodes) {
        clearTimeout(mutationTimer);
        mutationTimer = setTimeout(() => {
          if (!isActive) return;
          const fresh = collectTranslatableElements(document.body);
          observeElements(fresh);
        }, 450);
      }
    });

    mutationObserver.observe(document.body, {
      childList: true,
      subtree: true
    });
  }

  function cancelInFlightWork() {
    sessionId++;

    for (const [, entry] of inFlightRequests.entries()) {
      clearTimeout(entry.timer);
    }
    inFlightRequests.clear();
    stats.inFlight = 0;

    if (bgPort) {
      try {
        bgPort.postMessage({ type: "CANCEL_ALL" });
      } catch {
        // ignore
      }
    }

    pendingQueue.length = 0;
    pendingSet = new WeakSet();

    // Clean up any unfinished loading spinners so re-enabling starts fresh
    for (const el of trackedIncomplete) {
      const meta = elementMeta.get(el);
      if (meta && meta.status !== "done") {
        meta.node?.remove();
        elementMeta.delete(el);
        stats.total = Math.max(0, stats.total - 1);
      }
    }
    trackedIncomplete.clear();
  }

  function stopObservers() {
    if (intersectionObserver) {
      intersectionObserver.disconnect();
      intersectionObserver = null;
    }
    if (mutationObserver) {
      mutationObserver.disconnect();
      mutationObserver = null;
    }
    clearTimeout(mutationTimer);
    clearTimeout(batchTimer);
    batchTimer = null;
  }

  function startTranslation({ silent = false, scanSeq = null } = {}) {
    if (!settings.apiEndpoint?.trim() || !settings.model?.trim()) {
      if (!silent) {
        reportNotice("请先填写接口地址和模型名称", "warn");
      }
      return;
    }

    isActive = true;
    document.documentElement.removeAttribute("data-bt-hidden");

    const elements = collectTranslatableElements(document.body);
    if (scanSeq !== null && scanSeq !== undefined) {
      try {
        chrome.runtime
          .sendMessage({
            type: "FRAME_SCAN_RESULT",
            scanSeq,
            count: elements.length
          })
          .catch?.(() => {});
      } catch {
        // ignore
      }
    } else if (!silent) {
      if (elements.length === 0) {
        reportNotice("当前页面未检测到需要翻译的英文段落", "warn");
      } else {
        reportNotice("已开启 ZY Translate 翻译", "ok");
      }
    }

    observeElements(elements);
    startMutationObserver();
  }

  function stopTranslation({ silent = false } = {}) {
    isActive = false;
    stopObservers();
    cancelInFlightWork();
    document.documentElement.setAttribute("data-bt-hidden", "true");
    if (!silent) {
      reportNotice("已恢复原文显示", "info");
    }
  }

  function toggleTranslation() {
    if (isActive) {
      stopTranslation();
    } else {
      startTranslation();
    }
  }

  function retranslatePage({ silent = false, scanSeq = null } = {}) {
    stopObservers();
    cancelInFlightWork();
    document.querySelectorAll(".bt-translation").forEach((node) => node.remove());
    document
      .querySelectorAll(".bt-stack-host, .bt-inline-host")
      .forEach((el) => el.classList.remove("bt-stack-host", "bt-inline-host"));
    elementMeta = new WeakMap();
    stats = { total: 0, done: 0, inFlight: 0, errors: 0 };
    pageTokens = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    startTranslation({ silent, scanSeq });
  }

  function normalizeHexColor(val) {
    if (typeof val !== "string") return "";
    const trimmed = val.trim();
    return /^#[0-9a-f]{6}$/i.test(trimmed) ? trimmed.toLowerCase() : "";
  }

  function hexToRgb(hex) {
    const clean = hex.slice(1);
    return {
      r: parseInt(clean.slice(0, 2), 16),
      g: parseInt(clean.slice(2, 4), 16),
      b: parseInt(clean.slice(4, 6), 16)
    };
  }

  function applyCustomColors(textColor, accentColor) {
    const root = document.documentElement;
    const validText = normalizeHexColor(textColor);
    const validAccent = normalizeHexColor(accentColor);

    if (validText) {
      root.setAttribute("data-bt-custom-text", "true");
      root.style.setProperty("--bt-text-color", validText);
    } else {
      root.removeAttribute("data-bt-custom-text");
      root.style.removeProperty("--bt-text-color");
    }

    if (validAccent) {
      const { r, g, b } = hexToRgb(validAccent);
      root.style.setProperty("--bt-accent-color", validAccent);
      root.style.setProperty("--bt-accent-bg-highlight", `rgba(${r}, ${g}, ${b}, 0.16)`);
      root.style.setProperty("--bt-accent-bg-highlight-dark", `rgba(${r}, ${g}, ${b}, 0.22)`);
      root.style.setProperty("--bt-accent-bg-quote", `rgba(${r}, ${g}, ${b}, 0.08)`);
      root.style.setProperty("--bt-accent-bg-quote-dark", `rgba(${r}, ${g}, ${b}, 0.15)`);
      root.style.setProperty("--bt-accent-underline", `rgba(${r}, ${g}, ${b}, 0.65)`);
    } else {
      root.style.removeProperty("--bt-accent-color");
      root.style.removeProperty("--bt-accent-bg-highlight");
      root.style.removeProperty("--bt-accent-bg-highlight-dark");
      root.style.removeProperty("--bt-accent-bg-quote");
      root.style.removeProperty("--bt-accent-bg-quote-dark");
      root.style.removeProperty("--bt-accent-underline");
    }
  }

  function applyThemeToExistingNodes(theme) {
    document.querySelectorAll(".bt-translation").forEach((node) => {
      node.setAttribute("data-bt-theme", theme || "highlight");
    });
  }

  function isConfiguredForAutoTranslate() {
    return Boolean((settings.apiEndpoint || "").trim() && (settings.model || "").trim());
  }

  function isCurrentHostExcluded() {
    const list = Array.isArray(settings.excludedHosts) ? settings.excludedHosts : [];
    const localHost = window.location.hostname || "local-file";
    return list.includes(topHost) || list.includes(localHost);
  }

  function isEnglishPage() {
    if (!isTopFrame) {
      if (topLang.startsWith("zh")) return false;
      if (window.innerWidth < 180 || window.innerHeight < 120) return false;
    }

    const htmlLang = (document.documentElement.lang || "").toLowerCase();
    if (htmlLang.startsWith("zh")) return false;

    const candidates = collectTranslatableElements(document.body);
    if (htmlLang.startsWith("en")) {
      return candidates.length >= 1;
    }
    return candidates.length >= 2;
  }

  function scheduleAutoTranslateCheck() {
    if (
      !settings.autoTranslate ||
      !isConfiguredForAutoTranslate() ||
      isCurrentHostExcluded()
    ) {
      return;
    }

    setTimeout(() => {
      if (!isActive && isEnglishPage()) {
        try {
          chrome.runtime.sendMessage({ type: "AUTO_START_TAB" }).catch?.(() => {});
        } catch {
          // ignore
        }
      }
    }, 650);
  }

  async function init() {
    const stored = await chrome.storage.local.get(null);
    rawStoredSettings = { ...stored };
    settings = resolveSettings(rawStoredSettings);
    applyCustomColors(settings.textColor, settings.accentColor);

    if (isTopFrame) {
      window.addEventListener("pagehide", () => {
        try {
          chrome.runtime.sendMessage({ type: "TOP_FRAME_UNLOAD" }).catch?.(() => {});
        } catch {
          // ignore
        }
      });

      try {
        const res = await chrome.runtime.sendMessage({
          type: "TOP_FRAME_READY",
          url: window.location.href,
          host: window.location.hostname || "local-file",
          lang: (document.documentElement.lang || "").toLowerCase()
        });
        if (res?.topHost) topHost = res.topHost;
        if (typeof res?.topLang === "string") topLang = res.topLang;
      } catch {
        // ignore
      }

      scheduleAutoTranslateCheck();
    } else {
      let tabActive = false;
      let userStopped = false;
      try {
        const res = await chrome.runtime.sendMessage({
          type: "SUB_FRAME_READY",
          host: window.location.hostname || "local-file"
        });
        if (res?.topHost) topHost = res.topHost;
        if (typeof res?.topLang === "string") topLang = res.topLang;
        tabActive = Boolean(res?.tabActive);
        userStopped = Boolean(res?.userStopped);
      } catch {
        // ignore
      }

      if (tabActive) {
        startTranslation({ silent: true });
      } else if (!userStopped) {
        scheduleAutoTranslateCheck();
      }
    }
  }

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local") return;
    for (const [key, change] of Object.entries(changes)) {
      if (change.newValue === undefined) {
        delete rawStoredSettings[key];
      } else {
        rawStoredSettings[key] = change.newValue;
      }
    }
    settings = resolveSettings(rawStoredSettings);
    if (changes.styleTheme) {
      applyThemeToExistingNodes(settings.styleTheme);
    }
    if (changes.textColor || changes.accentColor) {
      applyCustomColors(settings.textColor, settings.accentColor);
    }
  });

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || !message.type) return false;

    if (message.type === "GET_STATE") {
      if (!isTopFrame) return false;
      sendResponse({
        isActive,
        stats,
        pageTokens,
        host: topHost,
        isExcluded: isCurrentHostExcluded()
      });
      return false;
    }

    if (message.type === "TOGGLE_TRANSLATE") {
      toggleTranslation();
      if (isTopFrame) {
        sendResponse({ ok: true, isActive });
      }
      return false;
    }

    if (message.type === "START_TRANSLATE") {
      startTranslation({
        silent: Boolean(message.silent),
        scanSeq: message.scanSeq ?? null
      });
      if (isTopFrame) {
        sendResponse({ ok: true, isActive });
      }
      return false;
    }

    if (message.type === "STOP_TRANSLATE") {
      stopTranslation({ silent: Boolean(message.silent) });
      if (isTopFrame) {
        sendResponse({ ok: true, isActive });
      }
      return false;
    }

    if (message.type === "RETRANSLATE") {
      retranslatePage({
        silent: Boolean(message.silent),
        scanSeq: message.scanSeq ?? null
      });
      if (isTopFrame) {
        sendResponse({ ok: true, isActive });
      }
      return false;
    }

    return false;
  });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init, { once: true });
  } else {
    init();
  }
})();
