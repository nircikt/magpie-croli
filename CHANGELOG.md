# Changelog

## 0.1.48
- **`usageWindow` 六处数值入口口径统一**（`src/quota.mjs`）：`balance` / `used` / `amount` / `limit` / `runsOut` / `span` 全部改走 `numeric.isNumericLike` 单一判据，新增内部 `numericOrThrow(value, message)`（坏形状抛 `QuotaShapeError`，合法则 `Number()` 定型）。`toIso` 的数字字符串分支也从 `/^\d+$/` 改为 `isNumericLike`，与数值入口同口径。
- **修掉的两套矛盾口径**（探针实证，修复前 → 修复后）：
  - 旧 `balance`/`runsOut` 走裸 `Number(x)` + `Number.isFinite`：`balance:true → 1`、`balance:[5] → 5`、`balance:null/""/"  "/[] → 0`、`runsOut:true → 1`、`runsOut:[5] → 5` 全被洗成合法读数。**`balance:0` 在宿主 usage 契约里等于「已用尽」**，会污染卡片与智能路由排序。修复后这 8 种坏形状一律抛 `QuotaShapeError`。
  - 旧 `used`/`amount`/`limit`/`span` 走 `Number.isFinite(原值)`：反而**拒掉数字字符串** `used:"20"` / `limit:"100"`，而同函数的 `balance:"12"` 与 `toIso("1760000000")` 却接受——同一构造器自相矛盾。修复后 `used:"20" limit:"100" amount:"20"` → `20/100/20`，`used:"1e2"` → `100`，`span:"20"` → `20`，`runsOut:"20"` → `20`。
- **可达性判定（不夸大）**：查了全部 4 个生产调用点——`index.mjs:331` 先用 `Number.isFinite` 卡 `trial.used/dailyLimit`；`index.mjs:346` 的 `value.balance` 已被 0.1.44 的 `creditAmount` 定型；invite 窗口 `used: 0` 是字面量；提示窗口走 `String(message)`。**故本项当前不可达，属防御纵深缺口 + 与 `numeric.mjs` 的口径漂移，不是活 bug**。危险在于 `usageWindow` 是导出构造器、模块契约写着「坏形状必抛/归一」——日后任何调用点直接喂上游原值就会造出 `balance:0`（显示已用尽）或 `balance:1`。
- **既有取舍一律不动**（回归逐项锁住）：`used` 负数仍夹到 0（`-5` 与 `"-5"` 同口径）、`balance` 负数仍保留（`-3`）、显式 `balance:0` 仍合法（与坏形状洗成 0 区分）、`amount` 必须与 `limit` 成对、`span` 坏形状仍**静默忽略**（可选字段不必抛）、`textOnly`/`aside` 分支语义不变、`resetsAt` 巨数/NaN/0/负数仍降级缺省、坏时间串仍抛 `QuotaShapeError`。
- **改前取证**：先 grep 全部测试确认**无既有断言要求字符串 `used`/`limit` 必抛**；`round33` 的 HOSTILE 矩阵只校验「若抛则必须是 `QuotaShapeError`」与「不得抛裸 TypeError/RangeError」，故 `{balance:null}` 由「接受 0」变为「抛 QuotaShapeError」不破坏该矩阵。
- 回归 round48（9 用例）：balance 15 种坏形状必抛 + 合法形状与取舍不变、used/amount/limit 数字字符串接受、三字段坏形状必抛 + 成对约束、runsOut 坏形状必抛、span 同口径且保持静默忽略、toIso 口径对齐（`"1e3"` 不再落 `Date.parse` 抛错、数字与字符串同值）、既有分支语义不回归、**源码层锁旧写法不得复活**（`Number.isFinite(used/amount/limit/span)`、`const value = Number(balance)`、`const ro = Number(runsOut)`、`/^\d+$/.test(text)` 全部不得回来，且必须导入 `isNumericLike`；`toIso` 内部对已定型数字的 finite 守卫属合法保留）。
- 全量 **361/361**、CHECK PASS（**57 文件**动态发现）。

## 0.1.47
- **删除两个零引用冗余文件**（先取证再删，零覆盖损失，行为零变化）：
  - `assets/croli-mark.png`（17856 B）：全仓 `*.mjs` **零引用**。卡片图标自 0.1.24 起就是 `package.json` 的 `magpie.icon` PNG data URI（23830 B），该文件只是原图存档。删后 **icon 的单一来源就是 `package.json`**，不再有一份不被读取的二进制副本。
  - `registry-entry.json`（428 B）：全仓 `*.mjs` **零引用**；内容是 `package`/`name`/`providers`/`summary` 的副本，与 `package.json` 的 `magpie` 字段重复。技能契约明确「`registry-entry.json` **非 magpie 官方契约**，只用于社区 registry 投稿」。
- **删前取证（三重）**：① 插件全仓 `*.mjs` grep `assets|croli-mark|registry-entry` → **0 命中**；② `magpie.com`（1899037 B）ASCII 扫描 → `registry-entry` **0 次**；③ **`magpie.exe`（114865664 B）分块字节扫描 → `registry-entry` / `croli-mark` / `assets/croli` 各 0 次**。确认宿主不读这两个文件。
- 体积（实测，区分「删除净减」与「最终总量」）：删除前仓库 84 文件 594673 B → 删两文件后 82 文件 **576389 B**（净减 **18284 B**）；本轮另新增 round47 测试与本条目，故最终 **83 文件 581967 B**。`package.json` 的 icon 占该文件 93.3%（23830 / 25528 B）这一事实同时记录在案——若日后要再瘦 manifest，换更小的 PNG/SVG 可省 ~20 KB，本轮未动（属图标清晰度取舍）。
- **未删的项与理由**（同轮量过，交用户定夺后保留）：`src/checkin.mjs`（58 行，生产引用 0，但 5 个测试文件引用它，其中 round35 同时是 numeric 闸门回归载体 → 删它会掉覆盖）；CHANGELOG 0.1.0–0.1.39 段（25 段 76447 B = 总量 83.5%，属审计轨迹）；`tests/` 55 文件 274141 B（348 个回归的载体）。
- 回归 round47（4 用例）：两文件不得回到仓库、删原图后 icon 仍是合法 PNG data URI（magic 8 字节 + 体积区间 + 长度不得被截断）、全仓代码不得再引用被删路径（只扫代码行）、入口契约与显示名单一来源不受影响（仍只导出 `CroliPlusPlugin` 与 `_internal`、`magpie.name=croli`、provider id 不动、summary 仍在 package.json）。
- 全量 **352/352**、CHECK PASS（**56 文件**动态发现）。

## 0.1.46
- **臃肿收口（非 bug 修复）**：按体积/引用/重复三项实测扫全仓，收掉四项真实臃肿，行为零变化。
- **① `fail` 三份重复 → 单一来源**：`croli.mjs` / `croli-account.mjs` / `guard.mjs` 各私藏一份同款 `function fail`（account 版多一个 `extra` 形参）。收敛到 `http.mjs` 导出超集签名 `fail(message, status, code, extra = {})`（对原三参调用完全等价），三处改为导入——四个模块本就都导入 `http.mjs`，**不新增依赖边**。
- **② 删死代码**：`status.mjs` 的 `isDeviceError` + `DEVICE_PATTERNS` 全仓零引用（含测试）。设备签名判定实际由 `croli.mjs` 转发出口的内联正则承担，两者词表不同（内联认裸 `device`/`signature`，本模块认 `missing_signature`/`bad_signature`/`device_auth`），**合并会改变分类行为**，故只删死代码、不动既有判定。`status.mjs` 32 → 24 行。
- **③ 收窄 8 个「仅内部自用却 export」的符号**：`oauth.generatePkce` / `randomState` / `decodeJwt` / `buildOAuthUrl`、`http.jsonResponse`、`croli-account.findTask`、`device-sign.CREDENTIAL_TARGET`、`desktop-import.defaultCroliAuthFiles`。逐个先验「无任何其它文件 import」才摘 `export`，内部调用不动。导出面 123 → 115。
- **④ `check.mjs` 门禁盲区 + 维护臃肿**：原为硬编码 40 个 round 名清单（每轮手工追加），且**漏掉 14 个非 round 命名的测试文件**（behavior / checkin / compliance / device-sign / forward / guard-persist / guard / invite / mount / quota / round5 / stream-fold / stream-watchdog / usage-cache-fail）——「CHECK PASS」并不覆盖它们。改为 `readdirSync` 动态发现 `tests/*.test.mjs` 全量：**40 → 55 文件**，清单漂移问题一并消失。
- 实测体积（收口前 → 后）：源码 21 文件 **3657 → 3644 行**；`git diff --stat` 10 文件 30 插入 / 39 删除。
- **量过但判定为「不是臃肿/属取舍」的部分，未擅自改动**：注释占比 17.9%（614 注释 / 2822 代码）、源码内 160 处版本标记——属可追溯性投资；测试 54 文件 5248 行 vs 源码 3657 行（1.44:1）健康；装机 payload 中 tests 占 45.8%（268 KB）+ md 文档 15.7%（92 KB，其中 CHANGELOG 88 KB）= **61.5% 非运行时**，这是「装机副本内可跑回归」的 有意取舍（`package.json` 的 `files` 已排除 tests，但 github: 安装走整仓复制）；`index.mjs` 677 行仅 2 个顶层函数（逻辑内联在 hooks 里）属结构气味，拆分无功能收益且有回归风险。
- 回归 round46（6 用例，锁「不许再胖回去」的结构不变量）：`fail` 只允许 `http.mjs` 定义 + 三处必须导入、收敛后三参/四参行为等价（含 `rotatedRefresh` extra 与 `String(message)` 归一）、死代码不得复活（只扫代码行，注释里的说明是文档）、8 个符号不得回到公共导出面且活导出不得误伤、入口导出面仍只有 `CroliPlusPlugin` 与 `_internal`、check 必须动态发现且 14 个曾漏文件在覆盖内。
- 全量 **348/348**、CHECK PASS（**55 文件**动态发现）。

## 0.1.45
- 修复**上游模型 id 被直接当目录对象键**导致的原型改写 / 方法覆盖（外部输入驱动，可达）。`fetchLiveModels` 只过滤空 id、`UNUSABLE`、重复 id，`__proto__` / `toString` / `hasOwnProperty` / `constructor` 这类 id 全部放行；`index.mjs` 目录合并用 `out[model.id] = { … }`：
  - `__proto__` 作键触发 `Object.prototype` 的 accessor → **不建自有属性而是改目录对象的原型**，该模型**静默丢失**；若它是唯一条目，`Object.keys(out).length === 0` → **整个上游真实目录被当空目录回落静态表**（用户看到内置兜底而非上游目录，且无任何报错）。
  - `toString` / `hasOwnProperty` 作键**覆盖对象方法**（`typeof out.toString` 变 `object`）→ 宿主字符串化目录或 `out.hasOwnProperty(id)` 判存在时 **TypeError**。
  - `constructor` 作键覆盖 `constructor`，按 constructor 判类型的库会误判。
- 矩阵探针取证（每例独立 uid + key，避开 `catalogLock` 回放缓存污染），修复前 → 修复后：
  - `["__proto__","gpt-6-luna"]`：live 放行两者、目录 keys 只有 `gpt-6-luna`、**原型被改=true** → live 只放行 `gpt-6-luna`、**原型被改=false**、正常模型不丢。
  - `["toString","gpt-6-luna"]`：**`typeof out.toString="object"`** → `"function"`；`["hasOwnProperty",…]`：**`typeof out.hasOwnProperty="object"`** → `"function"`；`["constructor",…]`：危险键成为自有属性 → **不进目录**。
  - 仅 `["__proto__"]`：目录被污染 + 静默回落 → **原型完好、`live=[]`、显式 `fellBack=true` 回落静态 8 个模型**（如实标注，不假称 live 成功）。
- 修复两道（单一来源 + 兜底）：① `context.isSafeModelId(id)` —— 把「`Object.prototype` 上的任何键名」一律判不安全（`Object.prototype.hasOwnProperty.call(Object.prototype, id)`），`fetchLiveModels` 入口与 `UNUSABLE` 同款丢弃；② `index.mjs` 目录写入改 `Object.defineProperty(out, id, {value, enumerable:true, configurable:true, writable:true})`，即使将来漏过某个危险键名也不会触发 `__proto__` accessor 改写原型。目录仍是普通对象（宿主兼容不变）。
- 回归 round45（6 用例）：`isSafeModelId` 矩阵（10 个危险键 + 空/非字符串 + 全部内置 id 放行）、入口丢弃危险 id 且去重/UNUSABLE 不回归、10 个危险 id 逐一验证原型与方法完好且正常模型不丢、只有危险 id 时如实 fellBack 回落静态表、正常 live 合并静态能力不回归（已知模型保 vision/窗口、未知模型取保守默认）、目录键是自有可枚举数据属性而非 accessor。
- 全量 **342/342**、CHECK PASS（round6-round45，**40 文件**）。

