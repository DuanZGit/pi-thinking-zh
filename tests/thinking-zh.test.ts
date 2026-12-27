/**
 * thinking-zh 单元测试与集成测试
 *
 * 运行：node --test tests/thinking-zh.test.ts
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import {
  clearCache,
  isMostlyChinese,
  isValidTranslation,
  loadConfig,
  saveConfig,
  stripTranslationWrappers,
  thinkingZhExtension,
} from "../features/thinking-zh.ts";

test("isMostlyChinese：纯英文与夹杂少量中文引用的英文判为非中文", () => {
  assert.equal(
    isMostlyChinese(
      "Plugin implementation lacks an interactive toggle for viewing original text alongside the translated thought process.",
    ),
    false,
  );
  assert.equal(
    isMostlyChinese(
      'The user says "都做" (do everything). This is explicit approval for all items. d1 was "保持手工跟单" = no-op. Let me now plan the implementation.',
    ),
    false,
  );
});

test("isMostlyChinese：含大量命令行/路径/参数/标识符的中文思考不误判为英文", () => {
  assert.equal(
    isMostlyChinese(
      [
        "现在：",
        "1. 生成专用密钥 ~/.ssh/id_hyper（ed25519，无口令）",
        "2. 用 sshpass 登录，把公钥追加到 authorized_keys，设置权限",
        "3. 写 ~/.ssh/config Host hyper",
        "命令：sshpass -e ssh -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=~/.ssh/known_hosts duanz@192.168.5.100",
      ].join("\n"),
    ),
    true,
  );
  assert.equal(
    isMostlyChinese("我们看看 thinking-zh.ts 的 logLine 怎么写，先读 ~/.pi/agent/thinking-zh.json。"),
    true,
  );
  assert.equal(isMostlyChinese("```ts\nconst foo = 1;\n```"), true);
});

test("isValidTranslation：拦截空文本、非中文、bili提示词泄漏、膨胀和严重截断", () => {
  const orig =
    "The user asked to fix the thinking-zh translation plugin and add a clickable toggle to show the original English text alongside the Chinese translation. Let me check the logs and session files first to find out why translation failed.";
  assert.equal(isValidTranslation(orig, "用户要求修复 thinking-zh 翻译插件，并添加一个可点击的切换按钮以在中文译文旁显示英文原文。让我先检查日志和会话文件以定位翻译失败的原因。").ok, true);

  assert.equal(isValidTranslation(orig, "").ok, false);
  assert.equal(isValidTranslation(orig, "Let me check the logs first.").ok, false);
  assert.equal(isValidTranslation(orig, "Check.").ok, false);

  const biliLeak = "压缩理念：\n- 所有压缩都服务于主要任务，但要节俭。";
  assert.equal(isValidTranslation(orig, biliLeak).ok, false);

  const bloated = "这是翻译。".repeat(250);
  assert.equal(isValidTranslation("Short original text for test case.", bloated).ok, false);

  const longOrig = orig.repeat(2); // ~430 chars
  assert.equal(isValidTranslation(longOrig, "我来帮您完成配置。").ok, false);
});

test("stripTranslationWrappers：剥离 think 标签、代码块围栏与 source 标签", () => {
  assert.equal(
    stripTranslationWrappers("<think>internal</think>\n```markdown\n<source>\n这是译文。\n</source>\n```"),
    "这是译文。",
  );
});

test("thinkingZhExtension：直连 openai-completions 翻译并写入 thinkingOriginal，context 钩子恢复并剥离", async () => {
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  const agentDir = mkdtempSync(join(tmpdir(), "thinking-zh-test-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  clearCache();

  const requests: Array<{ auth?: string; body: Record<string, unknown> }> = [];
  let attempt = 0;

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.from(c)));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      requests.push({ auth: req.headers.authorization, body: parsed });
      attempt += 1;

      // 第 1 次验证 400 降级重试（带 extraThinking 时故意返 400）
      if (attempt === 1) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unsupported thinking param" }));
        return;
      }
      // 第 2 次验证 429 重试
      if (attempt === 2) {
        res.writeHead(429, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "rate limit" }));
        return;
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                role: "assistant",
                content:
                  "<source>\n插件缺少在译文旁查看英文原文的交互式切换按钮。正在检查源码以定位渲染组件。\n</source>",
              },
            },
          ],
        }),
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;

  // 即使全局 fetch 被劫持成抛错，直连 node:http 也不应受影响
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error("global fetch must not be called for openai-completions");
  }) as typeof fetch;

  try {
    saveConfig({
      ...loadConfig(),
      enabled: true,
      translator: "pi",
      model: { provider: "test-magpie", modelId: "open-bigmodel/glm-4.5-flash" },
      thinkingLevel: "off",
      timeoutMs: 10000,
      restoreForModel: true,
    });

    const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<unknown>>();
    const mockPi = {
      on(name: string, fn: (event: unknown, ctx: ExtensionContext) => Promise<unknown>) {
        handlers.set(name, fn);
      },
      registerCommand() {},
    } as unknown as ExtensionAPI;

    thinkingZhExtension(mockPi);

    const fakeModel = {
      id: "open-bigmodel/glm-4.5-flash",
      provider: "test-magpie",
      api: "openai-completions",
      baseUrl,
      reasoning: true,
    };
    const fakeCtx = {
      hasUI: false,
      modelRegistry: {
        find: (provider: string, id: string) =>
          provider === "test-magpie" && id === "open-bigmodel/glm-4.5-flash" ? fakeModel : undefined,
        getApiKeyAndHeaders: async () => ({
          ok: true,
          apiKey: "test-key-123",
          baseUrl,
        }),
        complete: async () => {
          throw new Error("complete() fallback must not be called for openai-completions");
        },
      },
    } as unknown as ExtensionContext;

    const originalThinking =
      "Plugin implementation lacks an interactive toggle for viewing original text alongside the translated thought process. Inspecting source structure to locate rendering components.";
    const messageEndHandler = handlers.get("message_end");
    assert.ok(messageEndHandler);

    const endRes = (await messageEndHandler(
      {
        message: {
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "thinking", thinking: originalThinking, thinkingSignature: "sig-1" }],
        },
      },
      fakeCtx,
    )) as { message: { content: Array<Record<string, unknown>> } };

    assert.ok(endRes?.message);
    assert.equal(requests.length, 3);
    assert.equal(requests[0].auth, "Bearer test-key-123");
    assert.deepEqual(requests[0].body.thinking, { type: "disabled" });
    assert.deepEqual(requests[0].body.chat_template_kwargs, { enable_thinking: false });
    assert.equal("thinking" in requests[1].body, false);

    const translatedBlock = endRes.message.content[0];
    assert.equal(
      translatedBlock.thinking,
      "插件缺少在译文旁查看英文原文的交互式切换按钮。正在检查源码以定位渲染组件。",
    );
    assert.equal(translatedBlock.thinkingOriginal, originalThinking);
    assert.equal(translatedBlock.thinkingSignature, "sig-1");

    const cacheContent = readFileSync(join(agentDir, "thinking-zh-cache.jsonl"), "utf8");
    assert.ok(cacheContent.includes("Plugin implementation lacks an interactive toggle"));

    const contextHandler = handlers.get("context");
    assert.ok(contextHandler);

    // restoreForModel = true：恢复原文并剥离 thinkingOriginal
    const ctxRestored = (await contextHandler(
      {
        messages: [
          {
            role: "assistant",
            content: [translatedBlock],
          },
        ],
      },
      fakeCtx,
    )) as { messages: Array<{ content: Array<Record<string, unknown>> }> };
    const restoredBlock = ctxRestored.messages[0].content[0];
    assert.equal(restoredBlock.thinking, originalThinking);
    assert.equal("thinkingOriginal" in restoredBlock, false);
    assert.equal(restoredBlock.thinkingSignature, "sig-1");

    // restoreForModel = false：保留译文，但仍剥离 thinkingOriginal
    saveConfig({ ...loadConfig(), restoreForModel: false });
    const ctxNoRestore = (await contextHandler(
      {
        messages: [
          {
            role: "assistant",
            content: [translatedBlock],
          },
        ],
      },
      fakeCtx,
    )) as { messages: Array<{ content: Array<Record<string, unknown>> }> };
    const strippedBlock = ctxNoRestore.messages[0].content[0];
    assert.equal(strippedBlock.thinking, translatedBlock.thinking);
    assert.equal("thinkingOriginal" in strippedBlock, false);
  } finally {
    globalThis.fetch = prevFetch;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    clearCache();
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("thinkingZhExtension：底栏状态键带 command: 前缀，toggle 子命令翻转开关", async () => {
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  const agentDir = mkdtempSync(join(tmpdir(), "thinking-zh-status-test-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    saveConfig({ ...loadConfig(), enabled: true });
    let sessionStart: ((event: unknown, ctx: ExtensionContext) => Promise<unknown>) | undefined;
    let commandHandler: ((args: string, ctx: ExtensionContext) => Promise<unknown>) | undefined;
    const mockPi = {
      on(name: string, fn: (event: unknown, ctx: ExtensionContext) => Promise<unknown>) {
        if (name === "session_start") sessionStart = fn;
      },
      registerCommand(
        name: string,
        def: { handler: (args: string, ctx: ExtensionContext) => Promise<unknown> },
      ) {
        if (name === "thinking-zh") commandHandler = def.handler;
      },
    } as unknown as ExtensionAPI;

    thinkingZhExtension(mockPi);
    assert.ok(sessionStart);
    assert.ok(commandHandler);

    const statuses: Array<[string, string | undefined]> = [];
    const ctx = {
      hasUI: true,
      mode: "tui",
      ui: {
        setStatus: (key: string, text: string | undefined) => statuses.push([key, text]),
        notify: () => {},
      },
    } as unknown as ExtensionContext;

    await sessionStart({}, ctx);
    assert.deepEqual(statuses.at(-1), ["command:/thinking-zh toggle", "思考译中: 开"]);

    await commandHandler("toggle", ctx);
    assert.equal(loadConfig().enabled, false);
    assert.deepEqual(statuses.at(-1), ["command:/thinking-zh toggle", "思考译中: 关"]);

    await commandHandler("toggle", ctx);
    assert.equal(loadConfig().enabled, true);
    assert.deepEqual(statuses.at(-1), ["command:/thinking-zh toggle", "思考译中: 开"]);
  } finally {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
  }
});
