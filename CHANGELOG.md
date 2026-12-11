# Changelog

## 0.1.5 — 第四轮自检：护栏吞码修复 + SSE 空闲看门狗 + 首字节超时

- **真 bug 修复**：`takeChatSlot` 抛出的护栏止损（429 滑窗/日预算/排队超时、403 封禁复检）原先落进网络 catch 被改写成 503 `upstream_unavailable`，宿主把本地止损当上游故障去 failover/重试。现独立 catch 保留原状态码；新增集成测试（日预算耗尽 → 429 且零上游请求）。
- **C4 补齐**：SSE body 空闲看门狗 `watchSseIdle`（默认 60s，仅真实 `data:` 帧续期、keepalive 注释不续期；空闲到期 cancel 上游断连接并补错误帧 `stream_idle_timeout` + `[DONE]`；宿主取消安静 close）。挂死流不再占满 maxConcurrency=2；trackConversation 的 clone 读连带受保护。
- **C3/C5 补齐**：首字节阶段自备时钟（headMs 默认 300s）与宿主取消合并进单一 AbortController；宿主 signal 不再使超时兜底失效；监听器 once + finally 移除防泄漏。
- 整洁：删除死代码（context.mjs 死导出 PROVIDER_NAME、croli-account 局部 jwtSub、http.mjs baseHeaders/upstreamError/abortSignal、status.mjs rewriteRefusal、croli.mjs 未用 accountJwtOf 导入）；ICON 读取加 try/catch 降级（package.json 不随迁时不拖死插件加载）；catalogFailAt/recentRenewals 写入时顺带清过期条目防无界增长；显示名同步收尾（package.json providers.croli.name 与额度卡 plan 标签 → croli）。
- 测试 64 → 71（看门狗 6 + 护栏集成 1）。

## 0.1.4 — 改名 croli + 官网图标

- 插件显示名 `Croli 积分工作台 Croli Credits Studio` → `croli`（`package.json magpie.name`、`registry-entry.json name`、`index.mjs PROVIDER_NAME` 三处同步；provider id `croli` 与凭据不变）。
- 卡片图标换成官网 favicon `/alligator-mark.png`（PNG data URI 内嵌，17.8KB 原图存 `assets/croli-mark.png`）；`index.mjs` 的 `auth.icon` 改为读 `package.json magpie.icon` 单一来源（原先硬编码旧 SVG，因 auth.icon 优先级更高会盖掉官网图标）；`scripts/check.mjs` 的 icon 校验同步支持 PNG magic + ≤1MB。

## 0.1.3 — 三次全面自检（两份独立审计，14 项确认修复 + 6 项回归）

**P1（会破坏防封持久化 / 造成空回复）**
- `accountKeyOf` 优先级对齐 `rawCredentialOf`（key 先于 access）：修复同账号在"旧 access + 新 key"或续期整体替换时状态文件分裂、封禁态丢失、预算清零的问题。
- 续期回放命中前校验 `expires`：不再在 10min 窗口内反复返回已过期凭据导致持续 401。
- 流式折叠改成真正的 `chat.completion.chunk` 序列（`choices[].delta` + `[DONE]`），不再把 `chat.completion`（`choices[].message`）塞进 data 帧——后者会让 AI SDK 读出空回复（link-assistant/formal-ai#604 同款坑）。
- `wantsStream` 从改写后的 `body` 判定：输入是 `Request` 对象也能识别，不再退回空回复。

**P2**
- `fetchJson` / `requestJson` 归一 200 + 业务错误信封：鉴权/封禁类映射回 401/403，会话自愈与护栏熔断重新生效；不再误报"没有签到任务"或额度缺字段。
- `vendorErrorOf` 收窄成功白名单：去掉 200–299 数字区间，裸 `code:201/299 + message` 不再被当成功放行。
- usage-cache 单飞修复：等待超时不再清 pending（后台 load 自然结束写值），并发调用不重复打上游；新增 lastGood，连续失败超过 failTtl 仍回退到最后成功余额。
- 用户/宿主取消（`signal.aborted`）返回 499 `aborted`，不再误报 504 触发网关 failover 重试。
- 设备凭据负结果缓存 60s：无客户端/凭据损坏的机器不再每请求同步 spawn PowerShell 编译 C#。
- 流式工具调用的 chunk 补 `index`，AI SDK 能正确累积分片。

