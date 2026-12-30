importScripts("default-config.js");

const API_CONFIG_KEYS = ["apiEndpoint", "apiKey", "model"];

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
  styleTheme: "highlight", // highlight | subtle | quote | underline
  textColor: "",
  accentColor: "",
  concurrency: 4,
  batchSize: 1,
  temperature: 0.2,
  excludedHosts: [],
  tokenStats: {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0
  }
};

// In-memory LRU translation cache (keyed by model + text)
const MAX_CACHE_ENTRIES = 2000;
const translationCache = new Map();

function getCacheKey(model, text) {
  return `${model}::${text}`;
}

function cacheGet(model, text) {
  const key = getCacheKey(model, text);
  if (!translationCache.has(key)) return null;
  const val = translationCache.get(key);
  translationCache.delete(key);
  translationCache.set(key, val);
  return val;
}

function cacheSet(model, text, translated) {
  const key = getCacheKey(model, text);
  if (translationCache.has(key)) {
    translationCache.delete(key);
  } else if (translationCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = translationCache.keys().next().value;
    translationCache.delete(oldestKey);
  }
  translationCache.set(key, translated);
}

// Serialized cumulative token persistence to avoid concurrent storage write races
let tokenWriteChain = Promise.resolve();

const ZERO_TOKENS = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };

// Per-tab translation state shared across top frame & all iframes
const tabStates = new Map();
let tabStatesLoaded = false;
let tabStatesLoadPromise = null;

function createDefaultTabState() {
  return {
    active: false,
    userStopped: false,
    tokens: { ...ZERO_TOKENS },
    notice: null, // { text, type: 'ok'|'info'|'warn'|'err', at }
    topBaseUrl: "",
    topHost: "",
    topLang: "",
    scanSeq: 0,
    foundAny: false,
    noticeSent: false,
    noticeTimer: null
  };
}

function serializeTabStates() {
  const out = {};
  for (const [tabId, st] of tabStates.entries()) {
    out[String(tabId)] = {
      active: Boolean(st.active),
      userStopped: Boolean(st.userStopped),
      tokens: st.tokens || { ...ZERO_TOKENS },
      notice: st.notice || null,
      topBaseUrl: st.topBaseUrl || "",
      topHost: st.topHost || "",
      topLang: st.topLang || ""
    };
  }
  return out;
}

function persistTabStates() {
  if (!chrome.storage?.session) return;
  chrome.storage.session.set({ btTabStates: serializeTabStates() }).catch(() => {});
}

async function ensureTabStatesLoaded() {
  if (tabStatesLoaded) return;
  if (!tabStatesLoadPromise) {
    tabStatesLoadPromise = (async () => {
      if (chrome.storage?.session) {
        try {
          const data = await chrome.storage.session.get({ btTabStates: {} });
          const saved = data?.btTabStates || {};
          for (const [k, v] of Object.entries(saved)) {
            const tabId = Number(k);
            if (!Number.isFinite(tabId)) continue;
            if (!tabStates.has(tabId)) {
              tabStates.set(tabId, {
                ...createDefaultTabState(),
                active: Boolean(v?.active),
                userStopped: Boolean(v?.userStopped),
                tokens: { ...ZERO_TOKENS, ...(v?.tokens || {}) },
                notice: v?.notice || null,
                topBaseUrl: v?.topBaseUrl || "",
                topHost: v?.topHost || "",
                topLang: v?.topLang || ""
              });
            }
          }
        } catch {
          // ignore session storage errors
        }
      }
      tabStatesLoaded = true;
    })();
  }
  await tabStatesLoadPromise;
}

function getOrCreateTabState(tabId) {
  let st = tabStates.get(tabId);
  if (!st) {
    st = createDefaultTabState();
    tabStates.set(tabId, st);
  }
  return st;
}

function getBaseUrl(url) {
  return String(url || "").split("#")[0];
}

function extractHostFromUrl(url) {
  try {
    return new URL(url).hostname || "local-file";
  } catch {
    return "";
  }
}

function resetTabState(tabId, { topBaseUrl = "", topHost = "", topLang = "" } = {}) {
  const prev = tabStates.get(tabId);
  if (prev?.noticeTimer) {
    clearTimeout(prev.noticeTimer);
  }
  const fresh = createDefaultTabState();
  fresh.topBaseUrl = topBaseUrl;
  fresh.topHost = topHost;
  fresh.topLang = topLang;
  tabStates.set(tabId, fresh);
  persistTabStates();
  return fresh;
}

function setTabNotice(tabId, text, type = "info") {
  if (!tabId) return;
  const st = getOrCreateTabState(tabId);
  st.notice = text ? { text, type, at: Date.now() } : null;
  persistTabStates();
  chrome.runtime
    .sendMessage({
      type: "TAB_NOTICE_UPDATED",
      tabId,
      notice: st.notice,
      isActive: Boolean(st.active)
    })
    .catch(() => {});
}

function recordTabTokens(tabId, usage) {
  if (!tabId || !usage || !usage.totalTokens) return;
  const st = getOrCreateTabState(tabId);
  st.tokens = addTokenUsage(st.tokens, usage);
  persistTabStates();
}

function sendToTopFrame(tabId, message) {
  if (!tabId) return Promise.resolve(null);
  return chrome.tabs.sendMessage(tabId, message, { frameId: 0 }).catch(() => null);
}