## 0.1.44
- 全面自检（把未逐行审过的模块一次读完：http / invite / refresh-lock / checkin / credential / account-name / oauth / guard / numeric / desktop-import / croli-account），查出**四处同类缺口一次全修**：`numeric.mjs` 单一来源闸门此前只覆盖 balance / checkin / invite / guard，仍有四处上游数值字段用裸 `Number()`，被 JS 隐式强转洗成合法读数。
- **A `oauth.mjs` Clerk `expires_in`（最严重）**：`Number(data?.expires_in)` + `isFinite` 放行 `true → 1`，通过「0<x≤10年」闸 → **1 秒 TTL** → 宿主立刻判过期 → 续期风暴 → 一次性 `refresh_token` 连环消耗 → `invalid_grant` → **永久掉登录**；`[3600] → 3600` 同样被洗白。两条出口（`exchangeOAuthCode` / `refreshOAuthToken`）都改走新增 `positiveBounded`（`isNumericLike` 闸门 + 上限），坏形状统一 502 `upstream_error`，续期出口仍附 `rotatedRefresh` 供磁盘血缘自愈。
- **B `croli.mjs` `fetchCredits` trial 三字段**：同一函数内 `balance` 已在 0.1.34 修，`trial.dailyLimitCredits / usedCredits / remainingCredits` 仍是裸 `Number()` → `true → 1`、`[2] → 2` 造出「今日免费额度 2/1」虚假读数。改为 `dailyLimit`/`used` 任一坏形状即整个 trial 视同不可用（丢这一个窗口、**余额窗口保留**），`remaining` 走 `creditAmount`。
- **C `croli.mjs` `importDesktopKey` `expires_at` / `exp`**：`Number(document.expires_at) > 0` 把 `true → 1` 洗成 1 秒 → `*1000` = **1970-01-01T00:00:01Z** → 导入即过期；`[1765000000]` 洗成合法过去时刻。改走 `positiveBounded`（上限 8.64e12 秒），坏形状归 0 后**回落 JWT `exp`**，与巨数/垃圾同款止损，不毁整次导入。
- **D `croli-account.mjs` `rewardOf` 里程碑选择器**：`credits` 已用 `creditAmount`，但**选择器**仍是 `Number(m?.index) === 0` → `null`/`[]`/`""`/`false` 全等于 0 → 选中错误档位。实测首档 `index:null, credits:9`、真实 `index:0` 档 `credits:3` 时上报 **9**。改为 `isNumericLike(m?.index) && Number(m.index) === 0`，只认数字 0 与字符串 "0"。
- 新增 `numeric.positiveBounded(value, {max, fallback})`：与 `creditAmount`/`creditCount` 共用 `isNumericLike` 闸门，供「必须为正且有上限」的 TTL / epoch 字段复用，避免第五处再各写一份。
- 矩阵探针取证（修复前 → 修复后）：A `expires_in:true` → `expiresIn=1` → **拒绝 502**；`[3600]` → 3600 → **拒绝 502**；`3600`/`"3600"` → 3600 不变。B 坏 trial → `{dailyLimit:1,used:2,remaining:3}` → **`trial:null`（balance 500 保留）**；合法 trial 逐字不变。C `expires_at:true` → `1000`（1970）→ **回落 JWT exp（未来时刻）**；合法 `1765000000` → `1765000000000` 不变。D 四种坏 index → `credit=9` → **`credit=3`**；`index:0`/`"0"` 仍取本档 9。
- 回归 round44（8 用例，覆盖四面 + 各自不回归）：全量 **336/336**、CHECK PASS（round6-round44，**39 文件**）。

## 0.1.43
- 修复 `wantsStream` 判定——请求体的第三个消费点（前两个已在 0.1.41 转发、0.1.42 上报修好）。旧式 `JSON.parse(String(body ?? "{}"))` 对字节体给 `"123,34,…"` → 抛错被 `catch {}` 吞掉 → `wantsStream=false`，同时跳过两道闸：
  ① 非流式 200 缺有效 `choices` 的 **502 形状闸**：空响应/慢错误信封被当成功放行，还 `noteGuardSuccess` 清退避 → 宿主无退避重打上游（假绿）。
  ② `chat.completion` → `chat.completion.chunk` **折叠**：上游忽略 `stream` 回完整 JSON 时不转 SSE，AI SDK 读不到 `delta` → **空回复**（P1#3 坑对字节体复发）。
- 0.1.41 后字节体统一重编码成 `Uint8Array`，故 `Buffer` 入参同样中招（不只 Uint8Array）。
- 探针取证：上游回完整 completion 时，修复前 string → `sse折叠=true`，Uint8Array / Buffer → `false`（`application/json` 原样透传）；上游回 `{}` 时，修复前 string → `502`，Uint8Array → `200`。修复后三形状统一折叠出 `delta.content` + `[DONE]`，空响应统一 `502`。
- 修复：`src/croli.mjs` 的 `wantsStream` 改用单一来源 `jsonBodyTextOf(body)` 解码，与转发/上报共用同一套形状归一；`ReadableStream` 等无法同步解析的体仍降级 `false`，不抛裸 TypeError。
- 回归 round43（7 用例）：Uint8Array 折叠、Buffer/ArrayBuffer 折叠、字符串不回归、字节体空响应 502、字节体非流式不误折叠、字节体 200 额度信封仍 429、ReadableStream 降级不抛。全量 328/328、CHECK PASS（round6-round43，38 文件）。

## 0.1.42
- 修复首聊上报取 model 的两处口径漂移（0.1.41 只修了转发路径，上报路径同病）：
  ① `JSON.parse(init.body)` 对 `Uint8Array` / `ArrayBuffer` 会被 `String()` 成 `"123,34,…"` 抛错吞掉 → `model=""` → `/ops/events` 记成 `"unknown"`，真实模型名丢失（`Buffer` 因 `toString` 是 utf8 侥幸可用，掩盖了缺口）。
  ② 上报的 model 带 `croli/` 前缀，而转发路径已剥成裸 id → 上游按 `croli/gpt-6-luna` 记账、实际调用用 `gpt-6-luna`，模型名对不上。
- 探针取证（驱动真实 `loader.fetch`，同时抓转发的 `init.body.model` 与 `/ops/events` 的 `metadata.model`）：修复前 string → 上报 `"croli/gpt-6-luna"`、Uint8Array → 上报 `"unknown"`、Buffer → `"croli/gpt-6-luna"`；修复后三种（含 ArrayBuffer）统一上报 `"gpt-6-luna"`，且与转发 model 逐字相等。
- 修复：`index.mjs` 改用 0.1.41 的单一来源 `jsonBodyTextOf` 解码请求体（字节体/字符串同口径，`null` 时才回落 `Request.clone().text()`），并复用转发路径同一个 `stripModelPrefix(PROVIDER)` mutator 剥前缀——两条路径共用一套规则，不再各写一份。
- 回归 round42（6 用例）：Uint8Array 不再记 unknown、ArrayBuffer 同口径、Buffer/字符串不回归、上报 model 与转发 model 完全一致（三形状）、Request 携带字节体仍取到 model、GET /models 不上报。全量 321/321、CHECK PASS（round6-round42，37 文件）。

## 0.1.41
- 修复 `forwardRequest` 的 JSON 请求体改写只认 `typeof body === "string"`：宿主把请求体传成 `Uint8Array` / `Buffer` / `ArrayBuffer` 时整段跳过改写 —— `croli/` 模型前缀不剥（上游只认裸 id，`croli/gpt-6-luna` 直接查不到模型，调用失败）、`stream_options.include_usage` 也不补（token 用量上报丢失）。设备签名早在 0.1.14 就已接受字节体，两条路径口径不一致。
- 探针取证（mock 上游回显 init.body，解码后看字段）：修复前 `string` → `model="gpt-6-luna" include_usage=true`，而 `Uint8Array / Buffer / ArrayBuffer` 三种全部 `model="croli/gpt-6-luna" include_usage=undefined`；修复后四种形状统一为 `model="gpt-6-luna" include_usage=true`，且字节体入参仍以 `Uint8Array` 出站（不改回字符串，零形状突变）。
- 修复：`src/request-rewrite.mjs` 新增单一来源 `jsonBodyTextOf` / `isEmptyByteBody` / `rewriteJsonBodyPreservingShape` —— 字节体按 UTF-8 解码改写，非 JSON 字节（二进制上传、multipart）原样返回同一引用绝不重编码，显式 `include_usage:false` 仍被尊重；空字节体与空串一样归一 `undefined`（GET/HEAD 不再被 fetch 拒）。
- 回归 round41（7 用例）：Uint8Array 剥前缀+补 usage 且保持字节形状、Buffer/ArrayBuffer 同口径、字符串不回归、显式 false 不被覆盖、非 JSON 字节体原样透传、空字节体归一 undefined、`jsonBodyTextOf` 对流/表单/null 返回 null。全量 315/315、CHECK PASS（round6-round41，36 文件）。

## 0.1.40
- 修复 SSE 行切分只认 `"\n"`，WHATWG SSE 规范允许 CRLF / CR / LF 三种行结束符。影响两条路径：
  ① `trackConversation`（首聊上报）：裸 CR 流永远切不出完整行 → EOF 整段多帧缓冲当一行 `JSON.parse` 失败 → `sawContent` 恒 false → 首聊上报静默丢失。
  ② `watchSseIdle`（空闲看门狗）：裸 CR 下 `pending` 永远以 `"data:"` 开头 → `dataInProgress` sticky true → keepalive 注释也续期空闲预算 → 半死流永不断开。
