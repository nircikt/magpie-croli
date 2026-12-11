## 0.1.47
- **删除两个零引用冗余文件**（先取证再删，零覆盖损失，行为零变化）：
  - `assets/croli-mark.png`（17856 B）：全仓 `*.mjs` **零引用**。卡片图标自 0.1.24 起就是 `package.json` 的 `magpie.icon` PNG data URI（23830 B），该文件只是原图存档。删后 **icon 的单一来源就是 `package.json`**，不再有一份不被读取的二进制副本。
  - `registry-entry.json`（428 B）：全仓 `*.mjs` **零引用**；内容是 `package`/`name`/`providers`/`summary` 的副本，与 `package.json` 的 `magpie` 字段重复。技能契约明确「`registry-entry.json` **非 magpie 官方契约**，只用于社区 registry 投稿」。
- **删前取证（三重）**：① 插件全仓 `*.mjs` grep `assets|croli-mark|registry-entry` → **0 命中**；② `magpie.com`（1899037 B）ASCII 扫描 → `registry-entry` **0 次**；③ **`magpie.exe`（114865664 B）分块字节扫描 → `registry-entry` / `croli-mark` / `assets/croli` 各 0 次**。确认宿主不读这两个文件。
- 体积：仓库 **594673 → 576389 B**（省 18284 B）；`package.json` 的 icon 占该文件 93.3%（23830 / 25528 B）这一事实同时记录在案——若日后要再瘦 manifest，换更小的 PNG/SVG 可省 ~20 KB，本轮未动（属图标清晰度取舍）。
- **未删的项与理由**（同轮量过，交用户定夺后保留）：`src/checkin.mjs`（58 行，生产引用 0，但 5 个测试文件引用它，其中 round35 同时是 numeric 闸门回归载体 → 删它会掉覆盖）；CHANGELOG 0.1.0–0.1.39 段（25 段 76447 B = 总量 83.5%，属审计轨迹）；`tests/` 55 文件 274141 B（348 个回归的载体）。
- 回归 round47（4 用例）：两文件不得回到仓库、删原图后 icon 仍是合法 PNG data URI（magic 8 字节 + 体积区间 + 长度不得被截断）、全仓代码不得再引用被删路径（只扫代码行）、入口契约与显示名单一来源不受影响（仍只导出 `CroliPlusPlugin` 与 `_internal`、`magpie.name=croli`、provider id 不动、summary 仍在 package.json）。
- 全量 **352/352**、CHECK PASS（**56 文件**动态发现）。
