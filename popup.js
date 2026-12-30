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
  systemPrompt:
    "你是一名专业的中英双语翻译专家。请将用户提供的英文内容准确、自然、流畅地翻译为简体中文。保留专有名词、技术术语、代码标识符和数字的准确性，不要添加解释、注释或多余内容，只输出译文。",
  autoTranslate: false,
  selectionTranslate: true,
  styleTheme: "highlight",
  textColor: "",
  accentColor: "",
  concurrency: 4,
  batchSize: 1,
  temperature: 0.2,
  excludedHosts: [],
  cachedModels: [],
  tokenStats: {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0
  }
};

const $ = (id) => document.getElementById(id);

let currentTab = null;
let currentHost = "";
let settings = { ...DEFAULT_SETTINGS };
let availableModels = [];
let colorSaveTimer = null;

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

function renderColorControls() {
  const theme = settings.styleTheme || "highlight";
  const textColor = normalizeHexColor(settings.textColor);
  const accentColor = normalizeHexColor(settings.accentColor);

  const updateGroup = (containerId, pickerId, wrapId, labelId, activeColor, fallbackPickerHex) => {
    const swatches = document.querySelectorAll(`#${containerId} .swatch:not(.swatch-picker)`);
    let matchedPreset = false;
    swatches.forEach((btn) => {
      const c = normalizeHexColor(btn.dataset.color || "");
      const isActive = c === activeColor;
      if (isActive && activeColor) matchedPreset = true;
      btn.classList.toggle("active", isActive);
    });

    const picker = $(pickerId);
    const wrap = $(wrapId);
    const isCustom = Boolean(activeColor && !matchedPreset);
    picker.value = activeColor || fallbackPickerHex;
    wrap.classList.toggle("active", isCustom);
    wrap.classList.toggle("custom-active", isCustom);
    if (isCustom) {
      wrap.style.setProperty("--picked-color", activeColor);
    } else {
      wrap.style.removeProperty("--picked-color");
    }

    $(labelId).textContent = activeColor ? activeColor.toUpperCase() : "默认";
  };

  updateGroup(
    "text-color-swatches",
    "text-color-picker",
    "text-color-picker-wrap",
    "text-color-label",
    textColor,
    "#2563eb"
  );
  updateGroup(
    "accent-color-swatches",
    "accent-color-picker",
    "accent-color-picker-wrap",
    "accent-color-label",
    accentColor,
    "#3b82f6"
  );

  const accentRow = $("accent-color-row");
  accentRow.classList.toggle("muted", theme === "subtle");
  accentRow.title = theme === "subtle" ? "「简约弱化」样式仅生效文字色" : "";

  const summaryTextDot = $("summary-text-dot");
  summaryTextDot.classList.toggle("hidden", !textColor);
  if (textColor) {
    summaryTextDot.style.backgroundColor = textColor;
  }

  const summaryAccentDot = $("summary-accent-dot");
  const showAccentDot = Boolean(accentColor && theme !== "subtle");
  summaryAccentDot.classList.toggle("hidden", !showAccentDot);
  if (showAccentDot) {
    summaryAccentDot.style.backgroundColor = accentColor;
  }

  const preview = $("style-preview-trans");
  preview.setAttribute("data-theme", theme);
  preview.style.color = textColor || "";

  if (accentColor) {
    const { r, g, b } = hexToRgb(accentColor);
    preview.style.setProperty("--preview-accent", accentColor);
    preview.style.setProperty("--preview-accent-highlight", `rgba(${r}, ${g}, ${b}, 0.16)`);
    preview.style.setProperty("--preview-accent-quote", `rgba(${r}, ${g}, ${b}, 0.08)`);
    preview.style.setProperty("--preview-accent-underline", `rgba(${r}, ${g}, ${b}, 0.65)`);
  } else {
    preview.style.removeProperty("--preview-accent");
    preview.style.removeProperty("--preview-accent-highlight");
    preview.style.removeProperty("--preview-accent-quote");
    preview.style.removeProperty("--preview-accent-underline");
  }
}

function scheduleColorSave(partial) {
  settings = { ...settings, ...partial };
  renderColorControls();
  clearTimeout(colorSaveTimer);
  colorSaveTimer = setTimeout(() => {
    chrome.storage.local.set(partial);
  }, 80);
}

function formatNumber(n) {
  return Number(n || 0).toLocaleString("zh-CN");
}