- 探针取证：mock 裸 CR 流（`\r` 结尾），LF/CRLF opsHome=1 正常触发首聊，CR opsHome=0 静默丢失；看门狗 mock 一条 data 帧后纯 keepalive 的半死流（idleMs=120），旧版 streamIdle=false 未断开，新版 streamIdle=true 正确注入错误帧并补 [DONE]。
- 修复：新建 `src/sse-lines.mjs` 单一来源 `takeSseLines(buffer)`（正则 `/\r\n|\r|\n/` 切行），`index.mjs` trackConversation 与 `src/croli.mjs` watchSseIdle 共用，消除口径漂移。
- 回归 round40（6 用例）：takeSseLines 三结束符+partial+CRLF跨chunk+空串、裸CR首聊上报、LF/CRLF不回归、裸CR半死流按idleMs断开补错误帧、裸CR健康流不误杀。全量 309/309、CHECK PASS（35 文件）。已推 main。
## 0.1.39
- 修复 `auth.refresh` 续期结果形状与登录/导入不一致：登录与桌面导入都经 `makeAuthResult`（带 `uid` + `accountId` 显示名），而 `refreshAccount` 只回 `{key,refresh,expires,metadata}`，`refresh` 钩子原样返回。宿主用续期结果覆盖账号记录后，**账号显示名（手机号打码/邮箱/昵称）与 uid 一起丢失**，GUI 退回哈希名，按 uid 的额度/签到/目录缓存键与护栏键随之漂移。
- 探针取证（mock Clerk token + relay 目录）：修复前续期结果字段 `key,refresh,expires,metadata`，`uid=undefined`、`accountId=undefined`；修复后 `key,refresh,expires,metadata,uid,accountId`，`uid="r39-user"`、`accountId="138****8000"`，网关 Key 正常轮换 `csk_old → csk_new`。
- 修复：续期结果补齐 `uid`（result.uid → auth.uid → uidOf）与 `accountId`（`resolveAccountLabel(metadata)` → 既有 `auth.accountId` → 空串），metadata 按「旧 ⊕ 新」合并；`refreshLead` 仍走单一来源 `refreshLeadFor`，口径不变（实测 ≈ ttl/3）。
- 回归 round39（4 用例）：保留 uid/显示名并轮换 Key、无显示名来源时沿用既有 accountId、两者皆无时给空串不写 undefined、refreshLead 不回归。全量 303/303、CHECK PASS（round6-round39，34 文件）。已推 main。
## 0.1.38
- 修复 guard 持久化存档的裸 `Number()` 定型缺口（0.1.35/0.1.37「金额/计数统一严格定型」的最后一处遗漏）：`num(v)` 走 `numeric.isNumericLike`，布尔/数组/对象/null/空串一律归 0，有限数字与非空数字字符串照常放行。
- 探针取证（预置损坏存档后 guardOf + takeChatSlot）：修复前 `dayCount:[500]` → 载入 500 → **当日全部模型调用本地 429「今日请求预算已用尽」**；`backoffMs:true` → 1ms（15s 退避形同虚设）；`[1]`/`{}`/`null` 同样被强转成 1/0。修复后这些坏形状全部归 0、`takeChatSlot` 正常；合法 `500`/`"500"`/`"15"`/`0` 不受影响，`-3` 仍归 0。
- 回归 round38（2 用例）：7 类坏形状归 0 且不锁号、合法数字/数字字符串不回归。全量 299/299、CHECK PASS（round6-round38，33 文件）。已推 main。
## 0.1.37
- 修复 loader.fetch 首聊判定的 URL input 缺口：`gatewayUrl`（forwardRequest 使用）本就支持 `URL` 对象（`input.toString()`），但 loader 的 `isChat` 只读 `fetchInput.url`——`URL` 对象上没有该属性，得到空串，`new URL("")` 抛错被 catch 吞掉，`isChat=false`。结果：请求正常转发且返回 200、SSE 有真实内容，但首聊上报静默丢失（当日 daily 任务不结算）。
- 探针取证（端到端 mock：SSE 真实 content 帧 + /ops/home 计数）：字符串 input → `chatCalls=1, opsHome=1`；`new URL(CHAT)` → `chatCalls=1, opsHome=0`。修复后两者均 `opsHome=1`。
- 修复口径与 `gatewayUrl` 对齐：`string | URL` → `String(input)`，`Request` → `.url`，其他宿主自定义对象 → `.url ?? ""`。
- 回归 round37（3 用例）：字符串/URL 双路径均触发首聊上报、非 chat/completions 路径不误触、零内容 SSE 仍不领奖。全量 297/297、CHECK PASS（round6-round37，32 文件）。已推 main。
## 0.1.36
- 修复 auth.refresh 钩子内 refreshLead 的重复逻辑漂移：钩子内联 `Math.max(60_000, Math.min((expires-now)/3, 40min))`，与 `refreshLeadFor`（0.1.30 起的单一来源）不同步——后者对 `ttl<=0` 返回 5min 兜底，前者缺该守卫，`Math.max(60_000, 负数)` 落到 **60 秒**。续期耗时超过令牌 TTL（极短 expires_in 或慢 relay 目录）时，宿主会每 60s 反复续期，每次消耗一枚一次性 refresh_token（token churn）。现改为 `provider.refreshLead = refreshLeadFor(result)`，删掉重复表达式。
- 探针取证（端到端 mock：oauth token → relay 目录 → 身份链）：`expires_in=1s` + relay 延迟 1.5s 使续期返回时 `ttl=-505ms`，修复前 `refreshLead=60000ms`，修复后 `300000ms`；正常 `expires_in=3600s` 前后一致（`1199999ms ≈ ttl/3`，未回归）。
- 本轮逐行复核 index.mjs 此前未读段（trackConversation 会话追踪、doCheckin、authHook 全量）与 refresh/renewFor 交互；顺带实测确认跨账号凭证合并闸生效（续期会话 JWT sub 与既有 uid 不一致时以 401 session_expired 拒绝，未降级）。无其他新缺陷。
- 回归 round36（2 用例，含 1.2s 真实延迟复现 ttl<=0）。全量 294/294、CHECK PASS（round6-round36，31 文件）。已推 main。
## 0.1.35
- 新增 `src/numeric.mjs`（`isNumericLike` / `creditAmount` / `creditCount`），把「金额/计数类数值的严格定型」集中一处：只放行有限数字与十进制数字字符串（"12"/"-3.5"/"1e3"），拒绝布尔、数组、对象、null、空串、十六进制串、"Infinity"/"NaN"。承接 0.1.34 在 fetchCredits 修过的同类缺口。
- 修复三处积分/人数强转假成功（用户可见的虚假读数）：
  - checkin.positivePoints：旧 `Math.floor(Number(v))` 让 `points:true → 1`、`points:[5] → 5`，签到对账凭空多出「+1/+5」奖励，`isPositiveGrant` 同样误判。改走 `creditCount`。
  - invite.nonNeg：旧 `Number(v)` 让 `completedCount:true → 1`、`[3] → 3`，邀请卡显示「已完成 1 人」等虚假统计与奖励。改走 `creditAmount`。
  - croli-account：`rewardOf` 改走 `creditAmount`；`checkinToday` 的 `creditsAwarded` 改为先定型再转换，`true/[9]` 等坏形状 502 拒绝，不再虚报「今日签到 +9 积分」。
- 探针取证（mock 上游响应）：修复前 `points=true→credit 1`、`[5]→5`、`extraCredit=true→1`、`[3]→3`、邀请 `true→1`、`[3]→3`、`creditsAwarded=true→+1`、`[9]→+9`；修复后全部归 0 或 502，而合法值 `7`/`"7"`/`9`/`"9"`/`"4"` 照常。
- 本轮同时复核 context.mjs、index.mjs 额度组装/目录/renewFor 余段与 oauth/desktop-import 异步路径，无其他新缺陷。
- 回归 round35（4 用例）：numeric 定型矩阵、签到对账、邀请统计、checkinToday 严格闸。全量 292/292、CHECK PASS（round6-round35，30 文件）。已推 main。
## 0.1.34
- 修复 fetchCredits 的 balance 假成功：`Number.isFinite(Number(data.balance))` 挡不住 JS 强转——`null/""/false/[] → 0`、`true → 1`、`[5] → 5` 都被当有效余额返回，额度卡显示「余额 0 积分」却非真实读数，与「缺少有效 balance 必抛有形状错误」契约相悖。改为先定型再转换：只放行有限数字与非空数字字符串（0 合法不误杀），null/undefined/空串/布尔/对象/数组一律 502 upstream_error。
- 探针取证（mock 200 响应）：修复前 12 种输入中 7 种假成功（null、""、true、false、[]、[5] 等）；修复后仅 0、12、"12" 三种合法值放行，其余全部 502 + `额度接口缺少有效 balance`。
- 本轮逐行复核此前未深查的 context.mjs（liveModelEntry 已知模型返极简条目、由 index.mjs `{...fallback[id], ...model}` 补全，无能力丢失）与 index.mjs 额度组装/目录/renewFor 余段；异步形状探针（mock fetch × 26 种上游响应 × fetchCredits/fetchLiveModels/exchangeRelayKey/liveModelEntry）零非有形状错误——无其他新缺陷。
- 回归 round34（3 用例）：坏形状余额全拒且有形状错误、合法余额不误杀、trial 坏形状不牵连 balance。全量 288/288、CHECK PASS（round6-round34，29 文件）。已推 main。
## 0.1.33
- 修复 quota.usage 的 null 兜底缺口：`usage({...} = {})` 的参数默认值只兜 `undefined`，不兜 `null`——`usage(null)` 在解构处抛裸 TypeError（非 QuotaShapeError），违反本模块「导出构造器对任意输入归一或抛有形状错误」的契约，且与同模块 `usageWindow(input ?? {})` 的口径不一致。改为 `usage(input = {})` + `const {...} = input ?? {}`，与 usageWindow 对齐。usage 为导出 API（index.mjs 重导出，当前无内部 null 调用点，属潜在缺陷）。
- 新增「契约完备性」回归矩阵（round33）：28 个敌意输入（null/0/NaN/±Infinity/数组/坏信封/超长串/嵌套）× 19 个导出纯函数，断言只返回声明形状或抛本模块有形状错误，不得抛裸 TypeError/RangeError；另测 usageWindow 对 8 个极端时间串（含 Date 上界 275760-09-13）只抛 QuotaShapeError。该矩阵即本轮发现缺陷的取证工具，固化为常驻测试防回归。
- 本轮逐行复核此前未细读的 desktop-import/croli-account/oauth/croli/guard/device-sign/quota 与 index.mjs 余段：desktop-import 的 tmp 名已含 pid+Date.now()+seq+randomBytes（同进程并发不互踩）、croli-account 续期前先验身份、oauth 双路径均校验 expires_in（finite、0<x≤10年）故 refreshAccount 的 toISOString 安全、croli 的 429/402/401/403 分支与 guard 记账顺序对称、device-sign 负缓存与时钟回拨自愈——无新缺陷。
- 全量 285/285、CHECK PASS（round6-round33，28 文件）。已推 main。
## 0.1.32
- 修复 refresh-lock「较新优先」post-await 再合并的代数竞态：`clear()` 若恰好发生在 `await running.promise` 期间，再合并判定沿用了 await 前读到的旧 `curGen`，与被 clear 后新起在途的（已 bump 的）gen 不等 → 两个较新代调用方都判定「无可合并」→ 各自跑 fn → 单飞契约破裂、同一枚一次性 refresh_token 被双消耗（第二次必 invalid_grant）。改为 await 恢复后按当前代数 `againGen` 重判，使后者合并进前者已开的新代在途。系 round29 clear-inflight 修复在同分支的残留缺口。
- 实证探针：构造「旧代在途未 settle + 两个较新代调用方进入 await + clear + 旧结果不够新」竞态，修复前 fn 执行 2 次（["B","C"] 双消耗），修复后 1 次（C 合并 B）。round10/29 无回归。
- 本轮逐行复核 r29 批量审过的 request-rewrite/http/credential/account-name/status/checkin/store/usage-cache 与 index.mjs 余段：sync store 原子写无 async tmp 互踩、usage-cache SWR/gen 闸、readBody 超时/abort 归一、errorText 先截断再正则、uid 回退链、maskPhone/非字符串回退、reconcile 差集、isLoginBroken 仅测试引用（生产走 isAccountSessionRejected）均无新缺陷。
- 回归 round32（3 用例）：clear×较新优先竞态单飞、无 clear 再合并单飞（不回归）、旧结果够新复用不跑自身 fn。全量 281/281、CHECK PASS。已推 main。
## 0.1.31
- 修复额度窗口构造器钱包分支 display 归一缺口：`usageWindow` balance 分支原 `display ?? fallback` 让非字符串 display（数字/对象）原样泄漏进窗口，与 textOnly/aside/used 三分支的 `String()` 契约不一致，宿主可渲染出 `[object Object]`/裸数字。改为 truthy 判定 + `String(display)`，与其余分支完全同口径（空串/0 走 fallback 余额文案）。
- 本轮完成 src 全模块盘点深审（quota.mjs 为本会话此前唯一未逐行复核的模块；index.mjs 余段 320-636、catalog 空目录负缓存、renewFor 回放/清理、trackConversation EOF 收尾复无新缺陷）。
- 回归 round31（3 用例）：钱包 display 数字/对象归一、空值走 fallback、四类窗口 display 全 string。全量 278/278、CHECK PASS。已推 main。
## 0.1.30
- 修复邀请链接主机白名单与官网基址脱钩的漂移缺陷（round27 同族在 invite.mjs 复发）：`parseCroliInviteInput` 原内联裸主机名 `["www.croli.net","croli.net"]` 与 `INVITE_PAGE`/`WEBSITE` 各自独立，域名迁移后 `buildInviteUrl` 跟随新基址生成的官方链接会被自家解析器拒绝（「邀请链接必须是 Croli 官方 https 邀请地址」）。改由 `context.WEBSITE` 单一派生 `INVITE_HOSTS`（www 主机 + 去 www 裸域名），路径白名单由 `INVITE_PAGE.pathname` 派生。
- 防漂移扫描补盲：round27 扫描正则要求 `https://` 前缀，漏掉 invite.mjs 的裸主机名字面量；round30 新增「src（除 context.mjs）无裸 `croli.net` 字面量」普查用例，堵住整类内联主机名漂移。
- 深审 invite/desktop-import/device-sign/oauth/croli-account/guard/croli 余段：SWR 单飞、原子写回唯一 tmp、设备负缓存、OAuth loopback 收尾、护栏时钟回拨 clamp、SSE 看门狗续期、200 业务信封归一均无新缺陷。
- 回归 round30（3 用例）：INVITE_HOSTS 派生、parse/build 往返一致 + 恶意子域/错误路径/非 https 拒绝、裸主机名普查。全量 275/275、CHECK PASS。已推 main。
## 0.1.29 — 第二十九轮自检：refresh-lock clear 作废在途的并发合并缺陷修复

