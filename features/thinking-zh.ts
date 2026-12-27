/**
 * thinking-zh —— 思考链自动译中（macOS / 全平台通用，不依赖定制前端）
 *
 * 工作机制：
 *   1. `message_end`：assistant 消息里的 thinking 块如果基本不是中文，就用配置的模型翻译，
 *      并把译文写回消息本身 —— 因此 Pi Web、TUI、落盘会话里看到的都是中文。
 *   2. `context`：把译文换回原文再发给模型 —— 模型上下文不受污染，Anthropic 的
 *      thinkingSignature 也不会因为改文本而失效。
 *   3. 译文 ↔ 原文映射落在 `~/.pi/agent/thinking-zh-cache.jsonl`（追加写，跨进程共享），
 *      所以旧会话重新打开时仍能换回原文。
 *
 * 命令：
 *   /thinking-zh                        查看状态
 *   /thinking-zh on|off                 开关自动翻译
 *   /thinking-zh model <provider>/<id>  切换翻译模型
 *   /thinking-zh prompt <文本>          追加翻译要求
 *   /thinking-zh test                   用当前模型试译一句，输出耗时
 *   /thinking-zh models                 列出可选的 provider/model
 *   /thinking-zh restore on|off         是否在发给模型前恢复原文（默认 on）
 *   /thinking-zh clear-cache            清空译文映射缓存
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

function getAgentDir(): string {
  const env = process.env.PI_CODING_AGENT_DIR?.trim();
  if (env) {
    if (env === "~") return homedir();
    if (env.startsWith("~/")) return join(homedir(), env.slice(2));
    return env;
  }
  return join(homedir(), ".pi", "agent");
}

export interface ThinkingZhModelRef {
  provider: string;
  modelId: string;
}

export interface BilibiliConfig {
  baseUrl: string;
  /** Index-Translate-2B / 9B / 35B-A3B */
  model: string;
  targetLang: string;
}

/** bilibili = Index-Translate 免费公网 API；pi = 用 pi 里配置的 provider 模型；
 *  bing/google = 免 Key 机器翻译（Bing 国内直连最快，Google 通常要走代理） */
export type TranslatorKind = "bilibili" | "pi" | "bing" | "google";

export interface ThinkingZhConfig {
  enabled: boolean;
  translator: TranslatorKind;
  bilibili: BilibiliConfig;
  model: ThinkingZhModelRef | null;
  extraPrompt: string;
  /** 翻译请求的思考等级（模型支持才生效，仅 pi 模式） */
  thinkingLevel: ThinkingLevel;
  /** 单次翻译请求的超时，毫秒 */
  timeoutMs: number;
  /** 单个 thinking 块的字符上限，超长则跳过（避免大请求拖慢回合） */
  maxChars: number;
  /** 发给模型前把译文换回原文（防止污染上下文 / 破坏 thinkingSignature） */
  restoreForModel: boolean;
}

const CONFIG_FILE = "thinking-zh.json";
const CACHE_FILE = "thinking-zh-cache.jsonl";
const LOG_FILE = "thinking-zh.log";
const VERSION = "1.5.0";
const CACHE_MAX_LINES = 5000;
const CACHE_KEEP_LINES = 2000;

const DEFAULT_MODEL: ThinkingZhModelRef = {
  provider: "magpie",
  modelId: "open-bigmodel/glm-4.5-flash",
};

const DEFAULTS: ThinkingZhConfig = {
  enabled: true,
  translator: "pi",
  bilibili: {
    baseUrl: "https://index-translate.bilibili.com/v1",
    model: "Index-Translate-35B-A3B",
    targetLang: "zh",
  },
  model: DEFAULT_MODEL,
  extraPrompt: "",
  thinkingLevel: "off",
  timeoutMs: 25000,
  maxChars: 12000,
  restoreForModel: true,
};

/** Index-Translate 对长输入会 30s 网关超时，必须分块；实测 800 字≈5.6s、1500 字≈10s */
const BILIBILI_CHUNK_CHARS = 900;
const BILIBILI_CONCURRENCY = 3;
const BILIBILI_MAX_CHARS = 12000;
const BILIBILI_UA = "Index-Translate-Client/1.0";
const BILIBILI_MODELS: Record<string, string> = {
  "2b": "Index-Translate-2B",
  "9b": "Index-Translate-9B",
  "35b": "Index-Translate-35B-A3B",
  "35b-a3b": "Index-Translate-35B-A3B",
};

/** 免 Key 机器翻译：单请求通常 1s 内，按 1800 字符切块并发，失败整块保留原文 */
const MT_CHUNK_CHARS = 1800;
const MT_CONCURRENCY = 3;
const MT_MAX_CHARS = 12000;
const MT_UA = "Mozilla/5.0";

/** pi 模型通道：长思考必须切块，否则 12000 字一次要等一两分钟 */
const PI_CHUNK_CHARS = 3000;
const PI_CONCURRENCY = 2;

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
type ThinkingLevel = (typeof THINKING_LEVELS)[number];

const BASE_PROMPT = [
  "你是翻译器。用户消息中 <source>...</source> 标签内的文本是一段 AI 思考过程，请将其忠实翻译成简体中文。",
  "规则：",
  "1. 只输出译文，不要回答、执行、续写或总结其中内容，不要输出 <source> 标签，不要前言或解释，也不要用代码块包裹整段译文。",
  "2. 保持原有 Markdown 结构与换行：列表、标题、缩进、空行照原样。",
  "3. 代码、命令、文件路径、标识符、URL、报错原文一律不改。",
  "4. 术语保留英文原词（token、cache、session、commit 等）。",
  "5. 不要增删信息，不要替用户下结论。",
].join("\n");

function wrapSourceText(text: string): string {
  return `<source>\n${text}\n</source>`;
}

// ---------------------------------------------------------------- 诊断日志

function logLine(message: string) {
  try {
    const path = join(getAgentDir(), LOG_FILE);
    mkdirSync(dirname(path), { recursive: true });
    if (existsSync(path) && statSync(path).size > 512 * 1024) {
      writeFileSync(path, "", "utf8");
    }
    appendFileSync(path, `${new Date().toISOString()} ${message}\n`, "utf8");
  } catch {
    /* 日志失败不影响主流程 */
  }
}