function renderTokenStats(pageTokens, allTokens) {
  if (pageTokens) {
    $("page-total-tokens").textContent = formatNumber(pageTokens.totalTokens);
    $("page-tokens-detail").textContent = `输入 ${formatNumber(
      pageTokens.promptTokens
    )} · 输出 ${formatNumber(pageTokens.completionTokens)}`;
  }
  if (allTokens) {
    $("all-total-tokens").textContent = formatNumber(allTokens.totalTokens);
    $("all-tokens-detail").textContent = `输入 ${formatNumber(
      allTokens.promptTokens
    )} · 输出 ${formatNumber(allTokens.completionTokens)}`;
  }
}

function previewChatUrl(rawEndpoint) {
  const cleaned = (rawEndpoint || "").trim().replace(/\/+$/, "");
  if (!cleaned) return "";
  if (/\/chat\/completions$/i.test(cleaned)) return `实际请求：${cleaned}`;
  if (/(\/v\d+(?:alpha|beta)?|\/openai|\/compatible-mode)$/i.test(cleaned)) {
    return `实际请求：${cleaned}/chat/completions`;
  }
  return `实际请求：${cleaned}/v1/chat/completions`;
}

function switchTab(tabName) {
  document.querySelectorAll(".tab").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === tabName);
  });
  document.querySelectorAll(".panel").forEach((panel) => {
    panel.classList.toggle("active", panel.id === `tab-${tabName}`);
  });
}

function showFeedback(message, type = "ok") {
  const box = $("settings-feedback");
  box.textContent = message;
  box.className = `banner ${type === "ok" ? "banner-ok" : "banner-err"}`;
}

function hideFeedback() {
  $("settings-feedback").classList.add("hidden");
}

function isNeedsConfig(s) {
  return !(s.apiEndpoint || "").trim() || !(s.model || "").trim();
}

function readFormSettings() {
  return {
    apiEndpoint: $("api-endpoint").value.trim(),
    apiKey: $("api-key").value.trim(),
    model: $("model-name").value.trim(),
    systemPrompt: $("system-prompt").value.trim() || DEFAULT_SETTINGS.systemPrompt,
    concurrency: Math.max(1, Math.min(10, Number($("concurrency").value) || 4)),
    batchSize: Math.max(1, Math.min(10, Number($("batch-size").value) || 1)),
    temperature: Math.max(0, Math.min(1, Number($("temperature").value) ?? 0.2))
  };
}

function renderModelDropdown(filterText = "") {
  const listEl = $("model-list");
  const countEl = $("model-count-badge");
  const toggleBtn = $("toggle-model-dropdown");

  toggleBtn.classList.toggle("hidden", availableModels.length === 0);

  const keyword = filterText.trim().toLowerCase();
  const filtered = keyword
    ? availableModels.filter((m) => m.toLowerCase().includes(keyword))
    : availableModels;

  countEl.textContent = `${filtered.length}`;
  listEl.innerHTML = "";

  if (filtered.length === 0) {
    const empty = document.createElement("div");
    empty.className = "model-empty";
    empty.textContent = keyword ? "没有匹配的模型" : "暂无模型";
    listEl.appendChild(empty);
    return;
  }

  const currentVal = $("model-name").value.trim();
  for (const modelId of filtered) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `model-option${modelId === currentVal ? " selected" : ""}`;
    btn.textContent = modelId;
    btn.addEventListener("click", () => {
      $("model-name").value = modelId;
      $("model-dropdown").classList.add("hidden");
      showFeedback(`已选择模型：${modelId}（请记得点击「保存配置」）`, "ok");
    });
    listEl.appendChild(btn);
  }
}

function openModelDropdown() {
  if (availableModels.length === 0) return;
  const dropdown = $("model-dropdown");
  dropdown.classList.remove("hidden");
  $("model-filter-input").value = "";
  renderModelDropdown("");
  $("model-filter-input").focus();
}

function closeModelDropdown() {
  $("model-dropdown").classList.add("hidden");
}

function renderSettingsForm() {
  $("api-endpoint").value = settings.apiEndpoint || "";
  $("resolved-url-hint").textContent = previewChatUrl(settings.apiEndpoint);
  $("api-key").value = settings.apiKey || "";
  $("model-name").value = settings.model || "";
  $("system-prompt").value = settings.systemPrompt || DEFAULT_SETTINGS.systemPrompt;
  $("concurrency").value = settings.concurrency ?? 4;
  $("batch-size").value = settings.batchSize ?? 1;
  $("temperature").value = settings.temperature ?? 0.2;

  $("selection-translate-toggle").checked = settings.selectionTranslate !== false;
  $("auto-translate-toggle").checked = Boolean(settings.autoTranslate);

  document.querySelectorAll(".theme-chip").forEach((chip) => {
    chip.classList.toggle("active", chip.dataset.theme === (settings.styleTheme || "highlight"));
  });
  renderColorControls();

  $("config-warning").classList.toggle("hidden", !isNeedsConfig(settings));
  renderTokenStats(null, settings.tokenStats || DEFAULT_SETTINGS.tokenStats);

  availableModels = Array.isArray(settings.cachedModels) ? settings.cachedModels : [];
  renderModelDropdown("");
}