- **真缺陷（🟠 并发正确性）**：`createRefreshLock.clear()` 只 bump 代数 + 删 done 回放，**不处理 inflight**。clear 作废旧在途后，若旧 promise 尚未 settle，新调用方在 inflight 合并分支直接 `return running.promise`，拿回被作废的旧凭据——代数闸只挡 done 放，挡不住 inflight 直返。round10 仅覆盖「settle 后 clear」，漏并发情形。
- **复现（修复前）**：oldRun 在途 → clear → 并发 newRun → resolveOld(OLD)：`newRun.refresh=OLD, newCalls=0`（新调用方拿回作废凭据、新 fn 未跑）。
- **修复**：inflight 条目记录创建代数 `gen`；合并分支与「较新优先」再合并均校验 `running.gen === curGen`，clear 后新调用方落下去跑自己的新一代 fn。修复后探针：`newRun.refresh=NEW, newCalls=1`，原在途调用方仍得 OLD（不受影响）；round10 19/19 无回归。生产调用点 catalogLock.clear 在 settle 后触发（对照情形），本修复补齐并发契约、消除潜在隐患。
- **本轮深审小模块（无新缺陷）**：usage-cache（SWR pending 单飞、gen 作废、wait 超时 noop catch）、http（readBody 超时/abort 归一、errorText 先截断再正则、isBanned/isLoginBroken 精确判定）、credential（key 优先 access 兜底、uid 回退链）、store（同内容免写、原子替换、tmp 残骸清理）、status（设备/模型级错误分类不杀账号）、request-rewrite（剥前缀空串不写回、include_usage）、account-name（13 位 86 剥码、字符串 name 回退）、checkin（finite≥0 闸、差集对账）。
- **测试/自检**：新增 round29 共 5 用例（clear 并发不拿旧凭据、同代单飞合并、较新优先、account-name 打码/回退、checkin 对账）；check.mjs 纳入 round29。全量 **272/272 通过**，`CHECK PASS`，全仓无 U+FFFD。## 0.1.28 — 第二十八轮自检：trackConversation SSE 解析边缘与 renewFor 清理契约回归

- **本轮全面自检未发现新的功能性缺陷**。逐模块复核 index.mjs trackConversation SSE 解析（pending 缓冲跨块 CRLF 拼接、usage-only/[DONE]/多行 data 帧、EOF 残留帧收尾、非 SSE chat.completion 判定）、renewFor 回放清理（未来时间/过期项删除、正常项保留、仅成功续期后清理）、croli.mjs 300-495（gatewayUrl origin+路径闸、fetchJson 超时/网络归一、fetchCredits balance 预校验）与 523-688（forwardRequest 流式透传、watchSseIdle、errorResponse 归一）均正确。
- **测试/自检**：新增 round28 共 3 用例，以源码契约探针锁定 SSE 解析与回放清理的不变量——① pending 累积+切行 strip `\r`+EOF 残留判；② hasContent 只认真实生成内容（usage-only 帧不计、`[DONE]` 跳过、choices 数组守卫、content 非空才计）；③ renewFor 清理条件（`v.at > now` 或 `v.at < cutoff` 删除，仅成功续期后执行）。`scripts/check.mjs` 纳入 round28。全量 **267/267 通过**，`CHECK PASS`，全仓无 U+FFFD。
- 发布：commit 2124615 dc92628] 0.1.28: trackConversation SSE 解析边缘与 renewFor 清理契约回归（第二十八轮自检）
 1 file changed, 34 insertions(+)
 create mode 100644 tests/round28.test.mjs 已推 main；本机重装 0.1.28，19/19 SHA256 一致、provider on、单浮动实例、8 models signed in、list 无残影。## 0.1.27 — 第二十七轮自检：官网 URL 单一来源补全（round25 防漂移扫描漏 index.mjs）

- **真缺口（🟡 一致性/防漂移）**：0.1.25 把上游基址收进 context.mjs 单一来源，但防漂移扫描只盖 `src/*.mjs`——**index.mjs 两处登录入口 URL 仍内联 `https://www.croli.net/`**（浏览器登录失败回退 authorize、桌面导入 authorize）。域名迁移探针实证：只改 context.mjs 域名时 INVITE_PAGE 跟随新域，而 index.mjs 两处登录 URL 仍指旧域（端点分裂），且 round25 扫描不报。
- **修复**：context.mjs 新增 `WEBSITE = "https://www.croli.net/"` 单一来源，`INVITE_PAGE` 改由 `${WEBSITE}invite/` 派生；index.mjs 两处内联改 `url: WEBSITE`。修复后探针：index.mjs 内联字面量 0、WEBSITE 引用 2、迁移单点改即全跟随。
- **本轮其余自检（无新缺陷）**：模型声明契约逐字段核对（staticModels 双形态 modalities+capabilities、双拼写 tool_call+toolcall、api.id、limit、free:false、variants；liveModelEntry 未知模型保守 reasoning:false+空 variants）；quota usage()/usageWindow 五类形状闸；authUsage 余额窗口无 try/catch 但 balance 已在 fetchCredits:271 预校验有限（不对称无害）；fetchCredits/gatewayUrl origin+路径前缀闸；check.mjs 覆盖面。**活体 E2E 三路全验**：网关 chat 封禁账号 → 403 + 清晰申诉文案（本地熔断零上游流量）；GET /v1/models → croli 8/8 前缀正确；额度卡 → ⛔ 封禁文案 + Signed in 保留 + 立即签到按钮。
- **测试/自检**：新增 round27 共 3 用例（防漂移扫描覆盖 index.mjs+src；INVITE_PAGE 由 WEBSITE 派生；index.mjs 登录入口引用 WEBSITE 恰 2 处、无字面量）；`scripts/check.mjs` 纳入 round27。全量 **264/264 通过**，`CHECK PASS`，全仓无 U+FFFD。## 0.1.26 — 第二十六轮自检：guard 并发文档漂移修正 + inFlight 诊断契约回归

- **本轮全面自检未发现新的功能性缺陷**。逐模块复核 request-rewrite（stripModelPrefix 剥后空串不写回/applyStreamUsage 坏 stream_options 归一/rewriteJsonBody 零变化零序列化/mutator 异常吞掉不炸改写）、guard（加载逐字段定型 finite≥0/布尔严格 true/日键形状/cooldown 与 lastSeenAt 双 clamp/回拨跨日不清零防双花/takeChatSlot 循环复检 C1 并发不失守/排队预算 ≤5s/取消不扣名额）、store（fileOf 消毒防逃逸/同内容跳写/原子替换/失败清残骸）、usage-cache（gen 闸防 clear 竞态/SWR lastGood/等待超时不清 pending/时钟回拨 fresh 判假）、index 装配全段（renewFor 回放校验+过期清理/loader.fetch 首聊四闸：autoCheckin+response.ok+isChat+真实内容/refreshLeadFor TTL 动态/provider.models O7 空目录负缓存+401 expired+静态合并）、croli take/release 配对（take 失败早退不释放、成功后 finally 释放）均正确。
- **唯一修正（🟢 文档/行为一致性）**：`takeChatSlot` 注释承诺「最小间隔 + 60s 滑窗 + 每日预算 + 并发上限」四道闸，但 `inFlight` 从未参与任何闸门判断——纯诊断计数（guardState 暴露），并发实际由宿主 `magpie.maxConcurrency=2` 治理。**探针实证**：minIntervalMs=0 时 6 个并发 take 全部成功、inFlight=6（无并发闸）；release 逐次递减、超额 release 归 0 不负。注释若继续声称 guard 级并发上限，会误导后续维护者调高宿主 maxConcurrency 时以为有本地兜底。现注释改为「三道本地闸 + inFlight 仅诊断、并发归宿主治理」。
- **测试/自检**：新增 round26 共 3 用例（inFlight take +1/release -1/超额归 0；6 并发 take 不受 guard 级并发闸；guardState 快照 windowCount/dayCount/inFlight 与 take 同步）；`scripts/check.mjs` 纳入 round26。全量 **261/261 通过**，`CHECK PASS`，全仓无 U+FFFD。## 0.1.25 — 第二十五轮自检：上游基址单一来源 + 测试计数口径修复

- **修复 1（🟠 上游基址单一来源漂移）**：`croli.mjs` 的 `CREDITS_BALANCE` 用内联字面量 `"https://ds.croli.net/credits"` 拼余额端点，`croli-account.mjs` 又本地重复声明 `CREDITS_BASE` 与 `CLERK_TOKEN_URL` 字面量——`context.mjs` 早已导出 `CREDITS_BASE`/`CLERK_ISSUER` 却未被这两处引用。**域名迁移探针实证**：把两组源码副本的 `context.mjs` 同步改到 fixture 域名后，旧写法 `CREDITS_BALANCE`/`OPS_HOME_URL`/`CLERK_TOKEN_URL` 仍全部停留在 `croli.net`（余额/OPS/Clerk 与已迁移的 oauth.mjs `tokenRequest` 分裂），新写法全部跟随 context。现 `croli.mjs` 导入 `CREDITS_BASE` 派生 `CREDITS_BALANCE`；`croli-account.mjs` 改 `import { CLERK_ISSUER, CREDITS_BASE } from "./context.mjs"` 并 `export { CREDITS_BASE }`（保留导出兼容）、`CLERK_TOKEN_URL = \`${CLERK_ISSUER}/oauth/token\``。
- **修复 2（🟠 测试聚合计数失真）**：round19–25 七个测试文件顶部 `process.env.NODE_TEST_CONTEXT = "1"` 硬覆盖，破坏了 `node --test` 发现模式子进程的上报口径——这 7 个文件共 27 个用例被聚合摘要吞掉（旧聚合报 238，真实 258），失败虽仍能被文件级 exit 1 捕获，但用例名与计数在摘要里失真。改为 `process.env.NODE_TEST_CONTEXT ||= "1"`：`node --test` 下保留 runner 注入值（src 侧仅 truthy 判断，`invite.mjs`/`guard.mjs` 测试态不受影响），直接 `node tests/x.test.mjs` 仍置测试态。**实证**：修复后聚合 258 ✔ = 258 摘要 = 258 通过，4 连跑稳定，与逐文件内层计数总和一致。
- **本轮其余复核无新功能缺陷**：desktop-import（readDesktopAuth 对象非数组闸/persistDesktopAuth expectedUid 闸+唯一 tmp 后缀+rename 失败清残骸/salvage 保留磁盘原 expires_at 秒值）、refreshAccount（`Math.floor(expires/1000)` 写回秒值单位正确/先验身份再轮换/relay 抖动保留旧 csk）、requestJson（共享超时 signal/200 业务信封闸/裸 401→sessionExpired）、quota/guard/store/http/oauth 等历史修复无回退。
- **测试/自检**：新增 round25 共 4 用例（src 内除 context 外无内联上游 origin 字面量防再漂移/CREDITS_BALANCE 派生/croli-account CREDITS_BASE 即 context 单一来源且 OPS·邀请端点派生/CLERK_TOKEN_URL 与 oauth 同源）；round19–25 改 `||=`；`scripts/check.mjs` 纳入 round25。全量 **258/258 通过**（计数口径修复后的诚实总数），`CHECK PASS`，全仓无 U+FFFD。## 0.1.24 — 第二十四轮自检：邀请回退记录形状一致性加固