function broadcastToTab(tabId, message) {
  if (!tabId) return Promise.resolve();
  return chrome.tabs.sendMessage(tabId, message).catch(() => {});
}

function addTokenUsage(a, b) {
  return {
    promptTokens: (a?.promptTokens || 0) + (b?.promptTokens || 0),
    completionTokens: (a?.completionTokens || 0) + (b?.completionTokens || 0),
    totalTokens: (a?.totalTokens || 0) + (b?.totalTokens || 0)
  };
}

function recordCumulativeTokens(usage) {
  if (!usage || !usage.totalTokens) return;
  tokenWriteChain = tokenWriteChain
    .then(async () => {
      const stored = await chrome.storage.local.get({
        tokenStats: DEFAULT_SETTINGS.tokenStats
      });
      const updated = addTokenUsage(stored.tokenStats, usage);
      await chrome.storage.local.set({ tokenStats: updated });
    })
    .catch(() => {
      // ignore storage errors
    });
}

function estimateTextTokens(text) {
  const str = String(text || "");
  if (!str) return 0;
  const cjk = (str.match(/[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/g) || []).length;
  const other = str.length - cjk;
  return Math.max(1, Math.ceil(cjk * 1.15 + other / 4));
}

function normalizeUsage(apiUsage, messages, outputText) {
  if (apiUsage && typeof apiUsage === "object") {
    const prompt = Number(apiUsage.prompt_tokens ?? apiUsage.input_tokens);
    const completion = Number(apiUsage.completion_tokens ?? apiUsage.output_tokens);
    const total = Number(apiUsage.total_tokens);

    if (Number.isFinite(total) && total > 0) {
      const p = Number.isFinite(prompt) ? prompt : 0;
      const c = Number.isFinite(completion) ? completion : Math.max(0, total - p);
      return { promptTokens: p, completionTokens: c, totalTokens: total, estimated: false };
    }
    if (Number.isFinite(prompt) || Number.isFinite(completion)) {
      const p = Number.isFinite(prompt) ? prompt : 0;
      const c = Number.isFinite(completion) ? completion : 0;
      if (p + c > 0) {
        return { promptTokens: p, completionTokens: c, totalTokens: p + c, estimated: false };
      }
    }
  }

  // Fallback estimate if the upstream gateway omits usage
  const promptText = Array.isArray(messages)
    ? messages.map((m) => m?.content || "").join("\n")
    : "";
  const promptTokens = estimateTextTokens(promptText);
  const completionTokens = estimateTextTokens(outputText);
  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    estimated: true
  };
}

/**
 * Normalize user-provided OpenAI-compatible endpoint into a chat completions URL.
 */
function resolveChatCompletionsUrl(rawEndpoint) {
  const cleaned = (rawEndpoint || "").trim().replace(/\/+$/, "");
  if (!cleaned) {
    throw new Error("请先在插件设置中填写 OpenAI API 地址");
  }
  if (/\/chat\/completions$/i.test(cleaned)) {
    return cleaned;
  }
  if (/(\/v\d+(?:alpha|beta)?|\/openai|\/compatible-mode)$/i.test(cleaned)) {
    return `${cleaned}/chat/completions`;
  }
  return `${cleaned}/v1/chat/completions`;
}

/**
 * Generate ordered candidate URLs for fetching available models.
 */
function getModelsCandidateUrls(rawEndpoint) {
  const cleaned = (rawEndpoint || "").trim().replace(/\/+$/, "");
  if (!cleaned) {
    throw new Error("请先填写 API 地址");
  }

  const urls = [];
  const pushUnique = (u) => {
    if (u && !urls.includes(u)) urls.push(u);
  };

  if (/\/models$/i.test(cleaned)) {
    pushUnique(cleaned);
    return urls;
  }

  if (/\/chat\/completions$/i.test(cleaned)) {
    pushUnique(cleaned.replace(/\/chat\/completions$/i, "/models"));
    return urls;
  }

  if (/(\/v\d+(?:alpha|beta)?|\/openai|\/compatible-mode)$/i.test(cleaned)) {
    pushUnique(`${cleaned}/models`);
  } else {
    pushUnique(`${cleaned}/v1/models`);
    pushUnique(`${cleaned}/models`);
  }

  try {
    const parsed = new URL(cleaned);
    if (parsed.pathname === "/" || parsed.pathname === "") {
      pushUnique(`${parsed.origin}/api/tags`);
    }
  } catch {
    // ignore invalid URL
  }

  return urls;
}