**P3 / 自检器**
- `scripts/check.mjs` 的 console 检查逻辑反转修复（原来 src 文件带 console 恒通过）。
- 删除折叠分支中未使用的 `rawText` 全 body 读取；定时器 `unref` 避免堆积。
- 补 `npm run check` script；新增 5 项回归测试（F1/F4/F5/F8/B1/abort）。

测试：64/64 通过；`scripts/check.mjs` CHECK PASS。

## 0.1.2 — 二次全面自检（8 项修复 + 2 项回归）

**P1**
- 额度失败缓存不再把 `Error` 对象当成功值返回（原来 5s 内第二次读显示 "undefined 积分"）。
- 续期降级分支改 `rawCredentialOf`：relay 目录抖动时不再因只读 `access` 而掉登录。
- 一次性 refresh_token 轮换后，按账号指纹回放最近续期结果，宿主拿旧 token 不再 invalid_grant。
- `stream:true` + 上游 200 合法 JSON（忽略 stream）折叠成 SSE 单帧 + `[DONE]`，不再空回复；去掉 `content-length`/`content-encoding`。

**P2**
- 护栏状态（封禁/退避/日预算/首聊）持久化到 `~/.cache/magpie`，off/on 与重启后封禁态保留、预算跨日自动归零、首聊不重复上报。
- `vendorErrorOf` 边界：`error.code` 与精确成功码（0/200/success/ok）走成功白名单；顶层 2xx 数字区间因会放行 `code:201/299` 业务错误，已在 0.1.3 撤销。
- 目录缓存键加了 Key 指纹：同 uid 换 Key 重登后不再回放旧目录。
- OAuth abort 统一清 timer；signal 提前 aborted 立即结束，不再白等 5 分钟。
- 首次退避回到 15s（原来 30s）。

测试：59/59 通过；`scripts/check.mjs` CHECK PASS。

## 0.1.1 — 全面自检修复（15 项）

**灾难级**
- 凭据统一写顶层 `key`、读取端 key 优先；续期不再读到旧 Key；`refresh` 按 refresh 字段判定，可移除形状也能续期。
- 200 + JSON 错误信封按 content-type 分路归一（`vendorErrorOf`），流式请求不再把错误当正文吞、`provider test` 不再假成功。
- 模型条目顶层双写 `tool_call`/`toolcall`，`capabilities.output` 补五类布尔——工具调用不再被静默关闭。
- 401 分层：模型级（premium/无权）转 403 只搁置该模型；真失效才 `signIn:"expired"`；`isLoginBroken` 改精确业务码白名单。

**高 / 中级**
- 429 错误体命中网关 creditWords 并透传 `Retry-After`，避免指数重试把 0.5s 错误挂成 30–50s。
- 额度失败缓存 TTL 回到 5s；usage 返回 `signIn:"kept"`。
- `magpie.providers.croli` 声明补齐、`maxConcurrency` 2 与护栏一致。
- 动态目录 10min TTL + inflight 去重 + 失败 30s 负缓存（3 次调用实测只打 1 次上游）。
- 护栏分 read/write：只读 GET 豁免退避，一次上游抖动不再连带停掉额度/目录/签到。
- 日预算与首聊上限改本地自然日（原来东八区 08:00 才重置）。
- usage `used` 用厂商原样值，不再填百分比。
- 移除无真实对话时的合成首聊结算；签到/邀请默认 opt-in 关闭。

**基建**
- 新增 `scripts/check.mjs` 交付自检与 11 条真实源码行为回归测试，共 51/51 通过。

## 0.1.0

- 首个版本：Croli 网关直通、设备签名、本机导入 / 浏览器 OAuth / API Key 三种登录。
- 积分余额、今日免费额度与邀请统计展示。
- 每日自动签到、每日首聊任务结算、卡片「立即签到」按钮。
- 自动续期并写回本机登录文件，避免一次性 refresh_token 丢失。