- **本轮全面自检未发现新的功能性缺陷**。逐模块复核 oauth（PKCE S256/state 双验/畸形 URL 守卫/listen 窗口取消/unhandledRejection 兜底/expiresIn 上限/cleanRefreshToken）、croli（forwardRequest 全状态码分流/watchSseIdle 回拨重置与 sticky data/fetchCredits balance finite 闸/fetchLiveModels 去重形状闸/exchangeRelayKey endpoint 过滤/importDesktopKey exp 上限/classifyVendorError）、croli-account（withAccountSessionRecovery 较新优先单次重试/checkinToday creditsAwarded finite 闸/rewardOf·taskDone·findTask Array 归一/recordDailyConversation 未来日键守卫与按账号日合并/ensureInvite TTL+负缓存）、http（errorText 信封解包/readBody 超时 abort race/isBanned·isLoginBroken 精确）、guard/store/usage-cache/refresh-lock（代数闸+较新优先+只删自身在途）/quota（s/ms 阈值与 Date 上限/纯日期本地零点）/device-sign（DER base64url/负缓存）/status/account-name/invite/context/credential/index（authUsage 窗口 finite 闸+try/catch 降级/provider.models 静态合并/O7 空目录负缓存）均正确。
- **唯一形状一致性加固（🟢 DRY）**：`ensureInvite` 缓存写失败回退记录原为内联 `{code, url:内拼, completedCount:0}`，缺 `inviterRewardCredits/inviteeRewardCredits/totalRewardCredits/updatedAt` 四字段且 URL 不走 `buildInviteUrl`，使 `g.inviteRecord` 可能出现异形。现提取 `inviteFallbackOf(code, data, stats)`（invite.mjs），与 `writeInviteCache` 同形状、`buildInviteUrl` 单一来源、`nonNeg` 闸门；ensureInvite 回退改用之。
- **探针实证**：canonical 记录 7 键（code/completedCount/inviteeRewardCredits/inviterRewardCredits/totalRewardCredits/updatedAt/url），旧回退仅 3 键（缺 4 字段）。新 inviteFallbackOf 7 键齐全、completedCount/totalRewardCredits 取自 stats、url 走 buildInviteUrl；负数/Infinity/NaN/1e999 经 nonNeg 归 0；坏码 url 降级空串不抛。ensureInvite 正常路径返回 7 字段 canonical 形状。
- **测试/自检**：新增 round24 共 4 用例（回退与 canonical 同形状/nonNeg 闸门/坏码降级/ensureInvite 正常路径形状）；`scripts/check.mjs` 纳入 round24。全量 **237/237 通过**，`CHECK PASS`，全仓无 U+FFFD。## 0.1.23 — 第二十三轮自检：签到对账 positivePoints finite≥0 闸门

- **positivePoints 放行 Infinity（🟡 形状缺口）**：`src/checkin.mjs` 的 `positivePoints = Math.max(0, Math.floor(Number(value) || 0))`——`Math.max(0, Infinity)=Infinity`，故 Infinity/`1e999` 透传。reconcileCheckin 的 extraCredit 或账单 points 为 Infinity 时返回 `credit:Infinity`，经 JSON.stringify 变 null、文案显示「+Infinity」。与本仓 rewardOf/creditsAwarded/nonNeg 的 finite≥0 闸门口径不一致。现改 `const n = Math.floor(Number(value)); return Number.isFinite(n) && n >= 0 ? n : 0`。
- **探针实证**：修复前 extraCredit Infinity → `{outcome:"claimed",credit:null,message:"额外奖励 +Infinity"}`；after points Infinity/1e999 → `credit:null`「+Infinity」。修复后均 `{outcome:"done",credit:0}`；合法 2.7→2、负 -5→0 保留口径。isPositiveGrant(Infinity) 由 true→false。
- **数值闸门系统排查**：grep 全仓 `||0`/`??0`/`Number(`/`isFinite`，确认 guard.num/quota/rewardOf/creditsAwarded/invite.nonNeg/oauth.expiresIn 均已 finite 闸；checkin.positivePoints 为最后一处 Math.max(0,…Number…) 放行 Infinity 的缺口。device-sign/refresh-lock/status/account-name 复核无新缺口。
- **测试/自检**：新增 round23 共 4 用例（extraCredit 非有限归 0/账单 points 闸门与取整/isPositiveGrant/去重对账不回退）；`scripts/check.mjs` 纳入 round23。全量 **236/236 通过**，`CHECK PASS`，全仓无 U+FFFD。## 0.1.22 — 第二十二轮自检：vendor 信封封禁文案域对齐 isBanned

- **classifyVendorError 封禁窄正则漂移（🟠 合规缺口）**：`src/croli.mjs` 的 200 业务错误信封分类器封禁分支仍用窄正则 `has been banned|user .*banned|账号.*封禁|deactivated`——正是 0.1.18 在网关 forwardRequest 修掉、但 vendor 信封路径漏改的同款。`Your account is banned`/`该账号被封`/裸 `banned` 等 200 信封封禁被归 502 瞬态，guard.noteGuardFailure 的 isBanned 须 403 故不置 banned，封禁号经账户路径（签到/首聊/邀请）继续试探上游，破坏合规护栏核心目的。现对齐 isBanned 文案域 `banned|封禁|被封|deactivated`。
- **探针实证**：修复前 vendorErrorOf({error:{message}})：`Your account is banned`→502、`该账号被封`→502、`banned`→502（均漏判）；`User has been banned`/`账号已被封禁`/`account_deactivated`→403。修复后六词形全 403。非封禁不回退：`insufficient permissions`→502、`quota exceeded`→429、`unauthenticated`→401。账户路径集成：200「Your account is banned」信封 → checkinToday 抛 403、guard.banned=true、第二次本地停打 hits=1。
- **系统排查内联重实现**：grep 全仓封禁/登录失效/数值闸门正则，确认 forwardRequest/guard/authUsage（0.1.21）均已走 isBanned；本轮补齐 classifyVendorError 最后一处。device-sign/refresh-lock/status 复核无新缺口。
- **测试/自检**：新增 round22 共 3 用例（信封封禁全词形/非封禁不回退/账户路径置 banned 停打）；`scripts/check.mjs` 纳入 round22。全量 **235/235 通过**，`CHECK PASS`，全仓无 U+FFFD。## 0.1.21 — 第二十一轮自检：额度卡封禁判定统一 isBanned

- **额度卡封禁判定漂移（🟠 一致性缺口）**：`authUsage` 用纯文案正则 `/banned|封禁|被封/i.test(reason.message)` 判封禁，未走 0.1.18 统一的 `isBanned(status, body)`（须 403 + 封禁文案、读 data 信封）。双向缺口：① 502/503/429 等瞬态错误文案偶含「banned/封禁」字样 → 误显示「账号已被上游封禁…模型调用与账户侧自动化均已停止」永久申诉文案，误导用户以为被封；② 真实 403 封禁若文案在 data 信封而 message 未扁平化 → 漏判。现统一 `isBanned(reason?.status, reason?.data ?? { message: reason?.message })`。
- **探针实证**：502/503/429 含封禁字样 旧 inline=true（误判）→ 新=false；403 真实封禁（data 信封）旧 inline=false（漏判）→ 新=true；403 裸文案 两者均 false。usage 卡集成：502「banned word」→ 提示保留「模型调用不受影响」不含封禁申诉；403「User has been banned」→ 含「账号已被上游封禁」。
- **跨模块集成复核（无新缺口）**：fetchCredits 已校验 balance finite（余额窗口安全）、trial 窗口 finite 闸 + try/catch 降级；guard 退避 15s→×2 cap 15min、时钟回拨 clamp、日预算/滑窗/并发循环复检齐全；usage-cache SWR 代数闸防 clear 竞态（同步段无 await 不可交错）；store 同步写无 tmp 碰撞；withAccountSessionRecovery 单飞续期 + 单次重试有界；recordDailyConversation 未来日键守卫 + 按账号日合并并发。
- **测试/自检**：新增 round21 共 3 用例（isBanned 契约/502 不误判封禁/403 真封禁）；`scripts/check.mjs` 纳入 round21。全量 **234/234 通过**，`CHECK PASS`，全仓无 U+FFFD。## 0.1.20 — 第二十轮自检：OAuth 坏形状错误定型 + 轮换 refresh_token 自愈

- **OAuth 坏形状 200 抛裸 Error（🟠 契约缺口）**：`exchangeOAuthCode`/`refreshOAuthToken` 在 200 但缺 access_token/有效 expires_in 时抛裸 `new Error(...)`（status/code 均 undefined），违背本模块 `tokenRequest`「错误必须带 status/code」约定，宿主无法分类。现统一附 `status:502, code:upstream_error`。探针：修复前 status undefined，修复后 502/upstream_error；invalid_grant 仍 401/sign_in_required 不回退。
- **续期坏形状丢弃已轮换的一次性 refresh_token（🟠 自愈缺口）**：Clerk refresh_token 一次性轮换，`refreshOAuthToken` 缺 access_token 抛错时，响应里已轮换的新 refresh_token 被丢弃——旧 token 已消耗，下次续期 invalid_grant 永久掉登录。0.1.13 已为「access_token 存在但无 sub」分支做了 salvage，此「缺 access_token」变体却漏。现 `refreshOAuthToken` 坏形状错误携带 `rotatedRefresh`，`refreshAccount` 捕获后经 `salvageRotatedRefresh` 尽力写回磁盘血缘（保留原 access_token），官方客户端下次续期自愈。集成测试：坏形状 200 带 rotated_rt → 磁盘 refresh_token 写回 rotated_rt、access_token 保留；无新轮换（回退已消耗值）→ 不写回。
- **跨模块集成复核（无新缺口）**：trackConversation 的 hasContent 已覆盖 reasoning_content/tool_calls（纯思考/纯工具调用也算真实对话）；oauth invalid_grant→401 终局码链路完整；quota usageWindow 坏 resetsAt/NaN/巨数防护齐全（负余额是合法透支显示，不改）；credential uidOf/rawCredentialOf 优先级与指纹稳定。
- **测试/自检**：新增 round20 共 5 用例（refresh/exchange 坏形状定型/invalid_grant 不回退/refreshAccount 磁盘自愈写回/无轮换不写回）；`scripts/check.mjs` 纳入 round20。全量 **233/233 通过**，`CHECK PASS`，全仓无 U+FFFD。## 0.1.19 — 第十九轮自检：邀请统计 finite≥0 闸门 + 全模块复核

- **邀请统计负数/Infinity 透传（🟡 形状缺口）**：`writeInviteCache` 用 `Number(x)||0` 放行负数（额度卡显示「已完成 -3 人」/负奖励积分），`Infinity` 经 `JSON.stringify` 变 null；`readInviteCache` 的 `number()` 同样接受负数。与本仓 `rewardOf`/签到 `creditsAwarded` 的 finite≥0 闸门口径不一致。现两侧统一用 `nonNeg`（finite 且 ≥0 否则归 0）。探针：修复前 `{inviterRewardCredits:-5, inviteeRewardCredits:Infinity, completedCount:-3}` 写回 `-5/null/-3`，修复后全 0；合法值 10/2 保留。
- **全模块复核（无新缺口）**：本轮深读 request-rewrite/store/invite/context/checkin/usage-cache 与 index.mjs 工具及 auth 钩子、croli.mjs 的 watchSseIdle/fetchJson/fetchLiveModels/exchangeRelayKey/gatewayUrl。确认：请求改写保留显式 `include_usage:false`、剥前缀空串不写回；邀请输入解析拒非官方 host/token 形态；网关地址闸只放行 BASE origin+path；SSE 看门狗回拨重置/大帧续期/1MB cap sticky；usage-cache SWR 代数闸；签到对账保守差集。均无额外可落地缺口。
- **测试/自检**：新增 round19 共 4 用例（写侧钳制/读侧损坏缓存钳制/邀请输入解析/请求改写保留）；`scripts/check.mjs` 纳入 round19。全量 **232/232 通过**，`CHECK PASS`，全仓无 U+FFFD。## 0.1.18 — 第十八轮自检：网关 403 封禁判定与护栏同口径

- **403 封禁漏判致封禁号继续试探上游（🔴 合规缺口）**：`forwardRequest` 的 403 封禁分支用英文窄正则 `/has been banned|user .*banned/i`，只认「User has been banned」/「user …banned」；`Your account is banned`、中文「账号已被封禁」/「该账号被封」、裸 `banned` 全部漏判 → passthrough 403 但 `guard.banned` 不置位，后续请求继续打上游，破坏「封禁后全路径停打」的合规护栏核心目的。而账户侧 `noteGuardFailure` 走的 `isBanned` 认 `banned|封禁|被封`，两条路径口径分裂。现网关分支改用同一个 `isBanned(status, data)`。探针：修复前 5 个封禁词形仅 1 个置 banned，修复后 5/5 置 banned；设备签名 403（bad_signature）仍不误封；404 不置封禁；封禁后第二次请求本地 403 停打、上游 hits 恒 1。
- **运行时热路径复核（无新缺口）**：refresh-lock（per-key 代数闸/较新优先/只删自己在途）、guard（滑窗/日预算/回拨 clamp/排队预算）、http（readBody 超时兜底/errorText 截断/isLoginBroken 模型级优先）、forwardRequest（hop-by-hop 头过滤/首字节自备时钟/200 信封与形状闸/SSE 折叠 chunk 序列/空闲看门狗/499 取消语义）均已硬化，本轮未发现额外可落地缺口。
- **测试/自检**：新增 round18 共 4 用例（封禁全词形/设备 403 不误封/404 不置封禁/封禁后本地停打 hits 恒 1）；`scripts/check.mjs` 纳入 round18。全量 **231/231 通过**，`CHECK PASS`，全仓无 U+FFFD。## 0.1.17 — 第十七轮自检：错误分类词表 camelCase/节流/billing 补全