function extractModelsFromPayload(data) {
  let rawList = [];
  if (Array.isArray(data)) {
    rawList = data;
  } else if (data && typeof data === "object") {
    if (Array.isArray(data.data)) {
      rawList = data.data;
    } else if (Array.isArray(data.models)) {
      rawList = data.models;
    } else if (Array.isArray(data.result)) {
      rawList = data.result;
    } else if (data.data && Array.isArray(data.data.models)) {
      rawList = data.data.models;
    }
  }

  const names = [];
  for (const item of rawList) {
    if (typeof item === "string" && item.trim()) {
      names.push(item.trim());
    } else if (item && typeof item === "object") {
      const id = item.id || item.name || item.model || item.model_id;
      if (typeof id === "string" && id.trim()) {
        names.push(id.trim().replace(/^models\//, ""));
      }
    }
  }

  return Array.from(new Set(names)).sort((a, b) => a.localeCompare(b));
}

async function getSettings() {
  const stored = await chrome.storage.local.get(null);
  return resolveSettings(stored);
}

// Keep MV3 Service Worker alive while active network requests are running
let activeRequests = 0;
let keepaliveTimer = null;

function startKeepaliveIfNeeded() {
  if (keepaliveTimer) return;
  keepaliveTimer = setInterval(() => {
    if (activeRequests <= 0) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
      return;
    }
    chrome.runtime.getPlatformInfo(() => {});
  }, 20000);
}

// Concurrency limiter
const requestQueue = [];

function enqueueRequest(taskFn, maxConcurrency, externalSignal) {
  const limit = Math.max(1, Math.min(10, Number(maxConcurrency) || 4));
  return new Promise((resolve, reject) => {
    if (externalSignal?.aborted) {
      reject(new Error("请求已取消"));
      return;
    }

    const entry = {
      cancelled: false,
      run: async () => {
        if (entry.cancelled || externalSignal?.aborted) {
          reject(new Error("请求已取消"));
          drainQueue(limit);
          return;
        }
        activeRequests++;
        startKeepaliveIfNeeded();
        try {
          const result = await taskFn();
          resolve(result);
        } catch (err) {
          reject(err);
        } finally {
          activeRequests = Math.max(0, activeRequests - 1);
          drainQueue(limit);
        }
      }
    };

    if (externalSignal) {
      externalSignal.addEventListener(
        "abort",
        () => {
          entry.cancelled = true;
          const idx = requestQueue.indexOf(entry);
          if (idx !== -1) {
            requestQueue.splice(idx, 1);
            reject(new Error("请求已取消"));
          }
        },
        { once: true }
      );
    }

    if (activeRequests < limit) {
      entry.run();
    } else {
      requestQueue.push(entry);
    }
  });
}

function drainQueue(limit) {
  while (requestQueue.length > 0 && activeRequests < limit) {
    const next = requestQueue.shift();
    if (!next.cancelled) {
      next.run();
      break;
    }
  }
}

function stripThinkingTags(text) {
  return String(text || "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .trim();
}

function parseSseResponse(rawText) {
  const lines = rawText.split(/\r?\n/);
  let combined = "";
  let parsedAny = false;
  let usage = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const chunk = JSON.parse(payload);
      if (chunk?.usage) {
        usage = chunk.usage;
      }
      const delta =
        chunk?.choices?.[0]?.delta?.content ??
        chunk?.choices?.[0]?.message?.content ??
        "";
      if (typeof delta === "string") {
        combined += delta;
        parsedAny = true;
      }
    } catch {
      // ignore non-JSON SSE lines
    }
  }

  return parsedAny ? { content: combined, usage } : null;
}

async function callOpenAIChat(
  settings,
  messages,
  { timeoutMs = 30000, signal: externalSignal } = {}
) {
  const url = resolveChatCompletionsUrl(settings.apiEndpoint);
  const modelName = (settings.model || "").trim();
  if (!modelName) {
    throw new Error("请先在插件设置中填写模型名称");
  }
  const headers = {
    "Content-Type": "application/json"
  };
  if (settings.apiKey && settings.apiKey.trim()) {
    headers["Authorization"] = `Bearer ${settings.apiKey.trim()}`;
  }

  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      throw new Error("请求已取消");
    }
    externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const response = await fetch(url, {
      method: "POST",
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model: modelName,
        stream: false,
        temperature: Number.isFinite(Number(settings.temperature))
          ? Number(settings.temperature)
          : 0.2,
        messages
      })
    });

    const rawText = await response.text();
    let data = null;
    try {
      data = JSON.parse(rawText);
    } catch {
      // Might be SSE or plain text error
    }

    if (!response.ok) {
      const apiMsg =
        data?.error?.message ||
        data?.message ||
        rawText.slice(0, 240) ||
        `HTTP ${response.status}`;
      throw new Error(`API 请求失败 (${response.status}): ${apiMsg}`);
    }

    let content = null;
    let rawUsage = data?.usage || null;

    if (data) {
      const msg = data?.choices?.[0]?.message;
      if (typeof msg?.content === "string") {
        content = msg.content;
      } else if (Array.isArray(msg?.content)) {
        content = msg.content
          .map((part) => (typeof part === "string" ? part : part?.text || ""))
          .join("");
      } else if (typeof data?.choices?.[0]?.text === "string") {
        content = data.choices[0].text;
      }
    } else if (rawText.includes("data:")) {
      const sse = parseSseResponse(rawText);
      if (sse) {
        content = sse.content;
        rawUsage = sse.usage;
      }
    }

    if (typeof content !== "string") {
      throw new Error("API 返回格式异常：未找到有效译文内容");
    }

    const cleaned = stripThinkingTags(content);
    if (!cleaned) {
      throw new Error("模型返回内容为空（请检查模型名称或接口配额）");
    }

    const usage = normalizeUsage(rawUsage, messages, content);
    return { text: cleaned, usage };
  } catch (err) {
    if (err.name === "AbortError") {
      if (timedOut) {
        throw new Error(`请求超时 (${Math.round(timeoutMs / 1000)}s)，请检查接口响应速度或降低并发`);
      }
      throw new Error("请求已取消");
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }
}