function showPageNotice(msg) {
  const notice = $("page-notice");
  if (!msg) {
    notice.classList.add("hidden");
    notice.textContent = "";
    return;
  }
  notice.textContent = msg;
  notice.classList.remove("hidden");
}

function showPageStatus(notice) {
  const box = $("page-status");
  if (!notice || !notice.text) {
    box.className = "banner hidden";
    box.textContent = "";
    return;
  }
  const typeMap = {
    ok: "banner-ok",
    warn: "banner-warn",
    err: "banner-err",
    info: "banner-info"
  };
  const cls = typeMap[notice.type] || "banner-info";
  box.textContent = notice.text;
  box.className = `banner ${cls}`;
}

async function refreshTabState() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTab = tab || null;

  const toggleBtn = $("toggle-btn");
  const retranslateBtn = $("retranslate-btn");
  const excludeRow = $("exclude-host-row");

  if (!tab?.id || !tab.url || !/^(https?|file):\/\//i.test(tab.url)) {
    showPageNotice("当前页面不支持翻译，请在普通网页上使用。");
    showPageStatus(null);
    toggleBtn.disabled = true;
    retranslateBtn.disabled = true;
    excludeRow.classList.add("hidden");
    renderTokenStats({ promptTokens: 0, completionTokens: 0, totalTokens: 0 }, null);
    return;
  }

  try {
    currentHost = new URL(tab.url).hostname || "local-file";
    $("current-host-label").textContent = currentHost;
    excludeRow.classList.remove("hidden");
    const excluded = Array.isArray(settings.excludedHosts)
      ? settings.excludedHosts.includes(currentHost)
      : false;
    $("exclude-host-toggle").checked = excluded;
  } catch {
    excludeRow.classList.add("hidden");
  }

  try {
    const frameState = await chrome.tabs.sendMessage(
      tab.id,
      { type: "GET_STATE" },
      { frameId: 0 }
    );
    const tabState = await chrome.runtime.sendMessage({
      type: "GET_TAB_STATE",
      tabId: tab.id
    });
    showPageNotice("");
    toggleBtn.disabled = false;
    retranslateBtn.disabled = false;

    const pageTokens = tabState?.pageTokens ||
      frameState?.pageTokens || { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    renderTokenStats(pageTokens, null);

    const active = Boolean(tabState?.ok ? tabState.isActive : frameState?.isActive);
    if (active) {
      toggleBtn.textContent = "恢复原文显示";
      toggleBtn.classList.add("stop-mode");
    } else {
      toggleBtn.textContent = "翻译当前页面";
      toggleBtn.classList.remove("stop-mode");
    }
    showPageStatus(tabState?.notice || null);
  } catch {
    showPageNotice(
      tab.url.startsWith("file://")
        ? "本地文件需在扩展管理页开启「允许访问文件网址」后刷新使用。"
        : "扩展刚安装或更新，请先刷新当前网页后再使用。"
    );
    showPageStatus(null);
    toggleBtn.disabled = true;
    retranslateBtn.disabled = true;
    renderTokenStats({ promptTokens: 0, completionTokens: 0, totalTokens: 0 }, null);
  }
}

async function savePartialSettings(partial) {
  settings = { ...settings, ...partial };
  await chrome.storage.local.set(partial);
  renderSettingsForm();
}