- **camelCase 错误码漏判 502（🟠）**：0.1.16 的字母-only 环视对 `QuotaExceeded`/`CreditBalanceExhausted`/`BalanceExhausted`/`TooManyRequests`/`Throttling.RateQuota` 仍漏判（quota 后跟大写字母被环视拒绝，`too many requests` 需空格）。现在分类前对大小写边界插空格 `([a-z0-9])([A-Z])→$1 $2`，camelCase 与空格短语统一命中；全小写子串（accreditation/unbalanced）不受影响。探针：修复前 6 个 camelCase 词形 502，修复后全 429。
- **节流词族缺口（🟠）**：`throttling`/`RequestThrottled`/`throttle` 从未入表 → 502 指数重试。现补 `throttl` 词族 → 429。
- **billing/欠费英文缺口（🟠）**：OpenAI 真实额度码 `billing_hard_limit_reached`/`billing_not_active` 与欠费英文 `Arrearage` 漏判 502。现补 `billing`（字母-only 环视）/`arrearage` → 429。
- **account_deactivated 误归 502（🟡）**：账号级停用是不可重试错误，落 502 会指数重试。现归 403。
- **既有分类不回退**：`insufficient permissions`/`accreditation`/`unbalanced`/`context_length_exceeded` 仍 502；`quota_exceeded`/`积分不足`/`insufficient_quota`/`rate_limit` 仍 429；`invalid_token`/登录失效仍 401；封禁仍 403。
- **测试/自检**：新增 round17 共 6 用例（camelCase/节流/billing-arrearage/deactivated/子串防护不回退/端到端 QuotaExceeded 429+retry-after+退避 15s）；`scripts/check.mjs` 纳入 round17。全量 **227/227 通过**，`CHECK PASS`，全仓无 U+FFFD。## 0.1.16 — 第十六轮自检：额度错误分类词表回归修复

- **下划线额度词漏判 502（🔴，0.1.15 引入的回归）**：0.1.15 给 `credit/balance/quota` 加的 `\b` 词边界把下划线当 word 字符，`quota_exceeded`/`exceeded_quota`/`credit_exhausted`/`balance_exhausted`/`credit_balance_exhausted` 全部漏判成 502，宿主按通用错误指数重试而不走 429+retry-after。现改用字母-only 环视 `(?<![A-Za-z])…(?![A-Za-z])`：下划线/数字连接词正常命中，`accreditation`/`unbalanced` 等字母子串仍不误命中。探针：修复前 5 个下划线词形全 502，修复后全 429。
- **中文积分/额度词形缺口（🟠）**：旧表只有 `额度不足|额度已用尽`，croli 实际用「积分」——`积分不足`/`积分耗尽`/`额度耗尽`/`额度用尽`/`积分已用完` 全漏判 502。现统一 `(额度|积分)(已)?(不足|耗尽|用尽|用完)`。探针：修复前 4 词形 502，修复后 429。
- **权限错误分类保持**：`insufficient permissions` 仍 502（0.1.15 修复不回退）；`invalid_token`/登录失效仍 401；封禁仍 403；`rate_limit`/`too many requests` 仍 429。
- **SSE 时钟回拨注释纠偏（🟡）**：0.1.15 注释「回拨量不拉长 totalMs」与实现不符——重置 startedAt 实际是把总时长基准移到回拨点（避免 now-startedAt 变负后总时长闸永不触发）。注释改为如实描述，行为不变。
- **测试/自检**：新增 round16 共 7 用例（下划线词表/中文词表/子串防护/code-only 信封/会话封禁不受影响/端到端 429+retry-after+credit 文案+退避 15s/端到端积分不足）；`scripts/check.mjs` 纳入 round16。全量 **221/221 通过**，`CHECK PASS`，全仓无 U+FFFD。## 0.1.15 — 第十五轮自检：护栏记账/错误分类/目录白名单漂移修复

- **402 欠费双记失败（🔴）**：响应头阶段已按 429 记一次 `noteGuardFailure`，402 分支内又记一次，单次 402 把退避直接推到 30s（应 15s）。现删除分支内重复记账。探针：修复前 backoffMs=30000，修复后 15000。
- **200 业务信封先清退避再记失败（🟠）**：`response.ok` 即 `noteGuardSuccess` 清零退避，随后 200 额度信封记失败永远从 15s 起，连续失败退避永不翻倍。现非 SSE 200 推迟到业务信封与形状闸通过后才记成功；SSE（流已建立）仍即时记成功；形状闸 502 也记失败。探针：修复前 15000→15000，修复后 15000→30000。
- **`insufficient permissions` 误归 429 额度（🟠）**：`classifyVendorError` 裸 `insufficient` 把权限错误当额度限流，触发网关换号/重试而非搁置。现 `credit/balance/quota` 加词边界，`insufficient` 仅接 quota/balance/credit/funds 才算额度；权限错误落 502。`insufficient_quota`/`credit balance`/`余额不足`/`rate_limit` 仍 429。
- **relay 登录白名单漂移（🟠）**：`exchangeRelayKey` 要求资源含至少一个内置已知模型（`usable>0`），上游整体换代只给未知新模型时登录直接 404。现只🟡 `key + endpoint===BASE` 即可登录，已知模型数仅作排序优先级（与 0.1.14 目录保守透传同口径）。探针：修复前抛 404，修复后返回 key。
- **空目录被当成功回放 10min（🟠，O7）**：`fetchLiveModels` 返回空数组时 `catalogLock` 仍按成功回放 10min，上游恢复后用户仍拿静态兜底。现空目录清锁回放 + 写 30s 失败负缓存。探针：修复前 31s 时 hits=1 仍 fellBack，修复后 hits=2 取回恢复模型。
- **未知模型保守条目 variants 与 reasoning 矛盾（🟡）**：`liveModelEntry` 未知条目 `reasoning:false` 却带 `variants:{low,medium,high}`，诱导宿主发 `reasoning_effort` 被上游 400。现未知条目 `variants:{}`。
- **live 目录重复 id 不去重（🟡）**：上游重复 id 让宿主目录出现两份同名模型。现按 id 去重。
- **SSE 总时长到期误报空闲超时（🟡）**：总时长逼近时 race 定时器先触发，被当空闲超时文案。现 catch 与 remaining≤0 分支按 `now-startedAt>=totalMs` 判定总时长上限，文案区分「总时长上限」与「空闲超时」；时钟回拨同样重置总时长基准。
- **guard 冷却文案叠字（🟡）**：「退避冷却中中」→「退避冷却中」。
- **errorText 巨大 error 对象未截断（🟡）**：`error` 为超大对象时 `JSON.stringify` 全文拼接。现对象序列化截断到 300，最终输出 ≤400。
- **测试/自检**：新增 round15 共 12 用例；round12 三个共享 uid 测试改独立 uid（形状闸 502 现记 guard 失败，避免冷却串扰）；`scripts/check.mjs` 增 round15 回归与未知条目 variants 断言；`_internal` 暴露 `catalogFailAt`/`catalogLock` 供机制级断言。全量 **214/214 通过**，`CHECK PASS`，全仓无 U+FFFD。## 0.1.14 — 第十三轮自检：目录/刷新/错误契约对齐 + 邀请与缓存并行化

- **静态兜底目录未标 `magpie.fellBack`（🟠）**：4 条失败兜底路径交回静态表时没有 `Symbol.for("magpie.fellBack")` 标记，宿主可能把兜底表当权威目录长期缓存。现所有兜底路径均挂不可枚举 `fellBack`；401 目录失败写 30s 负缓存并抛 `signIn:"expired"`。
- **动态目录把未知新模型丢掉（🟠）**：`fetchLiveModels` 只映射内置表已知 id，上游新增模型从目录消失。现已知模型用内置规格，未知模型生成保守条目（1M/128k、text-only、tool_call+toolcall、无 reasoning/attachment），同时过滤 unusable 与空 id。
- **静态模型顶层能力字段缺失**：宿主换判定路径读顶层 `reasoning`/`attachment` 时静默关能力。现顶层与 `capabilities` 同写，`tool_call`/`toolcall` 双拼口径不变。
- **刷新瞬态错误打掉旧令牌（🟠）**：`auth.refresh` 网络抖动/5xx 直接抛错让宿主把可用凭据标过期。现瞬态返回 `undefined`（保留旧值），只有 `invalid_grant`/401/403/404/409 等终局会话失效才抛 `signIn:"expired"`。
- **`refreshLead` 固定值不符合短 TTL（J15）**：长 TTL 令牌提前 1h 刷新、短 TTL 令牌刷新过晚。现按 `min(TTL/3, 40min)` 且下限 60s 动态计算；`auth.refreshLead` 与 `loader.refreshLead` 同源。
- **`getAuth` 抛错击穿所有钩子**：额度/签到/手动操作/loader 读凭据被异常打断。现统一结构化兜底：额度/签到/操作返回 `signIn:"kept"`，loader 返回 401 Response 带 `x-magpie-sign-in`。
- **额度/签到缓存键不含网关 Key 指纹**：同 uid 换 Key 重登后回放旧 Key 的额度与签到态。现两者键为 `uid:sha256(gatewayKey)`。
- **邀请链串行多花 1 RTT**：`authUsage` 与 `doCheckin` 都先等 credits/checkin 完成再发 invite 两 GET。现三条链并行发起，续期仍经 `renewFor` 单飞；`ensureInvite` 的 `/invite/code` 与 `/invite/list` 也并行。
- **读 GET 失败推高写路径退避**：邀请 5xx/网络抖动给整个账号（含聊天）上冷却。现只读 GET 的 5xx 不再记失败，429/403/写请求仍共享护栏。
- **402 欠费按原状态码透传**：网关 402 被宿主当不可重试错误。现归一为 429 + `retry-after:60` + credit 文案，避免指数重试撞死；所有 429 出口恒带 `retry-after`（钳到 1–60）。
- **200 业务错误信封丢失文案**（`vendorErrorOf`）：分类对象没带 `message`，用户只看到「上游业务错误」占位。现分类结果统一带原文；额度/限流/会话失效分别落 429/401/403/502。
- **本地护栏 429 文案缺 creditWords**：本地限流文案不含 `credit|余额|balance`，宿主按通用重试放大。现护栏 429 文案带 creditWords 并带 retry-after。
- **设备签名 TypeError 泄漏**：非 Buffer/字符串 body（Stream）触发 Node `key.key must be of type string` 原始错误。现 bodyBytes 支持 string/Buffer/ArrayBuffer/TypedArray，其余按空流处理并生成合法签名头。
- **SSE 只有空闲上限无总时长上限**：持续 data 帧可无限占用并发槽。现加 `SSE_TOTAL_MS=600_000`，到点断流补错误帧与 `[DONE]` 并取消上游 reader；首字节头超时从 300s 收到 120s。
- **请求重写重复序列化（效率）**：`rewriteJsonBody` 无条件 stringify，`ensureStreamUsage` 与 mutator 形态不兼容。现 mutator 返回布尔变更标记，无变化直接返回原字符串（4MB 大 body 从 ~15ms 降到 ~1ms）。
- **持久化等值重写（效率）**：`writeJson` 每次成功对话写两次盘。现内容与上次相同即跳过 rename；compact JSON 保持。
- **错误页 6MB 正则阻塞事件循环 117ms**：`errorText` 先截断到 2048 再清洗，实测 <30ms。
- **测试/自检**：新增 round14 共 23 用例；补 `scripts/check.mjs` 的 `magpie.summary`/engines/顶层能力/refreshLead/round14 回归。全量 **202/202 通过**，`CHECK PASS`，全仓无 U+FFFD。

## 0.1.13 — 第十二轮自检：在途守卫删除、续期响应形状止损、ops/home 形状闸、邀请负缓存、SSE 首 chunk 续期、错误体真断上游

