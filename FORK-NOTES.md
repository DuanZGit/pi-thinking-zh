# 本 fork 相对上游的改动

上游：https://github.com/cainiaoNO1/pi-personal（v1.4.2，MIT）

只改了两处：

- `features/usage-report-server.ts`：默认端口 `30142` → `30199`。原端口和 pi-web 的 30142 撞车，万一跑 `/usage-report` 会抢端口。
- `features/thinking-zh.ts`：B 站翻译请求从全局 `fetch` 改成 `node:http(s)` 直连（`postJson()`）。

第二处是必须的：本机装了 billion-context（bili），它给 `globalThis.fetch` 装了补丁链，会把形似模型请求的 JSON body（含 `model` + `messages`）做前缀亲和记录与压缩改写。改写后的 body 送到 `index-translate.bilibili.com` 会被判 `HTTP 400 invalid_request`，翻译 100% 失败。用 `node:https` 直连绕开这条链即可，服务端收到的就是原样字节。

排障结论（2026-12-07）：同一份 body、同一进程，`fetch` 返 400、`node:https` 返 200；把 baseUrl 临时指向本地 echo 代理后能看到 bili 发出的压缩版请求带 `x-bili-hop` / `x-bili-tunnel` 头。

其余保持上游原样。配置在 `~/.pi/agent/thinking-zh.json`，默认走 B 站免费翻译通道（`translator: "bilibili"`）。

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