async function translateSingle(text, settings, signal) {
  const cached = cacheGet(settings.model, text);
  if (cached !== null) {
    return {
      text: cached,
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
    };
  }

  const messages = [
    {
      role: "system",
      content: settings.systemPrompt || DEFAULT_SETTINGS.systemPrompt
    },
    {
      role: "user",
      content: text
    }
  ];

  const { text: translated, usage } = await enqueueRequest(
    () => callOpenAIChat(settings, messages, { timeoutMs: 30000, signal }),
    settings.concurrency,
    signal
  );
  cacheSet(settings.model, text, translated);
  recordCumulativeTokens(usage);
  return { text: translated, usage };
}

function parseBatchJsonResponse(raw, expectedLength) {
  let cleaned = stripThinkingTags(raw).trim();
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }

  let parsed = null;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    const objStart = cleaned.indexOf("{");
    const objEnd = cleaned.lastIndexOf("}");
    const arrStart = cleaned.indexOf("[");
    const arrEnd = cleaned.lastIndexOf("]");

    if (objStart !== -1 && objEnd > objStart) {
      try {
        parsed = JSON.parse(cleaned.slice(objStart, objEnd + 1));
      } catch {
        // ignore
      }
    }
    if (!parsed && arrStart !== -1 && arrEnd > arrStart) {
      try {
        parsed = JSON.parse(cleaned.slice(arrStart, arrEnd + 1));
      } catch {
        // ignore
      }
    }
  }

  if (Array.isArray(parsed) && parsed.length === expectedLength) {
    if (parsed.every((item) => typeof item === "string")) {
      return parsed.map((s) => s.trim());
    }
  }

  if (
    parsed &&
    typeof parsed === "object" &&
    Array.isArray(parsed.translations) &&
    parsed.translations.length === expectedLength
  ) {
    if (parsed.translations.every((item) => typeof item === "string")) {
      return parsed.translations.map((s) => s.trim());
    }
  }

  return null;
}

async function translateBatch(texts, settings, signal) {
  const zeroUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  if (!Array.isArray(texts) || texts.length === 0) {
    return { translations: [], usage: zeroUsage };
  }

  const results = new Array(texts.length).fill(null);
  const missingIndices = [];
  const missingTexts = [];

  for (let i = 0; i < texts.length; i++) {
    const cached = cacheGet(settings.model, texts[i]);
    if (cached !== null) {
      results[i] = cached;
    } else {
      missingIndices.push(i);
      missingTexts.push(texts[i]);
    }
  }

  if (missingTexts.length === 0) {
    return { translations: results, usage: zeroUsage };
  }

  if (missingTexts.length === 1) {
    const single = await translateSingle(missingTexts[0], settings, signal);
    results[missingIndices[0]] = single.text;
    return { translations: results, usage: single.usage };
  }

  const batchSystemPrompt = `${
    settings.systemPrompt || DEFAULT_SETTINGS.systemPrompt
  }

重要格式要求：
用户会提供一个 JSON 对象 {"texts": ["段落1", "段落2", ...]}。
你必须严格返回一个合法的 JSON 对象 {"translations": ["译文1", "译文2", ...]}，数组长度与顺序必须与输入完全一一对应，不要输出任何额外说明或 Markdown 标记。`;

  const messages = [
    { role: "system", content: batchSystemPrompt },
    { role: "user", content: JSON.stringify({ texts: missingTexts }) }
  ];

  const batchCall = await enqueueRequest(
    () => callOpenAIChat(settings, messages, { timeoutMs: 32000, signal }),
    settings.concurrency,
    signal
  );
  let totalUsage = batchCall.usage;
  recordCumulativeTokens(batchCall.usage);

  const parsed = parseBatchJsonResponse(batchCall.text, missingTexts.length);
  if (parsed) {
    for (let j = 0; j < missingIndices.length; j++) {
      const idx = missingIndices[j];
      results[idx] = parsed[j];
      cacheSet(settings.model, missingTexts[j], parsed[j]);
    }
    return { translations: results, usage: totalUsage };
  }

  const individualResults = await Promise.all(
    missingTexts.map((t) => translateSingle(t, settings, signal))
  );
  for (let j = 0; j < missingIndices.length; j++) {
    results[missingIndices[j]] = individualResults[j].text;
    totalUsage = addTokenUsage(totalUsage, individualResults[j].usage);
  }
  return { translations: results, usage: totalUsage };
}

function parseLooseJsonObject(raw) {
  let cleaned = stripThinkingTags(raw).trim();
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }
  try {
    const parsed = JSON.parse(cleaned);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    const objStart = cleaned.indexOf("{");
    const objEnd = cleaned.lastIndexOf("}");
    if (objStart !== -1 && objEnd > objStart) {
      try {
        const parsed = JSON.parse(cleaned.slice(objStart, objEnd + 1));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed;
        }
      } catch {
        // ignore
      }
    }
  }
  return null;
}