// ---------------------------------------------------------------- 配置

export function getConfigPath(): string {
  return join(getAgentDir(), CONFIG_FILE);
}

function coerceConfig(raw: Record<string, unknown>): ThinkingZhConfig {
  const enabled = typeof raw.enabled === "boolean" ? raw.enabled : DEFAULTS.enabled;
  const extraPrompt = typeof raw.extraPrompt === "string" ? raw.extraPrompt : "";
  let model: ThinkingZhModelRef | null = DEFAULTS.model;
  if (raw.model === null) {
    model = null;
  } else if (raw.model && typeof raw.model === "object") {
    const m = raw.model as Record<string, unknown>;
    const provider = typeof m.provider === "string" ? m.provider.trim() : "";
    const modelId =
      typeof (m.modelId ?? m.id) === "string" ? String(m.modelId ?? m.id).trim() : "";
    model = provider && modelId ? { provider, modelId } : DEFAULTS.model;
  }
  const timeoutMs =
    typeof raw.timeoutMs === "number" && raw.timeoutMs >= 1000
      ? Math.min(raw.timeoutMs, 120000)
      : DEFAULTS.timeoutMs;
  const maxChars =
    typeof raw.maxChars === "number" && raw.maxChars >= 200
      ? Math.min(raw.maxChars, 200000)
      : DEFAULTS.maxChars;
  const restoreForModel =
    typeof raw.restoreForModel === "boolean" ? raw.restoreForModel : DEFAULTS.restoreForModel;
  const thinking =
    typeof raw.thinkingLevel === "string" && (THINKING_LEVELS as readonly string[]).includes(raw.thinkingLevel)
      ? (raw.thinkingLevel as ThinkingLevel)
      : DEFAULTS.thinkingLevel;

  const translator: TranslatorKind =
    raw.translator === "pi" ||
    raw.translator === "bing" ||
    raw.translator === "google" ||
    raw.translator === "bilibili"
      ? raw.translator
      : DEFAULTS.translator;
  const rawBili = (raw.bilibili && typeof raw.bilibili === "object" ? raw.bilibili : {}) as Record<
    string,
    unknown
  >;
  const bilibili: BilibiliConfig = {
    baseUrl:
      typeof rawBili.baseUrl === "string" && rawBili.baseUrl.trim()
        ? rawBili.baseUrl.trim().replace(/\/+$/, "")
        : DEFAULTS.bilibili.baseUrl,
    model:
      typeof rawBili.model === "string" && rawBili.model.trim()
        ? rawBili.model.trim()
        : DEFAULTS.bilibili.model,
    targetLang:
      typeof rawBili.targetLang === "string" && rawBili.targetLang.trim()
        ? rawBili.targetLang.trim()
        : DEFAULTS.bilibili.targetLang,
  };

  return {
    enabled,
    translator,
    bilibili,
    model,
    extraPrompt,
    thinkingLevel: thinking,
    timeoutMs,
    maxChars,
    restoreForModel,
  };
}

export function loadConfig(): ThinkingZhConfig {
  const path = getConfigPath();
  if (!existsSync(path)) return { ...DEFAULTS };
  try {
    return coerceConfig(JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>);
  } catch {
    return { ...DEFAULTS };
  }
}

export function saveConfig(next: ThinkingZhConfig): ThinkingZhConfig {
  const path = getConfigPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(next, null, 2) + "\n", "utf8");
  return next;
}

// ---------------------------------------------------------------- 译文/原文缓存

let cacheIndex: Map<string, string> | null = null;
let cacheLines = 0;
let cacheBytes = -1;
let cachePath = "";

function getCachePath(): string {
  return join(getAgentDir(), CACHE_FILE);
}

function hashText(text: string): string {
  return createHash("sha1").update(text).digest("hex");
}

function ensureCache(): Map<string, string> {
  const path = getCachePath();
  if (cacheIndex && cachePath === path) return cacheIndex;
  const index = new Map<string, string>();
  cacheLines = 0;
  cachePath = path;
  if (existsSync(path)) {
    try {
      const lines = readFileSync(path, "utf8").split("\n");
      cacheLines = lines.length;
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line) as { h?: string; o?: string };
          if (typeof rec.h === "string" && typeof rec.o === "string") index.set(rec.h, rec.o);
        } catch {
          /* 跳过坏行 */
        }
      }
    } catch {
      /* 读不到就当空缓存 */
    }
  }
  cacheIndex = index;
  try {
    cacheBytes = statSync(path).size;
  } catch {
    cacheBytes = -1;
  }
  return index;
}

/** 其它会话进程可能往缓存里追加了新映射，查不到时按文件大小重载一次 */
function refreshCacheIfChanged() {
  const path = getCachePath();
  if (!cacheIndex || cachePath !== path) {
    ensureCache();
    return;
  }
  try {
    if (statSync(path).size === cacheBytes) return;
  } catch {
    return;
  }
  cacheIndex = null;
  cacheBytes = -1;
  ensureCache();
}

function rememberTranslation(translated: string, original: string) {
  const index = ensureCache();
  const key = hashText(translated);
  if (index.get(key) === original) return;
  index.set(key, original);
  try {
    const path = getCachePath();
    mkdirSync(dirname(path), { recursive: true });
    if (cacheLines >= CACHE_MAX_LINES) {
      // 压缩：只保留最近一部分
      const entries = Array.from(index.entries()).slice(-CACHE_KEEP_LINES);
      index.clear();
      const body = entries
        .map(([h, o]) => JSON.stringify({ h, o }))
        .join("\n");
      writeFileSync(path, body + (body ? "\n" : ""), "utf8");
      cacheLines = entries.length;
      return;
    }
    appendFileSync(path, JSON.stringify({ h: key, o: original }) + "\n", "utf8");
    cacheLines += 1;
  } catch {
    /* 写失败不影响翻译 */
  }
}

function originalForTranslated(text: string): string | undefined {
  const key = hashText(text);
  const hit = ensureCache().get(key);
  if (hit) return hit;
  refreshCacheIfChanged();
  return ensureCache().get(key);
}

export function clearCache() {
  cacheIndex = new Map();
  cacheLines = 0;
  cacheBytes = 0;
  cachePath = getCachePath();
  try {
    writeFileSync(cachePath, "", "utf8");
  } catch {
    /* ignore */
  }
}