function bindEvents() {
  document.querySelectorAll(".tab").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  $("go-config-btn").addEventListener("click", () => switchTab("settings"));

  $("toggle-btn").addEventListener("click", async () => {
    if (!currentTab?.id) return;
    if (isNeedsConfig(settings)) {
      switchTab("settings");
      showFeedback("请先填写您的 OpenAI 接口地址和密钥并保存。", "err");
      return;
    }
    try {
      await chrome.runtime.sendMessage({
        type: "TOGGLE_TAB_TRANSLATE",
        tabId: currentTab.id
      });
      setTimeout(refreshTabState, 150);
    } catch {
      await refreshTabState();
    }
  });

  $("retranslate-btn").addEventListener("click", async () => {
    if (!currentTab?.id) return;
    try {
      await chrome.runtime.sendMessage({
        type: "RETRANSLATE_TAB",
        tabId: currentTab.id
      });
      setTimeout(refreshTabState, 150);
    } catch {
      await refreshTabState();
    }
  });

  $("reset-tokens-btn").addEventListener("click", async () => {
    await chrome.runtime.sendMessage({ type: "RESET_TOKEN_STATS" });
    settings.tokenStats = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    renderTokenStats(null, settings.tokenStats);
  });

  document.querySelectorAll(".theme-chip").forEach((chip) => {
    chip.addEventListener("click", async () => {
      await savePartialSettings({ styleTheme: chip.dataset.theme });
    });
  });

  document
    .querySelectorAll("#text-color-swatches .swatch:not(.swatch-picker)")
    .forEach((btn) => {
      btn.addEventListener("click", async () => {
        await savePartialSettings({ textColor: normalizeHexColor(btn.dataset.color || "") });
      });
    });

  document
    .querySelectorAll("#accent-color-swatches .swatch:not(.swatch-picker)")
    .forEach((btn) => {
      btn.addEventListener("click", async () => {
        await savePartialSettings({ accentColor: normalizeHexColor(btn.dataset.color || "") });
      });
    });

  $("text-color-picker").addEventListener("input", (e) => {
    scheduleColorSave({ textColor: normalizeHexColor(e.target.value) });
  });

  $("text-color-picker").addEventListener("change", async (e) => {
    clearTimeout(colorSaveTimer);
    await savePartialSettings({ textColor: normalizeHexColor(e.target.value) });
  });

  $("accent-color-picker").addEventListener("input", (e) => {
    scheduleColorSave({ accentColor: normalizeHexColor(e.target.value) });
  });

  $("accent-color-picker").addEventListener("change", async (e) => {
    clearTimeout(colorSaveTimer);
    await savePartialSettings({ accentColor: normalizeHexColor(e.target.value) });
  });

  $("reset-colors-btn").addEventListener("click", async (e) => {
    e.preventDefault();
    e.stopPropagation();
    clearTimeout(colorSaveTimer);
    await savePartialSettings({ textColor: "", accentColor: "" });
  });

  $("selection-translate-toggle").addEventListener("change", async (e) => {
    await savePartialSettings({ selectionTranslate: e.target.checked });
  });

  $("auto-translate-toggle").addEventListener("change", async (e) => {
    await savePartialSettings({ autoTranslate: e.target.checked });
  });

  $("exclude-host-toggle").addEventListener("change", async (e) => {
    if (!currentHost) return;
    const set = new Set(Array.isArray(settings.excludedHosts) ? settings.excludedHosts : []);
    if (e.target.checked) {
      set.add(currentHost);
    } else {
      set.delete(currentHost);
    }
    await savePartialSettings({ excludedHosts: Array.from(set) });
  });

  $("api-endpoint").addEventListener("input", (e) => {
    $("resolved-url-hint").textContent = previewChatUrl(e.target.value);
  });

  $("toggle-key-vis").addEventListener("click", () => {
    const input = $("api-key");
    const isHidden = input.type === "password";
    input.type = isHidden ? "text" : "password";
    $("toggle-key-vis").textContent = isHidden ? "隐" : "显";
  });

  $("toggle-model-dropdown").addEventListener("click", () => {
    const dropdown = $("model-dropdown");
    if (dropdown.classList.contains("hidden")) {
      openModelDropdown();
    } else {
      closeModelDropdown();
    }
  });

  $("model-filter-input").addEventListener("input", (e) => {
    renderModelDropdown(e.target.value);
  });

  $("reset-prompt-btn").addEventListener("click", () => {
    $("system-prompt").value = DEFAULT_SETTINGS.systemPrompt;
  });

  $("fetch-models-btn").addEventListener("click", async () => {
    hideFeedback();
    const btn = $("fetch-models-btn");
    btn.disabled = true;
    btn.textContent = "拉取中...";
    try {
      const form = readFormSettings();
      const res = await chrome.runtime.sendMessage({
        type: "FETCH_MODELS",
        settings: form
      });
      if (!res?.ok) {
        throw new Error(res?.error || "拉取失败");
      }
      const list = Array.isArray(res.models) ? res.models : [];
      availableModels = list;
      await chrome.storage.local.set({ cachedModels: list });
      settings.cachedModels = list;

      if (list.length > 0) {
        openModelDropdown();
        showFeedback(`成功拉取 ${list.length} 个模型，请直接点击下方列表选择。`, "ok");
      } else {
        closeModelDropdown();
        renderModelDropdown("");
        showFeedback("接口已响应，但未返回模型列表，请手动输入模型名称。", "ok");
      }
    } catch (err) {
      closeModelDropdown();
      showFeedback(err.message || String(err), "err");
    } finally {
      btn.disabled = false;
      btn.textContent = "拉取模型列表";
    }
  });

  $("clear-cache-btn").addEventListener("click", async () => {
    await chrome.runtime.sendMessage({ type: "CLEAR_CACHE" });
    showFeedback("已清空本次会话的翻译缓存。", "ok");
  });

  $("save-btn").addEventListener("click", async () => {
    hideFeedback();
    closeModelDropdown();
    const form = readFormSettings();
    const allApiEmpty = !form.apiEndpoint && !form.model && !form.apiKey;

    if (!allApiEmpty) {
      if (!form.apiEndpoint) {
        showFeedback("请填写 OpenAI 接口地址 (Endpoint)。", "err");
        return;
      }
      if (!form.model) {
        showFeedback("请填写模型名称。", "err");
        return;
      }
    }

    const fileLlm = getDefaultLlmConfig();
    const matchesFileDefault =
      form.apiEndpoint === fileLlm.apiEndpoint &&
      form.model === fileLlm.model &&
      form.apiKey === fileLlm.apiKey;

    const toSave = {
      systemPrompt: form.systemPrompt,
      concurrency: form.concurrency,
      batchSize: form.batchSize,
      temperature: form.temperature,
      hasCustomApiConfig: !matchesFileDefault
    };

    if (matchesFileDefault) {
      await chrome.storage.local.remove(["apiEndpoint", "apiKey", "model"]);
      await chrome.storage.local.set(toSave);
      settings = {
        ...settings,
        ...form,
        hasCustomApiConfig: false
      };
      renderSettingsForm();
    } else {
      toSave.apiEndpoint = form.apiEndpoint;
      toSave.apiKey = form.apiKey;
      toSave.model = form.model;
      await savePartialSettings(toSave);
    }

    showFeedback(allApiEmpty ? "已清空接口配置！" : "配置已保存！", "ok");
    await refreshTabState();
  });

  $("test-btn").addEventListener("click", async () => {
    hideFeedback();
    const form = readFormSettings();
    if (!form.apiEndpoint) {
      showFeedback("请先填写 OpenAI 接口地址。", "err");
      return;
    }
    if (!form.model) {
      showFeedback("请先填写或拉取模型名称。", "err");
      return;
    }
    const btn = $("test-btn");
    btn.disabled = true;
    btn.textContent = "测试中...";
    try {
      const res = await chrome.runtime.sendMessage({
        type: "TEST_CONNECTION",
        settings: form
      });
      if (!res?.ok) {
        throw new Error(res?.error || "连接失败");
      }
      const tokenInfo = res.usage?.totalTokens ? `，消耗 ${res.usage.totalTokens} tokens` : "";
      showFeedback(
        `连接成功 (${res.latencyMs}ms${tokenInfo})！测试译文：${res.translated}`,
        "ok"
      );
    } catch (err) {
      showFeedback(err.message || String(err), "err");
    } finally {
      btn.disabled = false;
      btn.textContent = "测试连接";
    }
  });

  // Live update token stats while popup is open
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local") return;
    if (changes.tokenStats) {
      settings.tokenStats = changes.tokenStats.newValue || DEFAULT_SETTINGS.tokenStats;
      renderTokenStats(null, settings.tokenStats);
      refreshTabState();
    }
  });

  // Live update page status notice in popup
  chrome.runtime.onMessage.addListener((message) => {
    if (!message || message.type !== "TAB_NOTICE_UPDATED") return;
    if (!currentTab?.id || message.tabId !== currentTab.id) return;
    showPageStatus(message.notice || null);
    if (typeof message.isActive === "boolean") {
      const toggleBtn = $("toggle-btn");
      if (message.isActive) {
        toggleBtn.textContent = "恢复原文显示";
        toggleBtn.classList.add("stop-mode");
      } else {
        toggleBtn.textContent = "翻译当前页面";
        toggleBtn.classList.remove("stop-mode");
      }
    }
  });
}

async function init() {
  const stored = await chrome.storage.local.get(null);
  settings = resolveSettings(stored);
  renderSettingsForm();
  bindEvents();
  await refreshTabState();
}

init();
