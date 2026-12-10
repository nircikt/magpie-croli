# Changelog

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
