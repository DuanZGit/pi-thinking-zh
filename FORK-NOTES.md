# 本 fork 相对上游的改动

上游：https://github.com/cainiaoNO1/pi-personal（v1.4.2，MIT）

只改了三处：

- `features/usage-report-server.ts`：默认端口 `30142` → `30199`。原端口和 pi-web 的 30142 撞车，万一跑 `/usage-report` 会抢端口。
- `features/thinking-zh.ts`：B 站翻译请求从全局 `fetch` 改成 `node:http(s)` 直连（`postJson()`）。
- `features/thinking-zh.ts`：新增两个免 Key 机器翻译通道 `translator: "bing"`（微软 Edge，国内直连）和 `"google"`（translate_a，通常需代理），默认走 bing；`postJson()` 因此泛化为 `postRaw(url, body, contentType, ua, signal)`。

第二处是必须的：本机装了 billion-context（bili），它给 `globalThis.fetch` 装了补丁链，会把形似模型请求的 JSON body（含 `model` + `messages`）做前缀亲和记录与压缩改写。改写后的 body 送到 `index-translate.bilibili.com` 会被判 `HTTP 400 invalid_request`，翻译 100% 失败。用 `node:https` 直连绕开这条链即可，服务端收到的就是原样字节。

排障结论（2026-12-07）：同一份 body、同一进程，`fetch` 返 400、`node:https` 返 200；把 baseUrl 临时指向本地 echo 代理后能看到 bili 发出的压缩版请求带 `x-bili-hop` / `x-bili-tunnel` 头。

## 翻译通道对比（2026-12-07 实测）

| 通道 | 端点 | 实测 | 说明 |
| --- | --- | --- | --- |
| `pi` + `glm-4.5-flash` | magpie 本地路由 | 4–12s | **默认**。术语与代码原样保留，Markdown 结构准确 |
| `bing` | `edge.microsoft.com/translate/translatetext` | 0.4–0.8s | 快，但 `postJson()` 会被译成 `postJson（）`，thinking block → 思考模块 |
| `google` | `translate.googleapis.com/translate_a/single` | 30.8s | 走代理才通，慢 |
| `bilibili` | `index-translate.bilibili.com` | 1–4s | 免 Key，需 900 字切块 |

机器翻译不认 Markdown，所以 `protectCode()` 先把 fenced code block 与行内代码换成 `〔C0〕` 占位符，译完由 `restoreCode()` 塞回；Bing 会把 `〔C0〕` 改写成 `[C0]`，还原正则兼容半角/全角括号。任何一块失败整段保留原文。

`pi` 通道原本整段一次发，12000 字要等一两分钟；现改为 3000 字切块、并发 2，任一块失败整段保留原文。

## v1.5.0 修复与「原文 / 译文」切换（2026-12-10）

- **`pi` 通道直连绕开 `billion-context`**：`translateChunkPiModel()` 对 `openai-completions` 模型改走 `node:http(s)`（`postRaw()`）直连 `chat/completions`（其它 API 兜底透传 `x-bili-passthrough: 1` / `x-bili-plugin-bypass: 1`），彻底解决 `billion-context` 劫持 `fetch` 并注入英文压缩提示词导致的 `压缩理念：...` 泄漏与 `output not Chinese` 失败。
- **关闭冗余推理与提示词防误答**：`thinkingLevel === "off"` 且模型支持推理（或 GLM 系列）时附带 `thinking: { type: "disabled" }` 与 `chat_template_kwargs: { enable_thinking: false }`（400 自动降级重试，429 退避重试一次）；待译文本用 `<source>...</source>` 包裹并严格禁止模型回答/执行。
- **修复 `bilibili` 通道与中文判定/校验**：`translateChunkBilibili()` 改用 `postRaw()` 修复 `postJson` 缺失报错；`isMostlyChinese()` 剔除代码块、URL、路径、命令行参数与技术标识符后再计分；新增 `isValidTranslation()` 拦截空输出、非中文、bili 泄漏及极端膨胀/截断。
- **保留思考原文与 `pi-web` 切换按钮**：`message_end` 在写回译文的同时保存 `thinkingOriginal`（`context` 钩子发给模型前恢复并剥离该字段）；`pi-web` 通过 `~/.pi/agent/.cn-patches/patches.json` 补丁在服务端 `/api/sessions/.../thinking` 按当前运行用户的 `thinkingOriginal` 或 `~/.pi/agent/thinking-zh-cache.jsonl` 返回原文，展开思考块后可点击 **`原文` / `译文`** 切换。

其余保持上游原样。配置在 `~/.pi/agent/thinking-zh.json`，默认 `translator: "pi"` + `magpie/open-bigmodel/glm-4.5-flash`。

## 更新上游

```bash
cd ~/projects/pi-thinking-zh
git fetch origin && git log --oneline HEAD..origin/main   # 看有什么新提交
# 确认没有冲突再合并；合并后重点检查 usage-report-server.ts 的端口别被改回去
git merge --ff-only origin/main
```

合并完 `pi update --extensions` 或直接 `d_restart`。

## 关闭

`/thinking-zh off`，或把配置文件里 `enabled` 改成 `false`。

## 缓存

译文与原文映射：`~/.pi/agent/thinking-zh-cache.jsonl`（上限 5000 行，超了裁剪到 2000）。
清空：`/thinking-zh clear-cache`。