- **refresh-lock 旧代 finally 抹掉新代在途（🔴）**：0.1.12 较新优先路径下，更新一代覆盖 inflight 后，旧代完成的 `finally` 无条件 `inflight.delete(k)` 把新代在途抹掉 → 后来者误判无在途而双消耗一次性 token。现只删自己的在途（`inflight.get(k)?.promise === promise` 守卫）。探针：修复前 callsC=1（C 双消耗 B 代），修复后 callsC=0（C 并入 B 单飞）。
- **续期响应坏 access_token 误归 409 致双端永久掉登录（🔴）**：Clerk 续期 200 但 access_token 非 JWT/无 sub 时，`payload.sub=""` 触发 assertUidMatch 抛 409（跨账号合并语义），而一次性 refresh_token 已被消耗、新 token 无处落地，宿主持已消耗旧 token 重试 invalid_grant 永久死。现区分响应坏形状（502 upstream_error）与真跨账号（409）；坏形状时若磁盘血缘匹配（磁盘 refresh_token === 刚消耗值）尽力写回轮换后的 refresh_token（保留磁盘原 access_token，垃圾不落盘），官方客户端可自愈。
- **Clerk token 端点错误无 status/code**：裸 Error 宿主无法分类（invalid_grant 被当普通故障反复重试）。现凭据死亡（invalid_grant/invalid_client 等）归 401 signInRequired，网络错误归 503/504，其余保留上游状态码。
- **ops/home 无形状闸（🔴）**：200 垃圾体（HTML 挑战页 `{_text}`/数组/programs 或 tasks 非数组）让 findTask 抛裸 TypeError（被 trackConversation catch{} 吞掉零诊断），或假报「没有任务」→ 首聊链不置 chatDone 每次聊天重打上游。现 fetchOpsHome 形状闸（非对象/数组/`_text`/programs 非 null 非数组/tasks 非 null 非数组 → 502），findTask 用 Array.isArray 归一；保留 programs:null 合法无任务路径。
- **ensureInvite 失败无负缓存**：故障/限流期每次 usage 都重打上游（退避对 read 路径无效），与「减请求、止损」护栏漂移。现 30s 失败负缓存（回退缓存/null）；会话类 401 不进负缓存（不吞续期后的自愈重试）；doCheckin 邀请 null 安全。
- **SSE data 行首 chunk 不续期空闲预算（🔴）**：0.1.11 续期判定跑在 noteLines 之前，而 dataInProgress 由 noteLines 置位 → data 行首个 chunk 永远用上一行旧 flag（false）不续期，接近 idleMs 才到达首 chunk 的健康流被误杀。现续期判定移到 noteLines 之后并兼顾 wasData。探针：修复前 killed=true/gotTail=false，修复后健康流完整。
- **错误响应归一后上游不断开（资源泄漏，🔴）**：429/401/403/非 SSE 200 的 body 超时或读完后，tee 单分支 cancel 不停源（clone 被 text() locked 时 cancel 挂起），返回后仍持续消费上游。现统一 `discardUpstream()` abort 真实 fetch signal（undici 销毁 socket、error 两个 tee 分支）；readBody 预挂 noop catch 防 race 先结算后 text() 拒绝无人接。探针：修复前 signalAborted=false/pulls 5→10，修复后 signalAborted=true/pulls 5→5。
- **透传错误响应宿主取消断链**：finally 移除 onHostAbort 后，透传 body 下载中宿主 abort 上游不断开。现透传路径保留宿主 abort→ctrl 链接（监听 once 且按请求生命周期有界）。
- **hop-by-hop/禁改头透传误归 503**：头过滤名单缺 transfer-encoding/connection/te/trailer/upgrade/keep-alive/proxy-*，undici 抛 invalid header 被误归 503 upstream_unavailable（宿主当上游故障 failover）。现补全过滤名单；本地头非法归 400 invalid_request。
- **测试/自检**：新增 round13 共 11 用例（在途守卫删除、ops/home 五坏形状＋HTML＋良形对照、续期非 JWT/无 sub/跨账号/良形四态＋磁盘血缘、token 错误分类、邀请负缓存＋会话豁免、SSE 首 chunk、body 超时真断、401 断上游、透传取消链接、hop-by-hop＋400），总计 178/178 通过；`scripts/check.mjs` 回归扩到 round6-round13。装配/登录路 28 探针全过无新 bug。

## 0.1.12 — 第十一轮自检：inflight 较新优先、guard 时钟钳位、非 SSE body 兜底、refresh_token 定型、SWR 邀请自愈

- **refresh-lock inflight 合并绕过较新优先（🔴）**：0.1.10 的 `minExpires` 闸只挡 done 回放，在途合并直接 `return running.promise` → 持更新凭据的调用方陪旧刷新失败（invalid_grant）或拿更旧值。现在途也记 `minExpires`：传入更新时等待旧刷新落地后复核，不满足即跑自己的 fn（单在途不变式保持，同代仍合并去重）。
- **guard 远未来 lastSeenAt 永久锁死跨日预算（🔴）**：时钟前跳（或损坏存档）把 `lastSeenAt` 写成远未来后，回拨闸门 `now<lastSeenAt` 恒真 → 跨日重置永不触发，500 预算用尽后永久 429。现加载时与 cooldown 同款钳位 `lastSeenAt ≤ now+15min`，永久锁收敛为有界锁；正常回拨保护不变。
- **forwardRequest 非 SSE 200 body 无超时兜底（🔴）**：0.1.11 修了 fetchJson/requestJson，但聊天转发第三条路径 `readBody(response.clone(), {signal: hostSignal})` 超时被吞成 `{}` 后原样放行半死 body → 宿主挂死 / 慢健康 JSON 丢折叠 / 慢错误信封假成功。现共享超时 signal（可配 `bodyTimeoutMs`，默认 30s），body 挂死/读失败 → 504 upstream_timeout 并 cancel 上游；另加形状闸：要流式但缺有效 `choices`（`{}`/`{_text}`/漏判信封）→ 502，不当正文放行。
- **refresh_token 轮换坏形状静默毁掉自动续期（🔴）**：`String(data?.refresh_token ?? refreshToken)` 对 `""`/空白/对象不设防——空串让宿主 refresh 钩子返回 undefined 永久失去自愈，`"[object Object]"` 下次轮换发给上游 invalid_grant，而一次性旧 token 已被消耗不可恢复。现 `cleanRefreshToken` 定型：空/空白视同未轮换回退入参，非字符串抛有形状错误；`exchangeOAuthCode` 同口径。
- **authUsage 邀请链 SWR 缓存命中路径不自愈**：0.1.11 的 `recoveredAuth` 只在 usageCache await loader（缓存未命中）时赋值；缓存命中 / SWR lastGood 立即返回时恒 null → 邀请链仍拿过期原始 auth，401 后邀请窗口静默消失。现 `ensureInvite` 独立包 `withAccountSessionRecovery`，不依赖 per-call recoveredAuth。
- **首聊上报链无会话自愈**：loader fetch 钩子直调 `recordDailyConversation`，JWT 过期但网关 Key 有效时 /ops/home 401 不自愈 → 首聊奖励静默丢失＋每聊一次 401（checkin/usage/invite 均已自愈，唯独此链漏）。现同款包 `withAccountSessionRecovery`。
- **startLoopback listen 窗口内取消永久挂起**：`finish()` 只 settle done 不 settle ready；listen 已调用但 'listening' 未 flush 时 abort → `server.close()` 抑制事件且无 'error' → `await ready` 永挂。现 finish 对 Error 同步 reject ready（导出 API 缺陷；当前装配未传 signal，属防御性收尾）。
- **测试/自检**：新增 round12 共 13 用例（inflight 失败/更旧/同代对照/多更新调用方单飞、guard 钳位/正常对照、非 SSE 挂死 504＋形状闸 502＋健康折叠对照、refresh_token 四形状＋非字符串抛错、loopback 窗口取消、首聊自愈、SWR 邀请自愈），总计 167/167 通过；`scripts/check.mjs` 回归扩到 round6-round12。

## 0.1.11 — 第十轮自检：并发写回撕裂、fetchJson 超时/鉴权分类、大帧看门狗残留、浏览器登录无 sub

- **并发 persistDesktopAuth 撕裂 auth.json（🔴）**：`tmp` 名仅含 `process.pid`，同进程跨实例续期/闸门窗口并发写互踩同一 tmp，写入交错后 rename 把撕裂内容落到客户端 `auth.json`，且多数调用仍返回 true（探针 12 轮 9 轮坏 JSON）。现 tmp 后缀加模块级自增计数＋`Date.now()`＋`randomBytes(4)`，每次调用唯一；失败仍 rm 清理。
- **accountLabelOf 非字符串 name 短路回退链**：`md.name || md.nickname || md.username` 先取第一个 truthy 再判类型，`name:42/true/{}` 直接返回 "" 不回退。现取第一个「非空字符串」候选（标识符型 name 仍按原语义判空）。
- **fetchJson body 掐断当成功（🔴）**：0.1.10 只修了 `requestJson`，`fetchJson` 的 signal 仍只给 fetch、`readBody` 不带 signal → 200 头到达后 body 挂死/被掐断归一 {}，下游误报 404 model_not_found（导入失败文案误导）/502 形状错而非 504 超时。现 fetch 与 readBody 共用同一超时 signal，中断抛 504 upstream_timeout；`fetchCredits` 增可选 `timeoutMs` 透传。
- **200 信封鉴权文案分类漏洞（会话自愈失守）**：`fetchJson` 正则漏 `invalid_token`（token 在前），两路径中文只认「登录态」不认「登录已失效/未登录/请重新登录」→ 鉴权错误被包成 502，`isAccountSessionRejected=false` 不续期。现两处正则统一补 `invalid_token`/`invalid_api_key` 与中文登录失效措辞，与 `isLoginBroken` 白名单口径对齐。
- **单条超大 data 帧误杀健康流（看门狗残留）**：0.1.10 修了「缓冲里已完整的 >1MB 帧」，但单行跨 chunk（传输 > idleMs）或单行 >1MB 被 cap 丢掉 `data:` 前缀状态时，完整行迟迟不到齐 → 误判空闲。现维护 `dataInProgress` 标志（cap 丢弃缓冲但 sticky 保留），data 行字节持续到达即续期；keepalive 注释/非 data 行仍不续期，1MB 内存上限不变。
- **浏览器登录接受无 sub 会话 JWT（🔴）**：第九轮「无 sub 拒绝」只落在桌面导入 `importDesktopKey`，姊妹路径 `importSessionFromToken` 漏修 → 造出缺 userId 的死凭据，到期 `refreshAccount` 硬拒无法自愈。现换 Key 前先拒绝（401 session_expired），与桌面导入对齐。
- **invite test-mode 丢 url（测试保真）**：`NODE_TEST_CONTEXT` 门控只跳持久化却顺带改了返回形状（无 url）→ 额度卡邀请窗口无 display、签到文案「邀请链接：undefined」。现 test-mode 返回含 url 的同形状记录。
- **额度卡邀请链无会话自愈**：`authUsage` 的 invite 与 credits 并行、invite 用原始 auth，会话过期且无磁盘缓存时邀请窗口静默消失（`doCheckin` 0.1.8 已修同款）。现邀请链改用 credits 自愈后的凭据。
- **quota 纯日期串/字符串 epoch 口径**：`toIso` 对 `YYYY-MM-DD` 按 ECMA 规范走 UTC 午夜（+08 区偏 8h），违背「无 zone 按本地」意图；字符串 epoch `"1760000000"` 形状必抛而数字接受。现纯日期串补 `T00:00:00` 按本地零点解析，纯数字串与数字同口径。
- **测试/自检**：新增 round11 共 11 用例（并发写回/跨账号拒写、accountLabel 回退、fetchJson body 挂死 504、invalid_token/中文鉴权两路径、4MB 单帧跨 chunk 存活＋keepalive 对照、浏览器无 sub 拒绝、invite url、quota 日期/epoch），总计 154/154 通过；`scripts/check.mjs` 回归扩到 round6-round11。

## 0.1.10 — 第九轮自检：看门狗回拨/大帧、凭据轮换丢失、首聊误报、宿主 fetch 接线