async function querySelectionWithLLM({ text, context = "", mode = "translate", forceRefresh = false }, settings) {
  const cleanText = String(text || "").trim();
  const cleanContext = String(context || "").trim().slice(0, 600);
  if (!cleanText) {
    throw new Error("未检测到选中的文本");
  }
  if (!settings.apiEndpoint?.trim() || !settings.model?.trim()) {
    throw new Error("尚未配置接口地址或模型名称，请先点击浏览器右上角 ZY Translate 图标完成配置");
  }

  const normalizedMode = mode === "explain" ? "explain" : "translate";
  const cacheKey = `__sel::${normalizedMode}::${cleanText}::${cleanContext.slice(0, 180)}`;
  const start = Date.now();

  if (!forceRefresh) {
    const cached = cacheGet(settings.model, cacheKey);
    if (cached && typeof cached === "object") {
      return {
        mode: normalizedMode,
        data: cached,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        latencyMs: 0,
        cached: true
      };
    }
  }

  const cjkCount = (cleanText.match(/[\u4e00-\u9fff]/g) || []).length;
  const latinCount = (cleanText.match(/[A-Za-z]/g) || []).length;
  const isMostlyChinese = cjkCount >= 2 && cjkCount > latinCount;
  const wordCount = cleanText.split(/\s+/).filter(Boolean).length;
  const isShortEnglishTerm = !isMostlyChinese && wordCount <= 4 && cleanText.length <= 48;

  let systemContent = "";
  let userContent = "";

  if (normalizedMode === "translate") {
    systemContent = `你是专业、精准的中英双语词典与翻译助手。
请严格返回一个合法 JSON 对象（不要包含 Markdown 代码块或多余说明），字段如下：
{
  "translation": "最贴合当前语境的自然译文（外文译为简体中文；中文译为地道英文）",
  "phonetic": "${
    isShortEnglishTerm
      ? "如果是英文单词或常见短语，给出音标与词性（例如 /ˈkɒntekst/ n.）；否则为空字符串"
      : "空字符串"
  }",
  "alternatives": ${
    isShortEnglishTerm
      ? '["1~3个简洁的常见释义或近义词，若无则为空数组"]'
      : "[]"
  }
}`;
    userContent = cleanContext
      ? `选中内容：\n${cleanText}\n\n所在上下文（仅作语境参考，只翻译「选中内容」）：\n${cleanContext}`
      : `请翻译以下内容：\n${cleanText}`;
  } else {
    systemContent = `你是资深语言学与双语阅读导师，擅长结合上下文做清晰、透彻、不啰嗦的「语境精讲」。
请严格返回一个合法 JSON 对象（不要包含 Markdown 代码块或多余说明），字段如下：
{
  "translation": "结合当前上下文最准确自然的译文（外文译简体中文；中文给出地道英文译法）",
  "contextMeaning": "2~3句清晰易懂的中文讲解：结合上下文说明这句话/这个表达在此处真正传达的意思、语气或隐含含义",
  "keyPoints": [
    { "term": "关键词/短语/语法点", "note": "在当前语境下的含义、熟词僻义、固定搭配或长难句主干拆解（简明扼要）" }
  ],
  "example": "可选：1句简短实用的双语例句（如无必要可留空字符串）"
}
要求：keyPoints 提炼 2~4 个最有价值的亮点即可，重点突出、拒绝废话。`;
    userContent = cleanContext
      ? `请结合上下文精讲以下选中内容：\n\n【选中内容】\n${cleanText}\n\n【所在上下文】\n${cleanContext}`
      : `请精讲以下内容：\n\n【选中内容】\n${cleanText}`;
  }

  const messages = [
    { role: "system", content: systemContent },
    { role: "user", content: userContent }
  ];

  const { text: raw, usage } = await callOpenAIChat(settings, messages, {
    timeoutMs: normalizedMode === "explain" ? 40000 : 30000
  });
  recordCumulativeTokens(usage);

  const parsed = parseLooseJsonObject(raw);
  let data;

  if (normalizedMode === "translate") {
    if (parsed && typeof parsed.translation === "string" && parsed.translation.trim()) {
      data = {
        translation: parsed.translation.trim(),
        phonetic: typeof parsed.phonetic === "string" ? parsed.phonetic.trim() : "",
        alternatives: Array.isArray(parsed.alternatives)
          ? parsed.alternatives
              .filter((x) => typeof x === "string" && x.trim())
              .map((x) => x.trim())
              .slice(0, 4)
          : []
      };
    } else {
      data = {
        translation: raw.trim(),
        phonetic: "",
        alternatives: []
      };
    }
  } else {
    if (
      parsed &&
      (typeof parsed.translation === "string" || typeof parsed.contextMeaning === "string")
    ) {
      data = {
        translation: typeof parsed.translation === "string" ? parsed.translation.trim() : "",
        contextMeaning:
          typeof parsed.contextMeaning === "string" ? parsed.contextMeaning.trim() : "",
        keyPoints: Array.isArray(parsed.keyPoints)
          ? parsed.keyPoints
              .filter(
                (item) =>
                  item &&
                  typeof item === "object" &&
                  (typeof item.term === "string" || typeof item.note === "string")
              )
              .map((item) => ({
                term: String(item.term || "").trim(),
                note: String(item.note || "").trim()
              }))
              .filter((item) => item.term || item.note)
              .slice(0, 6)
          : [],
        example: typeof parsed.example === "string" ? parsed.example.trim() : ""
      };
    } else {
      data = {
        translation: "",
        contextMeaning: raw.trim(),
        keyPoints: [],
        example: ""
      };
    }
  }

  cacheSet(settings.model, cacheKey, data);

  return {
    mode: normalizedMode,
    data,
    usage,
    latencyMs: Date.now() - start,
    cached: false
  };
}