export function cacheSize(): number {
  return ensureCache().size;
}

// ---------------------------------------------------------------- 翻译

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;
const LETTER_RE = /[A-Za-z]/g;
const BILI_LEAK_RE = /^压缩理念[：:]\s*\n-\s*所有压缩都/;

function stripNonProse(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`\n]+`/g, " ")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/(?:~|\/|\.\.?\/)[\w./:@~-]+/g, " ")
    .replace(/(?:^|\s)--?[A-Za-z0-9][\w.=:-]*/g, " ")
    .replace(/\b[A-Za-z_][\w.-]*=[^\s"'`]+/g, " ")
    .replace(
      /\b(?:[a-z]+[A-Z][A-Za-z0-9]*|[A-Za-z0-9]+_[A-Za-z0-9_]+|[A-Za-z]+-[A-Za-z0-9-]+|[A-Za-z]+\d+[A-Za-z0-9]*)\b/g,
      " ",
    );
}

/** 判断文本是否已经是中文（先剔除代码/路径/命令参数/标识符再统计中文占比） */
export function isMostlyChinese(text: string): boolean {
  const stripped = stripNonProse(text);
  if (!stripped.trim()) return true;
  const cjk = stripped.match(CJK_RE)?.length ?? 0;
  const letters = stripped.match(LETTER_RE)?.length ?? 0;
  if (cjk === 0) return letters < 12;
  if (cjk >= 10 && cjk >= letters * 0.4) return true;
  return cjk >= letters * 0.6 && cjk >= stripped.length * 0.12;
}

function stripFence(text: string): string {
  const trimmed = text.trim();
  const fenced = /^```[a-zA-Z0-9_-]*\n([\s\S]*?)\n```$/.exec(trimmed);
  return fenced ? fenced[1].trim() : trimmed;
}

export function stripTranslationWrappers(text: string): string {
  let out = stripThinkTags(text);
  out = stripFence(out);
  const sourceTag = /^<source>\s*([\s\S]*?)\s*<\/source>$/i.exec(out.trim());
  if (sourceTag) out = sourceTag[1];
  return out.trim();
}

export function isValidTranslation(
  original: string,
  translated: string,
): { ok: boolean; reason?: string } {
  const out = translated.trim();
  if (!out) return { ok: false, reason: "empty output" };
  if (BILI_LEAK_RE.test(out)) return { ok: false, reason: "bili prompt leaked" };
  const cjk = out.match(CJK_RE)?.length ?? 0;
  if (cjk === 0 || !isMostlyChinese(out)) {
    return { ok: false, reason: `output not Chinese (${out.length} chars)` };
  }
  if (out.length > Math.max(original.length * 2.2, original.length + 500)) {
    return { ok: false, reason: `output too long (${original.length} -> ${out.length} chars)` };
  }
  if (original.length >= 250 && out.length < original.length * 0.14) {
    return { ok: false, reason: `output too short (${original.length} -> ${out.length} chars)` };
  }
  return { ok: true };
}

function buildSystemPrompt(cfg: ThinkingZhConfig): string {
  const extra = cfg.extraPrompt.trim();
  return extra ? `${BASE_PROMPT}\n\n附加要求：\n${extra}` : BASE_PROMPT;
}

/** 按段落/行切块，尽量不切断代码块；超长行硬切 */
function splitChunks(text: string, limit: number): string[] {
  if (text.length <= limit) return [text];
  const parts: string[] = [];
  let current = "";

  const flush = () => {
    if (current.trim()) parts.push(current.trim());
    current = "";
  };

  for (const paragraph of text.split(/\n{2,}/)) {
    const piece = paragraph.trim();
    if (!piece) continue;
    if (current && current.length + piece.length + 2 > limit) flush();
    if (piece.length <= limit) {
      current = current ? `${current}\n\n${piece}` : piece;
      continue;
    }
    flush();
    for (const line of piece.split("\n")) {
      if (line.length > limit) {
        flush();
        for (let i = 0; i < line.length; i += limit) parts.push(line.slice(i, i + limit));
        continue;
      }
      if (current && current.length + line.length + 1 > limit) flush();
      current = current ? `${current}\n${line}` : line;
    }
  }
  flush();
  return parts.length ? parts : [text];
}

function buildBilibiliPrompt(text: string, cfg: ThinkingZhConfig): string {
  const langName = cfg.bilibili.targetLang === "zh" ? "中文" : cfg.bilibili.targetLang;
  const constraints = cfg.extraPrompt
    .trim()
    .split("\n")
    .map((line) => line.trim().replace(/^\d+[.、)]\s*/, ""))
    .filter(Boolean);
  if (!constraints.length) {
    return `请将以下文本翻译为${langName}，直接输出翻译结果，不要进行任何解释。\n\n${text}`;
  }
  const reqLines = constraints.map((line, index) => `${index + 1}. 【注意】${line}`).join("\n");
  return [
    `请将以下文本翻译为${langName}，并且严格遵循所有约束要求。`,
    "",
    "【源文】",
    text,
    "",
    "【约束要求】",
    reqLines,
    "",
    "只输出译文，不要有任何额外说明。",
  ].join("\n");
}

function stripThinkTags(text: string): string {
  let out = text;
  if (out.includes("</think>")) out = out.split("</think>").pop() ?? out;
  return out.replace(/^\s*<think>\s*/i, "").trim();
}

/**
 * 直连 POST。故意不用全局 fetch：billion-context 会拦截形似模型请求的 JSON body
 * 做前缀亲和与压缩改写，Index-Translate 收到改写后的 body 会返回 400 invalid_request。
 */