- **SSE 空闲看门狗时钟回拨洞（🔴）**：`watchSseIdle` 用 `idleMs-(Date.now()-lastDataAt)` 算剩余，回拨后 lastDataAt 落在未来 → 剩余被抬高，半死流远超 idleMs 仍占并发槽。现 `now<lastDataAt` 时重置 lastDataAt=now（与全插件回拨闸门一致）。探针：回拨 -10s 修复前永不触发，修复后 327ms 精确触发。
- **看门狗 1MB 上限丢完整帧（🔴）**：`noteLines` 先清空超 1MB 的 pending 再扫描，>1MB 的完整 data 帧被整体丢弃 → 健康大帧流被误判空闲断流。现先消费完整行续期 lastDataAt，再对剩余 partial 限 1MB。
- **首聊误报零内容帧（🔴 合规）**：`trackConversation` 把 role-only/usage-only/错误帧都计为真实对话 → 误发 /ops/events＋领奖。现仅 `delta.content`/`tool_calls`/`reasoning_content`/`message.content` 非空才计；EOF 无尾换行末帧也判。
- **非对话响应合成首聊（🔴 合规）**：任意 ok 非 SSE body（GET /v1/models、embeddings）都计对话。现 fetch 钩子仅 `/chat/completions` 才跟踪，非 SSE 仅 `object==="chat.completion"` 且含真实内容才计。
- **宿主注入 options.fetch 从未接线（🔴）**：工厂收 options 却全走默认 global fetch，绕过宿主网络栈/代理。现 `hostFetch` 统一传入 forwardRequest/fetchLiveModels/fetchCredits/exchangeRelayKey/importDesktopKey/checkinToday/ensureInvite/recordDailyConversation/refreshAccount/OAuth；未注入时留 undefined 让默认参数调用时解析全局 fetch。
- **GET/HEAD Request 空 body → 503**：无 body 的 GET/HEAD Request `clone().text()` 给 ""，原样传 fetch 被 undici/Bun 拒。现空串 body 归一 undefined。
- **refresh-lock clear 复活已作废凭据（🔴）**：`clear()` 发生在在途刷新期间时，旧 fn 成功后无条件写回 done，60s 内回放已作废 refresh_token → 持续 401。现 per-key 代数闸（与 usage-cache 同款）。
- **refresh-lock 60s 回放绕过较新优先**：内层 done 回放只校验 expires>now，不与传入 auth.expires 比较 → 新导入凭据被旧值覆盖。现 run 增 `minExpires`，缓存更旧则不回放。
- **导入 +24h 兜底丢弃新轮换凭据（🔴）**：无真实 exp 时臆造 +24h，C5 把刚轮换的真实 TTL 新凭据判「更旧」而丢弃。现兜底改 0（未知过期，宿主按 refreshLead 尽快续期）。
- **先轮换再验身份丢 token（🔴）**：`refreshAccount` 先消耗一次性 refresh_token 再 assertUidMatch，缺 userId 时新 token 无处落地双端掉登录。现轮换前先验 expectedUid；导入拒绝无 sub 的 JWT。
- **账户接口 body 掐断当成功（🔴）**：`requestJson` 的 readBody 不带 fetch signal，body 被超时掐断归一 {} → 假签到/假「没有任务」。现 fetch 与 readBody 共用超时 signal，中断抛 504；checkinToday 去掉 `creditsAwarded ?? 0`，缺失必抛 502。
- **裸 401 不自愈**：账户接口空 body 401 默认 upstream_error，isAccountSessionRejected=false。现与 fetchJson 对齐默认 sessionExpired。
- **guard 损坏存档绕过日预算/吞退避（🔴）**：PERSISTED 加载无类型校验，`dayCount:"abc"` 字符串拼接永久绕过 500 预算、`backoffMs:"abc"` 退避 NaN 被吞、`banned:"false"` 误封。现逐字段定型（数值 finite+非负、布尔严格 true、日键形状校验）。
- **首聊 claimed 坏 credits → null**：`rewardOf` 无 finite 校验，`credits:"abc"` → credit=NaN 序列化 null。现 finite+非负归 0；`taskDone`/`rewardOf` 对非数组 milestones 归一数组，不再抛裸 TypeError。
- **OAuth loopback 畸形请求崩宿主（🔴）**：`new URL(req.url)` 在 request 监听器内同步抛（如 `//[`）→ uncaughtException。现 try/catch 回 400＋destroy。`close()` 不 settle done/不清定时器/不摘 abort 监听器 → 放弃登录后 wait() 永 pend。现 close() 走 finish 收尾。
- **折叠分支 choice index 硬编码 0**：n>1 时多 choice 内容合并、finish_reason 互相覆盖。现按 `choice.index ?? i` 写帧，并保留 reasoning_content。
- **测试/自检**：新增 round10 共 19 用例（看门狗回拨/对照、refresh-lock clear/minExpires、guard 损坏定型、reward 有限、options.fetch 接线、GET 空 body、零内容/真实内容/非对话首聊、大帧流、先验身份、裸 401、loopback 畸形/close），总计 143/143 通过；`scripts/check.mjs` 回归扩到 round6-round10。

## 0.1.9 — 第八轮自检：跨账号写回防护、取消信号补齐、额度 SWR 真实现

- **跨账号覆盖本机登录态（🔴）**：`refreshAccount` 续期 A 账号时无条件写第一个存在的本机 `auth.json`，会把 B 账号会话静默替换。`persistDesktopAuth` 新增 `expectedUid`，写回前校验磁盘 `access_token` 的 `sub`，不符返回 false 不写；同账号仍正常轮换并保留其它字段。
- **Request 形态取消仍上报首聊**：`trackConversation` 只读 `init?.signal`，宿主把 signal 挂在 `Request` 上时取消后仍合成首聊。现按 `forwardRequest` 同款归一化 `init?.signal ?? request.signal`。
- **C4 空闲超时误报网络中断**：timer 拒绝与真实 read 拒绝共用 catch，统一走网络文案。现 timer 用专属哨兵分流：真空闲→「空闲超时」，read 拒绝→「网络中断」，code/status 仍 `stream_idle_timeout`/504。
- **只读成功清掉写路径退避**：`accountRequest` 任何 GET 成功都 `noteGuardSuccess`，签到自身 GET→POST 链可立即穿透 429/503 冷却。现仅非 GET 成功清退避。
- **首聊回拨重复上报**：仅 `chatDay===today` 去重，时钟回拨跨日再恢复会重复完整上报链。现 `chatDone && chatDay>=today` 保留已完成日，完成链推进 `lastSeenAt` 高水位，正向跨日正常放行。
- **usage-cache 同步异常粘住 + SWR 名不副实**：同步 throw 在登记 pending 前 settle，后续读取永远复用已拒 promise；有旧值仍等待刷新，慢刷新返回 504。现先登记 pending 再微任务调用 loader，有 lastGood 立即返回并后台单飞刷新，仅无旧值有界等待，计时器 finally 清理。
- **测试/文档/自检**：修复 guard 滑窗用例假绿（未触发第 21 次拒绝）；README 选项默认值与代码对齐（autoCheckin/invite 默认关）；`scripts/check.mjs` 文本正则 invariant 改为运行真实行为回归（round6-round9），hygiene 按交付面扫描并新增 U+FFFD 检测。新增 round9 14 用例，总计 124/124 通过。

## 0.1.8 — 第七轮自检：时钟回拨横切、凭据损坏风暴、首聊误报回归

- **时钟回拨横切**：guard 冷却/滑窗/日预算/首聊、refresh-lock 回放、usage-cache、recentRenewals/catalogFailAt 全加 `now >= at` 闸门，未来时间戳视同过期。冷却一次性 clamp 写回（逐次重算 min 会永续锁 15min）；新 guard 立即初始化 dayKey（否则并发取号第二次误判跨日清零预算，实测 dayCount 1≠2）。
- **凭据损坏 spawn 风暴**：损坏凭据进负缓存，杜绝每请求同步 spawn powershell（实测 164-200ms/次）；refresh:true / resetDeviceIdentityCache 为立即恢复出口，负缓存同样防回拨永锁。
- **首聊误报回归**：trackConversation 仅钩 ok 响应，仅真实非错误 data 帧/非 SSE body 计入内容；零内容失败流不再合成首聊事件，宿主取消与无 reader 均不上报。
- **usage-cache 闪烁/丢更新**：failTtl 内有 lastGood 就回退旧余额不抛错；per-key 代数阻断 clear 后旧 load 覆盖新值；pending 单飞不被超时清除。
- **其他**：withAccountSessionRecovery 按 expires 较新优先合并（C5）；recordDailyConversation 并发同日合并单链、上报分支写 chatDay/chatDone；stream_options 数组归一；model 剥前缀空串不写回；invite 测试进程不写缓存；errorText 解 OpenAI 信封；oauth expiresIn 上限与 error 分支 state；desktop-import 数组守卫、store 文件名消毒与原子写；readBody 30s+signal；errorText/请求体/凭据过期上限等横切硬化。
- **测试增强**：新增 round7/round8 共 20 用例，总计 110/110 通过；自检脚本加 14 条静态不变量；修复 round6 harness 把 `option(PROVIDER, key)` 误写成 `option(key, fallback)` 导致 autoCheckin 用例空转的假绿。

## 0.1.7 — 第六轮自检：oauth error 分支 state 绕过 + quota 契约洞 + 取消语义回退修复

- **oauth error 回调绕过 state**：本机任意进程无 state 发 `/callback?error=…` 即可中止进行中的登录，error_description 无长度限制反射进宿主文案。现 error 分支先验 state（不匹配 400 续等），description 截 200 字符。
- **quota 逐项有限校验**：amount/limit 仅一项 isFinite 即放行，NaN 兄弟漏进窗口变 JSON null；单项 amount 造 limit 0 矛盾窗口；runsOut 未校验。现逐项 isFinite 抛 QuotaShapeError、amount 必须与 limit 成对、按字段赋值（limit 单项不再伪造 amount 0）。
- **流阶段宿主 abort 不断上游**（0.1.5 引入的取消语义回退）：onHostAbort 监听在响应头到达即移除，持续 data 帧时看门狗永不查 aborted。现看门狗自挂 abort 监听到流终结：安静 close + reader.cancel 真断上游。
- **非 SSE body 挂死永 pending**：headTimer 只罩首字节，错误分支/JSON 200 的 readBody 无超时。readBody 加 30s 兜底（超时归一 {} 交形状校验）+ signal 感知（abort 抛 reason 走 499）。
- **排队 sleep 不响应取消且照扣预算**：takeChatSlot 接收 signal，sleep 竞态 abort → 立即 499，不扣日预算/滑窗；排队预算改累计 ≤5s（旧 attempt≤3 可叠 ~15s）。
- **失败响应也触发首聊上报**：trackConversation 只钩 ok 响应；宿主 cancel 时停读 clone 并 cancel（tee 双分支 cancel 真断上游），取消不上报。
- 顺手：store.fileOf 消毒 prefix/tag 防 ../ 逃逸。
- 测试 81 → 90（round6 九用例：error 无/错 state 续等、截断、quota 契约、tag 消毒、累计预算、readBody 挂死、sleep 取消 499 不扣预算、502 不钩、流 abort 真断+不上报）。

## 0.1.6 — 第五轮自检：6 真 bug 修复 + 看门狗硬化

- **D1/D2 oauth 放弃流程崩溃**：登录被放弃（宿主不调 wait）时超时 reject 无 handler → unhandledRejection 崩进程；listen 失败不清定时器/不关 server。现 `done.catch(()=>{})` 兜底（wait 仍向真实调用者抛错）、listen 失败 finish+close、timer unref、finish 内 removeEventListener、预取消 signal 直接 throw 不起 listen。
- **B1 坏 resetsAt 杀整卡**：`trial.nextResetAt` 巨数/NaN/Infinity 使 toISOString 抛 RangeError，整张额度卡全丢。toIso 数字分支加 finite/范围/≤0 守卫；authUsage _trial 窗口构造包 try/catch，坏窗口只丢自己。
- **C1 护栏取号竞态**：检查与改写隔 await，并发同读同睡同醒（实测窗口 21/20、日预算 501/500、间隔 0ms）。改循环复检：睡醒重算三上限，最后一轮检查→改写同步，并发按微任务顺序被最小间隔推开。
- **B2 上游 200 body=null**：readBody 原样透传 null → 下游 TypeError 无形状。非对象解析结果归一 `{_text}`。
- **H1 已消费 Request**：`request.clone().text()` 在 try 外裸 reject "unusable"。包 try/catch → 可读 400。
- **J13 测试时区炸弹**：guard.test 用 UTC 日期当 chatDay，UTC+8 凌晨必挂。改 `localDayKey()`。
- 顺手：C2 refresh-lock 回放加过期校验；A1 run() 内顺带 sweep、replayMs=0 不存条目；G1-G3 显示名挡 null/对象 name、maskPhone 剥 86；看门狗 closed 标志防 cancel 竞态、pending 1MB 上限、网络错误与空闲文案区分。
- 审计误报剔除：store.writeJson 本就原子（tmp+rename）、oauth port 0/state/PKCE/expires_in 均正确——源码复核后不修。
- 测试 71 → 81（round5 十用例）。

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