async function testConnection(customSettings) {
  const settings = { ...(await getSettings()), ...(customSettings || {}) };
  const start = Date.now();
  const sample = "Hello! Your custom LLM translation extension is working properly.";
  const messages = [
    {
      role: "system",
      content: settings.systemPrompt || DEFAULT_SETTINGS.systemPrompt
    },
    {
      role: "user",
      content: sample
    }
  ];
  const { text: translated, usage } = await callOpenAIChat(settings, messages, {
    timeoutMs: 25000
  });
  const latencyMs = Date.now() - start;
  return {
    ok: true,
    translated,
    usage,
    latencyMs,
    resolvedUrl: resolveChatCompletionsUrl(settings.apiEndpoint)
  };
}

async function fetchModelList(customSettings) {
  const settings = { ...(await getSettings()), ...(customSettings || {}) };
  const candidateUrls = getModelsCandidateUrls(settings.apiEndpoint);
  const headers = {
    Accept: "application/json"
  };
  if (settings.apiKey && settings.apiKey.trim()) {
    headers["Authorization"] = `Bearer ${settings.apiKey.trim()}`;
  }

  let lastError = "无法拉取模型列表";

  for (const url of candidateUrls) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);

    try {
      const response = await fetch(url, {
        method: "GET",
        headers,
        signal: controller.signal
      });
      const text = await response.text();
      let data = null;
      try {
        data = JSON.parse(text);
      } catch {
        // non-JSON response
      }

      if (!response.ok) {
        const msg =
          data?.error?.message ||
          data?.message ||
          text.slice(0, 180) ||
          `HTTP ${response.status}`;
        lastError = `拉取失败 (${response.status}) [${url}]: ${msg}`;
        if (response.status === 404 || response.status === 405) {
          continue;
        }
        throw new Error(lastError);
      }

      if (!data) {
        lastError = `接口未返回有效 JSON [${url}]`;
        continue;
      }

      const models = extractModelsFromPayload(data);
      return { ok: true, models, url };
    } catch (err) {
      if (err.name === "AbortError") {
        lastError = `拉取模型列表超时 [${url}]`;
      } else {
        lastError = err.message || String(err);
      }
      if (/\(401\)|\(403\)|\(5\d\d\)/.test(lastError)) {
        throw new Error(lastError);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  throw new Error(lastError);
}

// Long-lived port connection for content scripts
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "bt-translate") return;

  const portTabId = port.sender?.tab?.id || null;
  let activeController = new AbortController();
  let disconnected = false;

  const abortCurrent = () => {
    try {
      activeController.abort();
    } catch {
      // ignore
    }
    activeController = new AbortController();
  };

  port.onDisconnect.addListener(() => {
    disconnected = true;
    abortCurrent();
  });

  port.onMessage.addListener((message) => {
    if (!message || !message.type) return;

    if (message.type === "CANCEL_ALL") {
      abortCurrent();
      return;
    }

    if (message.type === "PING") {
      if (!disconnected) {
        try {
          port.postMessage({ type: "PONG" });
        } catch {
          // ignore
        }
      }
      return;
    }

    if (message.type === "TRANSLATE_BATCH") {
      const { requestId, texts } = message;
      const signal = activeController.signal;

      (async () => {
        try {
          await ensureTabStatesLoaded();
          const settings = await getSettings();
          const { translations, usage } = await translateBatch(texts, settings, signal);
          if (portTabId && usage?.totalTokens) {
            recordTabTokens(portTabId, usage);
          }
          if (!disconnected && !signal.aborted) {
            port.postMessage({
              type: "TRANSLATE_RESULT",
              requestId,
              ok: true,
              translations,
              usage
            });
          }
        } catch (err) {
          if (!disconnected) {
            port.postMessage({
              type: "TRANSLATE_RESULT",
              requestId,
              ok: false,
              aborted: signal.aborted,
              error: err.message || String(err)
            });
          }
        }
      })();
    }
  });
});

// Multi-frame tab translation coordinator
async function startTabTranslation(tabId, { silent = false, retranslate = false } = {}) {
  if (!tabId) return { ok: false, isActive: false };
  await ensureTabStatesLoaded();

  const settings = await getSettings();
  if (!settings.apiEndpoint?.trim() || !settings.model?.trim()) {
    if (!silent) {
      setTabNotice(tabId, "请先前往「接口配置」填写接口地址和模型名称", "warn");
    }
    return { ok: false, isActive: false };
  }

  const st = getOrCreateTabState(tabId);
  if (st.noticeTimer) {
    clearTimeout(st.noticeTimer);
    st.noticeTimer = null;
  }

  st.active = true;
  st.userStopped = false;
  if (retranslate) {
    st.tokens = { ...ZERO_TOKENS };
  }
  st.scanSeq = (st.scanSeq || 0) + 1;
  st.foundAny = false;
  st.noticeSent = Boolean(silent);
  if (!silent) {
    st.notice = null;
  }
  const currentScanSeq = st.scanSeq;
  persistTabStates();

  await broadcastToTab(tabId, {
    type: retranslate ? "RETRANSLATE" : "START_TRANSLATE",
    silent: true,
    scanSeq: currentScanSeq
  });

  if (!silent) {
    st.noticeTimer = setTimeout(() => {
      st.noticeTimer = null;
      if (st.scanSeq !== currentScanSeq || !st.active || st.noticeSent) return;
      st.noticeSent = true;
      setTabNotice(
        tabId,
        st.foundAny ? "已开启 ZY Translate 翻译" : "当前页面未检测到需要翻译的英文段落",
        st.foundAny ? "ok" : "warn"
      );
    }, 280);
  }

  return { ok: true, isActive: true };
}