async function postRaw(
  url: string,
  body: string,
  contentType: string,
  userAgent: string,
  signal: AbortSignal,
  extraHeaders?: Record<string, string>,
): Promise<{ status: number; text: string }> {
  const mod = url.startsWith("http://") ? await import("node:http") : await import("node:https");
  const headers: Record<string, string | number> = {};
  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      if (value === undefined) continue;
      const lower = key.toLowerCase();
      if (lower === "content-type" || lower === "user-agent" || lower === "content-length") continue;
      headers[key] = value;
    }
  }
  headers["Content-Type"] = contentType;
  headers["User-Agent"] = userAgent;
  headers["Content-Length"] = Buffer.byteLength(body, "utf8");
  return await new Promise((resolve, reject) => {
    const req = mod.request(
      url,
      {
        method: "POST",
        headers,
      },
      (r) => {
        const chunks: Buffer[] = [];
        r.on("data", (c) => chunks.push(Buffer.from(c)));
        r.on("end", () =>
          resolve({ status: r.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    const onAbort = () => {
      req.destroy(Object.assign(new Error("aborted"), { name: "AbortError" }));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    req.on("close", () => signal.removeEventListener("abort", onAbort));
    req.on("error", (e) => reject(e));
    req.end(body);
  });
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** 调用 Index-Translate 免费公网 API（兼容 OpenAI，无需 API Key） */
async function translateChunkBilibili(
  text: string,
  cfg: ThinkingZhConfig,
  signal: AbortSignal,
): Promise<{ text: string | null; error?: string }> {
  try {
    const payload = JSON.stringify({
      model: cfg.bilibili.model,
      messages: [{ role: "user", content: buildBilibiliPrompt(text, cfg) }],
      temperature: 0,
      max_tokens: 4096,
      stream: false,
      chat_template_kwargs: { enable_thinking: false },
    });
    const res = await postRaw(
      `${cfg.bilibili.baseUrl}/chat/completions`,
      payload,
      "application/json",
      BILIBILI_UA,
      signal,
    );
    if (res.status < 200 || res.status >= 300) {
      return {
        text: null,
        error: `HTTP ${res.status} ${res.text.replace(/\s+/g, " ").slice(0, 300)}`,
      };
    }
    const data = JSON.parse(res.text) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = data.choices?.[0]?.message?.content;
    if (typeof content !== "string") return { text: null, error: "no content field" };
    const cleaned = stripThinkTags(content);
    return { text: cleaned || null, error: cleaned ? undefined : "empty after strip" };
  } catch (error) {
    const name = error instanceof Error ? error.name : "unknown";
    return { text: null, error: name === "AbortError" ? "timeout" : `fetch error: ${name}` };
  }
}

async function translateWithBilibili(text: string, cfg: ThinkingZhConfig): Promise<string | null> {
  if (text.length > BILIBILI_MAX_CHARS) {
    logLine(`skip bilibili: ${text.length} chars > ${BILIBILI_MAX_CHARS}`);
    return null;
  }
  const chunks = splitChunks(text, BILIBILI_CHUNK_CHARS);
  // 网关 30s 硬超时，单请求不能用更长的超时
  const perChunkTimeout = Math.min(cfg.timeoutMs, 28000);
  const results: Array<string | null> = new Array(chunks.length).fill(null);
  let cursor = 0;
  let failure = "";

  const worker = async () => {
    while (cursor < chunks.length) {
      const index = cursor++;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), perChunkTimeout);
      try {
        const result = await translateChunkBilibili(chunks[index], cfg, controller.signal);
        results[index] = result.text;
        if (!result.text) failure = `chunk ${index} (${chunks[index].length} chars): ${result.error}`;
      } finally {
        clearTimeout(timer);
      }
      if (!results[index]) return; // 任何一块失败就整体保持原文
    }
  };

  const startedAt = Date.now();
  await Promise.all(
    Array.from({ length: Math.min(BILIBILI_CONCURRENCY, chunks.length) }, () => worker()),
  );
  const elapsed = Date.now() - startedAt;
  if (results.some((item) => !item)) {
    logLine(
      `fail bilibili: ${text.length} chars, ${chunks.length} chunks, ${elapsed}ms, ${failure}`,
    );
    return null;
  }
  logLine(`ok bilibili: ${text.length} chars, ${chunks.length} chunks, ${elapsed}ms`);
  return results.join("\n\n");
}

// ---------------------------------------------------------------- 免 Key 机器翻译（Bing / Google）

/** 机器翻译不认 Markdown，先把代码类片段抠成占位符，译完再塞回去 */
function protectCode(text: string): { masked: string; slots: string[] } {
  const slots: string[] = [];
  const keep = (fragment: string) => {
    slots.push(fragment);
    return `〔C${slots.length - 1}〕`;
  };
  let masked = text.replace(/```[\s\S]*?```/g, (m) => keep(m));
  masked = masked.replace(/`[^`\n]+`/g, (m) => keep(m));
  return { masked, slots };
}

/** Bing 会把 〔C0〕 改写成 [C0]，还原时兼容半角/全角括号 */
function restoreCode(text: string, slots: string[]): string {
  return text.replace(/[〔[（(]\s*C(\d+)\s*[〕\]）)]/gi, (whole, index: string) => {
    const slot = slots[Number(index)];
    return slot ?? whole;
  });
}

/** 微软 Edge 翻译：免 Key、国内直连、单请求约 1s */
async function translateChunkBing(
  text: string,
  signal: AbortSignal,
): Promise<{ text: string | null; error?: string }> {
  try {
    const url = "https://edge.microsoft.com/translate/translatetext?to=zh-Hans&isEnterpriseClient=false";
    const res = await postRaw(url, JSON.stringify([text]), "application/json", MT_UA, signal);
    if (res.status < 200 || res.status >= 300) {
      return {
        text: null,
        error: `HTTP ${res.status} ${res.text.replace(/\s+/g, " ").slice(0, 200)}`,
      };
    }
    const data = JSON.parse(res.text) as Array<{ translations?: Array<{ text?: string }> }>;
    const out = data?.[0]?.translations?.[0]?.text;
    return typeof out === "string" && out.trim()
      ? { text: out.trim() }
      : { text: null, error: "no translation field" };
  } catch (error) {
    const name = error instanceof Error ? error.name : "unknown";
    return { text: null, error: name === "AbortError" ? "timeout" : `request error: ${name}` };
  }
}

/** 谷歌 translate_a 免费端点：免 Key，但国内通常要走代理，故只作备选 */
async function translateChunkGoogle(
  text: string,
  signal: AbortSignal,
): Promise<{ text: string | null; error?: string }> {
  try {
    const body = new URLSearchParams({
      client: "gtx",
      sl: "auto",
      tl: "zh-CN",
      dt: "t",
      q: text,
    }).toString();
    const res = await postRaw(
      "https://translate.googleapis.com/translate_a/single",
      body,
      "application/x-www-form-urlencoded",
      MT_UA,
      signal,
    );
    if (res.status < 200 || res.status >= 300) {
      return {
        text: null,
        error: `HTTP ${res.status} ${res.text.replace(/\s+/g, " ").slice(0, 200)}`,
      };
    }
    const data = JSON.parse(res.text) as unknown;
    const segments = Array.isArray(data) && Array.isArray((data as unknown[])[0])
      ? ((data as unknown[])[0] as unknown[])
      : [];
    const out = segments
      .map((seg) => (Array.isArray(seg) && typeof seg[0] === "string" ? seg[0] : ""))
      .join("")
      .trim();
    return out ? { text: out } : { text: null, error: "no translation segments" };
  } catch (error) {
    const name = error instanceof Error ? error.name : "unknown";
    return { text: null, error: name === "AbortError" ? "timeout" : `request error: ${name}` };
  }
}

async function translateWithMt(text: string, cfg: ThinkingZhConfig): Promise<string | null> {
  const kind = cfg.translator === "google" ? "google" : "bing";
  if (text.length > MT_MAX_CHARS) {
    logLine(`skip ${kind}: ${text.length} chars > ${MT_MAX_CHARS}`);
    return null;
  }
  const { masked, slots } = protectCode(text);
  const chunks = splitChunks(masked, MT_CHUNK_CHARS);
  const results: Array<string | null> = new Array(chunks.length).fill(null);
  let cursor = 0;
  let failure = "";

  const worker = async () => {
    while (cursor < chunks.length) {
      const index = cursor++;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
      try {
        const result =
          kind === "google"
            ? await translateChunkGoogle(chunks[index], controller.signal)
            : await translateChunkBing(chunks[index], controller.signal);
        results[index] = result.text;
        if (!result.text) failure = `chunk ${index} (${chunks[index].length} chars): ${result.error}`;
      } finally {
        clearTimeout(timer);
      }
      if (!results[index]) return;
    }
  };

  const startedAt = Date.now();
  await Promise.all(Array.from({ length: Math.min(MT_CONCURRENCY, chunks.length) }, () => worker()));
  const elapsed = Date.now() - startedAt;
  if (results.some((item) => !item)) {
    logLine(`fail ${kind}: ${text.length} chars, ${chunks.length} chunks, ${elapsed}ms, ${failure}`);
    return null;
  }
  logLine(`ok ${kind}: ${text.length} chars, ${chunks.length} chunks, ${elapsed}ms`);
  return restoreCode(results.join("\n\n"), slots);
}

/**
 * 用配置的翻译器翻译一段思考文本。失败返回 null（调用方保持原文）。
 */
export async function translateText(
  ctx: ExtensionContext,
  text: string,
  cfg: ThinkingZhConfig,
): Promise<string | null> {
  if (cfg.translator === "bilibili") {
    return translateWithBilibili(text, cfg);
  }
  if (cfg.translator === "bing" || cfg.translator === "google") {
    return translateWithMt(text, cfg);
  }
  return translateWithPiModel(ctx, text, cfg);
}

async function translateChunkPiModel(
  ctx: ExtensionContext,
  text: string,
  cfg: ThinkingZhConfig,
  model: NonNullable<ReturnType<ExtensionContext["modelRegistry"]["find"]>>,
): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
  try {
    const registry = ctx.modelRegistry as unknown as {
      getApiKeyAndHeaders?: (m: typeof model) => Promise<{
        ok: boolean;
        apiKey?: string;
        headers?: Record<string, string>;
        baseUrl?: string;
        error?: string;
      }>;
      getApiKeyForProvider?: (provider: string) => Promise<string | undefined>;
    };
    const modelMeta = model as unknown as {
      id: string;
      provider: string;
      api?: string;
      baseUrl?: string;
      headers?: Record<string, string>;
      reasoning?: boolean;
    };

    const auth = registry.getApiKeyAndHeaders ? await registry.getApiKeyAndHeaders(model) : undefined;
    const apiKey =
      (auth?.ok ? auth.apiKey : undefined) ??
      (registry.getApiKeyForProvider ? await registry.getApiKeyForProvider(modelMeta.provider) : undefined);
    const baseUrl = ((auth?.ok && auth.baseUrl) || modelMeta.baseUrl || "").trim().replace(/\/+$/, "");

    if (modelMeta.api === "openai-completions" && /^https?:\/\//.test(baseUrl)) {
      const headers: Record<string, string> = {
        ...(modelMeta.headers ?? {}),
        ...(auth?.ok ? auth.headers ?? {} : {}),
      };
      const hasAuthHeader = Object.keys(headers).some((k) => k.toLowerCase() === "authorization");
      if (!hasAuthHeader && apiKey) {
        headers.Authorization = `Bearer ${apiKey}`;
      }

      const basePayload = {
        model: modelMeta.id,
        messages: [
          { role: "system", content: buildSystemPrompt(cfg) },
          { role: "user", content: wrapSourceText(text) },
        ],
        temperature: 0.2,
        max_tokens: 8192,
        stream: false,
      };
      const extraThinking: Record<string, unknown> = {};
      const supportsReasoning = Boolean(modelMeta.reasoning) || /glm/i.test(modelMeta.id);
      if (cfg.thinkingLevel === "off" && supportsReasoning) {
        extraThinking.thinking = { type: "disabled" };
        extraThinking.chat_template_kwargs = { enable_thinking: false };
      } else if (cfg.thinkingLevel !== "off") {
        extraThinking.reasoning_effort = cfg.thinkingLevel;
      }
      const hasExtraThinking = Object.keys(extraThinking).length > 0;
      let activePayload: Record<string, unknown> = hasExtraThinking
        ? { ...basePayload, ...extraThinking }
        : basePayload;

      const endpoint = `${baseUrl}/chat/completions`;
      let res = await postRaw(
        endpoint,
        JSON.stringify(activePayload),
        "application/json",
        `pi-thinking-zh/${VERSION}`,
        controller.signal,
        headers,
      );
      if (res.status === 400 && hasExtraThinking && !controller.signal.aborted) {
        activePayload = basePayload;
        res = await postRaw(
          endpoint,
          JSON.stringify(activePayload),
          "application/json",
          `pi-thinking-zh/${VERSION}`,
          controller.signal,
          headers,
        );
      }
      if (res.status === 429 && !controller.signal.aborted) {
        await sleepAbortable(1500, controller.signal);
        if (!controller.signal.aborted) {
          res = await postRaw(
            endpoint,
            JSON.stringify(activePayload),
            "application/json",
            `pi-thinking-zh/${VERSION}`,
            controller.signal,
            headers,
          );
        }
      }
      if (res.status < 200 || res.status >= 300) {
        logLine(`fail pi: HTTP ${res.status} ${res.text.replace(/\s+/g, " ").slice(0, 200)}`);
        return null;
      }
      const data = JSON.parse(res.text) as {
        choices?: Array<{ message?: { content?: string | null } }>;
      };
      const rawContent = data.choices?.[0]?.message?.content;
      if (typeof rawContent !== "string") {
        logLine("fail pi: no content field");
        return null;
      }
      const cleaned = stripTranslationWrappers(rawContent);
      const verdict = isValidTranslation(text, cleaned);
      if (!verdict.ok) {
        logLine(`fail pi: ${verdict.reason}`);
        return null;
      }
      return cleaned;
    }

    // 非 openai-completions 模型兜底走 registry.complete，并显式带直通头绕开 billion-context 改写
    const options: Record<string, unknown> = {
      maxTokens: 8192,
      temperature: 0.2,
      signal: controller.signal,
      headers: {
        "x-bili-passthrough": "1",
        "x-bili-plugin-bypass": "1",
      },
    };
    if (cfg.thinkingLevel !== "off") {
      // openai-completions 用 reasoningEffort，其它适配器用 reasoning
      options.reasoningEffort = cfg.thinkingLevel;
      options.reasoning = cfg.thinkingLevel;
    }
    const res = await ctx.modelRegistry.complete(
      model,
      {
        systemPrompt: buildSystemPrompt(cfg),
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: wrapSourceText(text) }],
            timestamp: Date.now(),
          },
        ],
      },
      options as never,
    );
    const out = res.content
      .filter((block): block is { type: "text"; text: string } => block.type === "text")
      .map((block) => block.text)
      .join("")
      .trim();
    if (!out) return null;
    const cleaned = stripTranslationWrappers(out);
    const verdict = isValidTranslation(text, cleaned);
    if (!verdict.ok) {
      logLine(`fail pi: ${verdict.reason}`);
      return null;
    }
    return cleaned;
  } catch (error) {
    const msg =
      error instanceof Error && error.name === "AbortError"
        ? "timeout"
        : error instanceof Error
          ? error.message
          : String(error);
    logLine(`fail pi: ${msg}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function translateWithPiModel(
  ctx: ExtensionContext,
  text: string,
  cfg: ThinkingZhConfig,
): Promise<string | null> {
  if (!cfg.model) {
    logLine("fail pi: no model configured");
    return null;
  }
  const model = ctx.modelRegistry.find(cfg.model.provider, cfg.model.modelId);
  if (!model) {
    logLine(`fail pi: model not found ${cfg.model.provider}/${cfg.model.modelId}`);
    return null;
  }
  if (text.length <= PI_CHUNK_CHARS) {
    const single = await translateChunkPiModel(ctx, text, cfg, model);
    logLine(`pi: ${text.length} chars -> ${single ? `${single.length} chars` : "failed"}`);
    return single;
  }

  const chunks = splitChunks(text, PI_CHUNK_CHARS);
  const results: Array<string | null> = new Array(chunks.length).fill(null);
  let cursor = 0;
  const worker = async () => {
    while (cursor < chunks.length) {
      const index = cursor++;
      results[index] = await translateChunkPiModel(ctx, chunks[index], cfg, model);
      if (!results[index]) return; // 任何一块失败就整体保持原文
    }
  };

  const startedAt = Date.now();
  await Promise.all(
    Array.from({ length: Math.min(PI_CONCURRENCY, chunks.length) }, () => worker()),
  );
  const elapsed = Date.now() - startedAt;
  if (results.some((item) => !item)) {
    logLine(`fail pi: ${text.length} chars, ${chunks.length} chunks, ${elapsed}ms`);
    return null;
  }
  logLine(`ok pi: ${text.length} chars, ${chunks.length} chunks, ${elapsed}ms`);
  return results.join("\n\n");
}

// ---------------------------------------------------------------- 类型（结构性，避免依赖内部类型导出）

interface ThinkingBlock {
  type: "thinking";
  thinking: string;
  thinkingOriginal?: string;
  thinkingSignature?: string;
  redacted?: boolean;
}

interface AssistantLike {
  role: string;
  content?: unknown;
  stopReason?: string;
}

function thinkingBlocks(message: AssistantLike): ThinkingBlock[] {
  if (!Array.isArray(message.content)) return [];
  return message.content.filter(
    (block): block is ThinkingBlock =>
      !!block &&
      typeof block === "object" &&
      (block as ThinkingBlock).type === "thinking" &&
      typeof (block as ThinkingBlock).thinking === "string",
  );
}

// ---------------------------------------------------------------- 插件装配

function formatStatus(cfg: ThinkingZhConfig): string {
  const modelText = cfg.model ? `${cfg.model.provider}/${cfg.model.modelId}` : "未设置";
  const translatorText =
    cfg.translator === "bilibili"
      ? `bilibili（${cfg.bilibili.model} → ${cfg.bilibili.targetLang}，${cfg.bilibili.baseUrl}）`
      : cfg.translator === "pi"
        ? `pi 模型（${modelText}，思考 ${cfg.thinkingLevel}）`
        : `免 Key 机器翻译（${cfg.translator === "google" ? "Google translate_a" : "微软 Edge 翻译"} → 简体中文）`;
  return [
    "thinking-zh 状态",
    `自动翻译: ${cfg.enabled ? "开启" : "关闭"}`,
    `翻译器: ${translatorText}`,
    `发给模型前恢复原文: ${cfg.restoreForModel ? "开启" : "关闭"}`,
    `单块字符上限: ${cfg.maxChars} · 超时: ${cfg.timeoutMs}ms`,
    `附加提示词: ${cfg.extraPrompt.trim() || "无"}`,
    `译文缓存: ${cacheSize()} 条`,
    `配置文件: ${getConfigPath()}`,
  ].join("\n");
}

function listConfiguredModels(): string[] {
  const path = join(getAgentDir(), "models.json");
  if (!existsSync(path)) return [];
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as {
      providers?: Record<string, { models?: Array<{ id?: string } | string> }>;
    };
    const lines: string[] = [];
    for (const [provider, conf] of Object.entries(raw.providers ?? {})) {
      const models = (conf.models ?? []).map((m) => (typeof m === "string" ? m : m?.id ?? "")).filter(Boolean);
      if (!models.length) continue;
      lines.push(`${provider}: ${models.join(", ")}`);
    }
    return lines;
  } catch {
    return [];
  }
}

function updateStatusBar(ctx: ExtensionContext, cfg: ThinkingZhConfig) {
  if (!ctx.hasUI) return;
  try {
    if (ctx.mode === "tui") {
      // pi-web 把 `command:` 前缀的状态键渲染成可点击按钮，点击发送 /thinking-zh toggle
      ctx.ui.setStatus(
        "command:/thinking-zh toggle",
        cfg.enabled ? "思考译中: 开" : "思考译中: 关",
      );
    }
  } catch {
    /* ignore */
  }
}

export function thinkingZhExtension(pi: ExtensionAPI) {
  pi.on("session_start", async (_event, ctx) => {
    const cfg = loadConfig();
    logLine(
      `session_start v${VERSION} translator=${cfg.translator} model=${
        cfg.translator === "bilibili"
          ? cfg.bilibili.model
          : cfg.translator === "pi"
            ? `${cfg.model?.provider}/${cfg.model?.modelId}`
            : cfg.translator
      } enabled=${cfg.enabled}`,
    );
    updateStatusBar(ctx, cfg);
  });

  // 1) 消息结束后把 thinking 翻成中文，写回消息（Pi Web / TUI / 落盘都看得到）
  pi.on("message_end", async (event, ctx) => {
    const cfg = loadConfig();
    if (!cfg.enabled) return;

    const message = event.message as unknown as AssistantLike;
    if (message.role !== "assistant") return;
    if (message.stopReason === "error" || message.stopReason === "aborted") return;

    const blocks = thinkingBlocks(message);
    if (!blocks.length) return;

    const targets = blocks.filter(
      (block) =>
        !block.redacted &&
        block.thinking.trim().length >= 20 &&
        block.thinking.length <= cfg.maxChars &&
        !isMostlyChinese(block.thinking),
    );
    if (!targets.length) {
      logLine(
        `skip message_end: ${blocks.length} thinking block(s), none eligible (${blocks.map((b) => b.thinking.length).join("/")} chars)`,
      );
      return;
    }

    logLine(
      `translate start: ${targets.length} block(s), ${targets.reduce((sum, b) => sum + b.thinking.length, 0)} chars, translator=${cfg.translator}`,
    );

    const translated = await Promise.all(
      targets.map(async (block) => ({ block, text: await translateText(ctx, block.thinking, cfg) })),
    );

    let changed = false;
    const content = (message.content as unknown[]).map((block) => {
      const hit = translated.find((item) => item.block === block);
      if (!hit?.text || hit.text === hit.block.thinking) return block;
      rememberTranslation(hit.text, hit.block.thinking);
      changed = true;
      return {
        ...(block as object),
        thinking: hit.text,
        thinkingOriginal: hit.block.thinking,
      };
    });
    if (!changed) return;
    logLine(`translate applied: ${translated.filter((item) => item.text).length} block(s)`);
    return { message: { ...(message as object), content } as never };
  });

  // 2) 发给模型前把译文换回原文（并剥离 thinkingOriginal，防止污染上下文或破坏签名）
  pi.on("context", async (event) => {
    const cfg = loadConfig();

    let changed = false;
    const messages = event.messages.map((message) => {
      const candidate = message as unknown as AssistantLike;
      if (candidate.role !== "assistant" || !Array.isArray(candidate.content)) return message;
      let touched = false;
      const content = (candidate.content as unknown[]).map((block) => {
        const thinking = block as ThinkingBlock;
        if (!thinking || thinking.type !== "thinking" || typeof thinking.thinking !== "string") return block;
        const record = block as Record<string, unknown>;
        const hasOrigProp = Object.prototype.hasOwnProperty.call(record, "thinkingOriginal");
        const inlineOriginal =
          typeof thinking.thinkingOriginal === "string" && thinking.thinkingOriginal
            ? thinking.thinkingOriginal
            : undefined;
        const original = cfg.restoreForModel
          ? inlineOriginal ?? originalForTranslated(thinking.thinking)
          : undefined;
        if (!original && !hasOrigProp) return block;
        touched = true;
        changed = true;
        const next: Record<string, unknown> = { ...record };
        if (original) next.thinking = original;
        delete next.thinkingOriginal;
        return next;
      });
      return touched ? ({ ...(message as object), content } as never) : message;
    });
    if (!changed) return;
    return { messages };
  });

  pi.registerCommand("thinking-zh", {
    description:
      "思考链中文翻译（/thinking-zh [status|on|off|toggle|bilibili <2b|9b|35b>|translator bing|google|bilibili|pi|model <provider/id> [等级]|thinking <等级>|prompt <文本>|test|models|restore on|off|clear-cache]）",
    getArgumentCompletions: (prefix) => {
      const candidates = [
        "status",
        "on",
        "off",
        "toggle",
        "bilibili 2b",
        "bilibili 9b",
        "bilibili 35b",
        "translator bing",
        "translator google",
        "translator bilibili",
        "translator pi",
        "model ",
        "thinking ",
        "prompt ",
        "test",
        "models",
        "restore on",
        "restore off",
        "clear-cache",
      ];
      return candidates
        .filter((item) => item.startsWith(prefix))
        .map((value) => ({ value, label: value.trim() }));
    },
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      const cfg = loadConfig();

      if (!trimmed || trimmed === "status") {
        ctx.ui.notify(formatStatus(cfg), "info");
        return;
      }

      if (trimmed === "on" || trimmed === "off" || trimmed === "toggle") {
        const enabled = trimmed === "toggle" ? !cfg.enabled : trimmed === "on";
        const updated = saveConfig({ ...cfg, enabled });
        updateStatusBar(ctx, updated);
        ctx.ui.notify(`思考自动翻译已${updated.enabled ? "开启" : "关闭"}`, "info");
        return;
      }

      if (trimmed.startsWith("model ")) {
        const tokens = trimmed.slice(6).trim().split(/\s+/);
        const spec = tokens[0] ?? "";
        const level = tokens[1];
        const slash = spec.indexOf("/");
        if (slash <= 0 || slash === spec.length - 1) {
          ctx.ui.notify(
            "格式错误，请使用：/thinking-zh model <provider>/<modelId> [思考等级]",
            "warning",
          );
          return;
        }
        if (level && !(THINKING_LEVELS as readonly string[]).includes(level)) {
          ctx.ui.notify(`思考等级只能是：${THINKING_LEVELS.join(" / ")}`, "warning");
          return;
        }
        const provider = spec.slice(0, slash).trim();
        const modelId = spec.slice(slash + 1).trim();
        const exists = ctx.modelRegistry.find(provider, modelId);
        saveConfig({
          ...cfg,
          translator: "pi",
          model: { provider, modelId },
          thinkingLevel: (level as ThinkingLevel) ?? cfg.thinkingLevel,
        });
        ctx.ui.notify(
          exists
            ? `翻译器已切到 pi 模型 ${provider}/${modelId}（思考 ${level ?? cfg.thinkingLevel}）`
            : `已保存 ${provider}/${modelId}，但当前模型目录里找不到它，翻译会跳过。用 /thinking-zh models 查看可用项。`,
          exists ? "info" : "warning",
        );
        return;
      }

      if (trimmed.startsWith("thinking ")) {
        const level = trimmed.slice(9).trim();
        if (!(THINKING_LEVELS as readonly string[]).includes(level)) {
          ctx.ui.notify(`思考等级只能是：${THINKING_LEVELS.join(" / ")}`, "warning");
          return;
        }
        saveConfig({ ...cfg, thinkingLevel: level as ThinkingLevel });
        ctx.ui.notify(`翻译请求的思考等级已设置为 ${level}`, "info");
        return;
      }

      if (trimmed === "models") {
        const lines = listConfiguredModels();
        ctx.ui.notify(
          lines.length
            ? `可用 provider/model：\n${lines.join("\n")}\n\n当前: ${cfg.model ? `${cfg.model.provider}/${cfg.model.modelId}` : "未设置"}`
            : "models.json 里没有读可用的 provider/model",
          "info",
        );
        return;
      }

      if (trimmed === "test") {
        const sample =
          "The user asked to adapt the extension to macOS. I need to check whether the global pi-web build still serves the custom thinking renderer.";
        const startedAt = Date.now();
        const out = await translateText(ctx, sample, cfg);
        const elapsed = Date.now() - startedAt;
        const target =
          cfg.translator === "bilibili"
            ? `bilibili/${cfg.bilibili.model}`
            : cfg.translator === "pi"
              ? cfg.model
                ? `${cfg.model.provider}/${cfg.model.modelId}`
                : "未设置模型"
              : `${cfg.translator} 免 Key 翻译`;
        ctx.ui.notify(
          out
            ? `试译成功（${elapsed}ms，${target}）\n原文: ${sample}\n译文: ${out}`
            : `试译失败（${elapsed}ms，${target}）：不可用、超时或译文不是中文`,
          out ? "info" : "error",
        );
        return;
      }

      if (trimmed.startsWith("bilibili")) {
        const arg = trimmed.slice(8).trim().toLowerCase();
        if (!arg) {
          ctx.ui.notify(
            `Index-Translate 当前: ${cfg.bilibili.model}\n用法：/thinking-zh bilibili <2b|9b|35b>\n（免费公网 API，无需 API Key）`,
            "info",
          );
          return;
        }
        const modelName = BILIBILI_MODELS[arg];
        if (!modelName) {
          ctx.ui.notify("可用值：/thinking-zh bilibili 2b | 9b | 35b", "warning");
          return;
        }
        const updated = saveConfig({ ...cfg, translator: "bilibili", bilibili: { ...cfg.bilibili, model: modelName } });
        ctx.ui.notify(`翻译器已切到 bilibili Index-Translate（${updated.bilibili.model}）`, "info");
        return;
      }

      if (trimmed.startsWith("translator ")) {
        const kind = trimmed.slice(11).trim() as TranslatorKind;
        if (!["bilibili", "pi", "bing", "google"].includes(kind)) {
          ctx.ui.notify("用法：/thinking-zh translator bing | google | bilibili | pi", "warning");
          return;
        }
        const updated = saveConfig({ ...cfg, translator: kind });
        ctx.ui.notify(
          kind === "bilibili"
            ? `翻译器已切到 bilibili Index-Translate（${updated.bilibili.model}）`
            : kind === "pi"
              ? `翻译器已切到 pi 模型${updated.model ? `（${updated.model.provider}/${updated.model.modelId}）` : "（未设置模型，需 /thinking-zh model …）"}`
              : `翻译器已切到免 Key 机器翻译（${kind === "google" ? "Google" : "微软 Bing"}）`,
          "info",
        );
        return;
      }

      if (trimmed === "restore on" || trimmed === "restore off") {
        const updated = saveConfig({ ...cfg, restoreForModel: trimmed === "restore on" });
        ctx.ui.notify(
          `发给模型前${updated.restoreForModel ? "会" : "不会"}把译文换回原文`,
          "info",
        );
        return;
      }

      if (trimmed === "clear-cache") {
        clearCache();
        ctx.ui.notify("译文映射缓存已清空（旧会话里的译文将无法自动换回原文）", "warning");
        return;
      }

      if (trimmed.startsWith("prompt")) {
        const promptText = trimmed.slice(6).trim();
        const updated = saveConfig({ ...cfg, extraPrompt: promptText });
        ctx.ui.notify(
          updated.extraPrompt ? `附加翻译要求已更新为：${updated.extraPrompt}` : "附加翻译要求已清空",
          "info",
        );
        return;
      }

      ctx.ui.notify(
        "用法：/thinking-zh [status | on | off | bilibili <2b|9b|35b> | translator bing|google|bilibili|pi | model <provider/id> [思考等级] | thinking <等级> | prompt <内容> | test | models | restore on|off | clear-cache]",
        "info",
      );
    },
  });
}