async function stopTabTranslation(tabId, { silent = false } = {}) {
  if (!tabId) return { ok: false, isActive: false };
  await ensureTabStatesLoaded();

  const st = getOrCreateTabState(tabId);
  if (st.noticeTimer) {
    clearTimeout(st.noticeTimer);
    st.noticeTimer = null;
  }
  st.active = false;
  st.userStopped = true;
  st.scanSeq = (st.scanSeq || 0) + 1;
  st.noticeSent = true;
  persistTabStates();

  await broadcastToTab(tabId, {
    type: "STOP_TRANSLATE",
    silent: true
  });

  if (!silent) {
    setTabNotice(tabId, "已恢复原文显示", "info");
  }

  return { ok: true, isActive: false };
}

async function toggleTabTranslation(tabId) {
  if (!tabId) return { ok: false, isActive: false };
  await ensureTabStatesLoaded();

  const st = getOrCreateTabState(tabId);
  let currentlyActive = Boolean(st.active);
  if (!currentlyActive) {
    const topState = await sendToTopFrame(tabId, { type: "GET_STATE" });
    if (topState && typeof topState.isActive === "boolean") {
      currentlyActive = topState.isActive;
    }
  }

  if (currentlyActive) {
    return stopTabTranslation(tabId, { silent: false });
  }
  return startTabTranslation(tabId, { silent: false, retranslate: false });
}

chrome.tabs.onRemoved.addListener((tabId) => {
  const st = tabStates.get(tabId);
  if (st?.noticeTimer) {
    clearTimeout(st.noticeTimer);
  }
  tabStates.delete(tabId);
  persistTabStates();
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (!changeInfo.url) return;
  const st = tabStates.get(tabId);
  if (!st) return;
  const nextBase = getBaseUrl(changeInfo.url);
  if (st.topBaseUrl && nextBase && nextBase !== st.topBaseUrl) {
    resetTabState(tabId, {
      topBaseUrl: nextBase,
      topHost: extractHostFromUrl(changeInfo.url),
      topLang: ""
    });
  }
});

// Context menu & installation setup
chrome.runtime.onInstalled.addListener(async () => {
  const existing = await chrome.storage.local.get(null);
  const fileLlm = getDefaultLlmConfig();
  const toSet = {};
  const toRemove = [];

  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
    if (API_CONFIG_KEYS.includes(k)) continue;
    if (existing[k] === undefined) {
      toSet[k] = v;
    }
  }

  if (typeof existing.hasCustomApiConfig !== "boolean") {
    const storedEndpoint =
      typeof existing.apiEndpoint === "string" ? existing.apiEndpoint.trim() : "";
    const storedModel = typeof existing.model === "string" ? existing.model.trim() : "";
    const storedKey = typeof existing.apiKey === "string" ? existing.apiKey.trim() : "";
    const hasStoredApi = Boolean(storedEndpoint || storedModel || storedKey);
    const matchesFileDefault =
      storedEndpoint === fileLlm.apiEndpoint &&
      storedModel === fileLlm.model &&
      storedKey === fileLlm.apiKey;

    if (!hasStoredApi || matchesFileDefault) {
      toSet.hasCustomApiConfig = false;
      for (const k of API_CONFIG_KEYS) {
        if (existing[k] !== undefined) toRemove.push(k);
      }
    } else {
      toSet.hasCustomApiConfig = true;
    }
  }

  if (Object.keys(toSet).length > 0) {
    await chrome.storage.local.set(toSet);
  }
  if (toRemove.length > 0) {
    await chrome.storage.local.remove(toRemove);
  }

  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: "bt-toggle-translate",
      title: "ZY Translate：翻译/恢复当前页面",
      contexts: ["page", "frame"]
    });
    chrome.contextMenus.create({
      id: "bt-selection-translate",
      title: "ZY Translate：划词翻译",
      contexts: ["selection"]
    });
    chrome.contextMenus.create({
      id: "bt-selection-explain",
      title: "ZY Translate：语境精讲",
      contexts: ["selection"]
    });
  });
});

async function sendToggleToTab(tabId) {
  if (!tabId) return;
  try {
    await toggleTabTranslation(tabId);
  } catch {
    // Page might not support content scripts
  }
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab?.id) return;
  if (info.menuItemId === "bt-toggle-translate") {
    sendToggleToTab(tab.id);
  } else if (
    info.menuItemId === "bt-selection-translate" ||
    info.menuItemId === "bt-selection-explain"
  ) {
    const mode = info.menuItemId === "bt-selection-explain" ? "explain" : "translate";
    const options = typeof info.frameId === "number" ? { frameId: info.frameId } : undefined;
    chrome.tabs
      .sendMessage(
        tab.id,
        {
          type: "OPEN_SELECTION_CARD",
          mode,
          text: info.selectionText || ""
        },
        options
      )
      .catch(() => {});
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command === "toggle-translate") {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.id) {
      sendToggleToTab(tab.id);
    }
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) return false;

  if (message.type === "TOP_FRAME_UNLOAD") {
    const tabId = sender?.tab?.id;
    if (tabId && sender.frameId === 0) {
      resetTabState(tabId);
    }
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === "TOP_FRAME_READY") {
    (async () => {
      await ensureTabStatesLoaded();
      const tabId = sender?.tab?.id;
      const topUrl = sender?.tab?.url || message.url || "";
      const topBaseUrl = getBaseUrl(topUrl);
      const topHost = extractHostFromUrl(topUrl) || message.host || "local-file";
      const topLang = String(message.lang || "").toLowerCase();
      if (tabId) {
        resetTabState(tabId, { topBaseUrl, topHost, topLang });
      }
      sendResponse({ ok: true, topHost, topLang });
    })();
    return true;
  }

  if (message.type === "SUB_FRAME_READY") {
    (async () => {
      await ensureTabStatesLoaded();
      const tabId = sender?.tab?.id;
      const topUrl = sender?.tab?.url || "";
      const st = tabId ? getOrCreateTabState(tabId) : createDefaultTabState();
      const topHost = st.topHost || extractHostFromUrl(topUrl) || message.host || "local-file";
      const topLang = st.topLang || "";
      sendResponse({
        ok: true,
        tabActive: Boolean(st.active),
        userStopped: Boolean(st.userStopped),
        topHost,
        topLang
      });
    })();
    return true;
  }

  if (message.type === "AUTO_START_TAB") {
    (async () => {
      await ensureTabStatesLoaded();
      const tabId = sender?.tab?.id;
      if (!tabId) {
        sendResponse({ ok: false });
        return;
      }
      const settings = await getSettings();
      if (!settings.autoTranslate || !settings.apiEndpoint?.trim() || !settings.model?.trim()) {
        sendResponse({ ok: false });
        return;
      }
      const st = getOrCreateTabState(tabId);
      const topHost = st.topHost || extractHostFromUrl(sender?.tab?.url || "");
      const excluded = Array.isArray(settings.excludedHosts)
        ? settings.excludedHosts.includes(topHost)
        : false;
      if (excluded || st.topLang.startsWith("zh") || st.userStopped) {
        sendResponse({ ok: false });
        return;
      }
      if (!st.active) {
        await startTabTranslation(tabId, { silent: true, retranslate: false });
      }
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (message.type === "FRAME_SCAN_RESULT") {
    const tabId = sender?.tab?.id;
    if (tabId) {
      const st = getOrCreateTabState(tabId);
      if (message.scanSeq === st.scanSeq && st.active && Number(message.count) > 0) {
        st.foundAny = true;
        if (!st.noticeSent) {
          st.noticeSent = true;
          if (st.noticeTimer) {
            clearTimeout(st.noticeTimer);
            st.noticeTimer = null;
          }
          setTabNotice(tabId, "已开启 ZY Translate 翻译", "ok");
        }
      }
    }
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === "REPORT_TAB_NOTICE") {
    const tabId = sender?.tab?.id;
    if (tabId && message.text) {
      setTabNotice(tabId, message.text, message.level || "info");
    }
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === "GET_TAB_STATE") {
    (async () => {
      await ensureTabStatesLoaded();
      const tabId = message.tabId;
      const st = tabId ? getOrCreateTabState(tabId) : createDefaultTabState();
      sendResponse({
        ok: true,
        isActive: Boolean(st.active),
        pageTokens: st.tokens || { ...ZERO_TOKENS },
        notice: st.notice || null
      });
    })();
    return true;
  }

  if (message.type === "TOGGLE_TAB_TRANSLATE") {
    (async () => {
      const res = await toggleTabTranslation(message.tabId);
      sendResponse(res);
    })();
    return true;
  }

  if (message.type === "RETRANSLATE_TAB") {
    (async () => {
      const res = await startTabTranslation(message.tabId, {
        silent: false,
        retranslate: true
      });
      sendResponse(res);
    })();
    return true;
  }

  if (message.type === "TRANSLATE_BATCH") {
    (async () => {
      try {
        await ensureTabStatesLoaded();
        const settings = await getSettings();
        const { translations, usage } = await translateBatch(message.texts, settings);
        if (sender?.tab?.id && usage?.totalTokens) {
          recordTabTokens(sender.tab.id, usage);
        }
        sendResponse({ ok: true, translations, usage });
      } catch (err) {
        sendResponse({ ok: false, error: err.message || String(err) });
      }
    })();
    return true;
  }

  if (message.type === "SELECTION_QUERY") {
    (async () => {
      try {
        await ensureTabStatesLoaded();
        const settings = await getSettings();
        const result = await querySelectionWithLLM(message, settings);
        if (sender?.tab?.id && result.usage?.totalTokens) {
          recordTabTokens(sender.tab.id, result.usage);
        }
        sendResponse({ ok: true, ...result });
      } catch (err) {
        sendResponse({ ok: false, error: err.message || String(err) });
      }
    })();
    return true;
  }

  if (message.type === "TEST_CONNECTION") {
    (async () => {
      try {
        const result = await testConnection(message.settings);
        sendResponse(result);
      } catch (err) {
        sendResponse({ ok: false, error: err.message || String(err) });
      }
    })();
    return true;
  }

  if (message.type === "FETCH_MODELS") {
    (async () => {
      try {
        const result = await fetchModelList(message.settings);
        sendResponse(result);
      } catch (err) {
        sendResponse({ ok: false, error: err.message || String(err) });
      }
    })();
    return true;
  }

  if (message.type === "CLEAR_CACHE") {
    translationCache.clear();
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === "RESET_TOKEN_STATS") {
    tokenWriteChain = tokenWriteChain.then(async () => {
      await chrome.storage.local.set({
        tokenStats: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
      });
      sendResponse({ ok: true });
    });
    return true;
  }

  return false;
});
