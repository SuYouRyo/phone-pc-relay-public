# 变更记录

## 0.1.0 — 2026-11-04

第一个能用的版本。手机 ↔ 电脑 通过一个 GitHub 私有仓库互传文件。

### 打通了什么

- `relay init / send / pull / ls / status / doctor / clean / watch / login` 九个命令
- 手机端真实发包 → GitHub 私有中转仓 → 另一台设备拉到本地 inbox，双向都验证过
- 17 条端到端测试（真实 bare 仓库，不 mock git），连跑 6 次稳定

### 开发中发现并修掉的真问题

这些不是设计阶段想出来的，都是跑的时候撞出来的：

1. **两端 init 各写一份 README → add/add 冲突**
   正是本项目号称"永不冲突"最不该发生的地方。根因：README 里写了设备 ID，
   两台设备内容不同。修法：种子文件内容不含任何设备信息；
   第二台设备 init 时直接接管远端历史，不自己造提交。

2. **`.relay-staging` 没被 gitignore**
   正在装配的半成品包会被提交，另一端可能正好拉到半个包。

3. **rebase 时报 `Committer identity unknown`**
   只给 `commit` 传 `-c user.name` 不够——rebase 重放提交时用的是配置里的身份。

4. **自己发的包被自己的 `pull` 收回 inbox**
   手机发个文件，下次 pull 又搬回自己这儿，白占空间还看着像别人发的。

5. **`status` 的"落后几个提交"永远是 0**
   因为没 fetch，看的是本机上次的远端位置，会给人"已经同步好了"的错觉。

6. **`status` 报"还有 1 个没取"，其实是自己刚发的**
   "没取"只该算别人发的。

7. **代码仓库被误当成中转站（真实事故）**
   判据用了 `package.json`，结果在项目目录跑 init 时把代码仓库接管了；
   更糟的是旧版会 `set-url` 覆盖已有 origin，一次 send 就把代码历史推到数据仓库。
   修法：判据只认 `.relay-local/device.json`；已有远端指向别处时**一律拒绝**。

8. **测试断言过强导致偶发失败**
   `ahead === 0` 不成立（init 自己会留一个初始提交）。断言只该盯方向没算反。

### 已知限制

- 单文件 ~95MB（GitHub 上限）
- 一次最多 200 个文件
- 仓库会随使用变大，用 `relay clean --days N` 清理

---

## 0.1.1 — 2026-11-08

修 7 个已定位的 bug。这一轮的共同点是：**工具以前会动不该动的东西**
（别人的代码仓库、别人的包、半截的包），以及**判定时机造成的自证**。

### 修了什么

1. **`send` 会在普通项目里提交并推走用户的代码（最严重）**
   旧判据是"这是不是 git 仓库"，于是在任何项目目录跑 `relay send`，
   闸门都放行，接着 `git add -A` 把用户所有未提交改动提交、推到该项目自己的 origin。
   正确判据是"这是不是中转站"（`.git` + `.relay-local/device.json`）。
   这里还有个顺序陷阱：`deviceId()` 本身有副作用会写 `device.json`，
   而"是不是中转站"的判据正是那个文件存在——先问设备，等于先给自己造证据。
   修法：新增只读的 `relayDirKind(dir)` 三态（relay / vacant / occupied），
   判断在所有 `deviceId()` 调用之前；`occupied` 时直接报错退出，**绝不 init、绝不 commit**。

2. **`clean` 的"只删本地，下次 pull 会回来"是假的，还会删别人的包**
   实测：A 发 3 包 → B pull → B `clean --push` → 远端 A 的 3 包全没了。
   三重原因：`commitAll` 的 `git add -A` 把删除也提交推上去了；
   删的时候不分是谁发的；`state.seen` 还留着记录，所以远端真没了也补不回来。
   修法：只删 `manifest.from.id === 本站` 的包，别人的包数出来并 warn 跳过；
   `--push` 只 add 被删的那几个 boxes 路径；删完从 `state.seen` 里移除箱名。

3. **半截包被 `git add -A` 一起推走**
   `boxes/` 下只有 `files/` 没有 `manifest.json` 的目录（手拷的、装配中断的）会被提交推送，
   另一头 pull 到坏包。修法：`stagingPaths(dir)` 扫出缺 manifest 或
   manifest 文件数与实际不符的箱，用 `:(exclude,literal)` pathspec 排除并逐条 warn；
   两处 add 共用同一个函数。

4. **第二台设备 init 用 `fetch --depth 1`，`.git/shallow` 永久留着**
   浅仓库让 `git log` / `rev-list --count` 失真（`status` 的领先/落后会变假），
   而且 `--depth` 一旦写进去清不掉（unshallow 等于重拉全历史）。修法：普通 `fetch origin main`。

5. **adopt 与新建两条路行为不一致**
   新建路 `git add -A` 全仓提交，接管路一个提交都不做——连刚补下去的种子文件也不提交，
   于是 `.gitattributes` 永远进不了仓库，别的设备永远拿不到。
   修法：两条路都只 add 种子文件（`.gitignore` / `.gitattributes` / `README.md` / `boxes/.gitkeep`），
   再按 `git diff --cached --quiet` 决定要不要 commit。

6. **缺 `.gitattributes` → `core.autocrlf=true` 的机器上 sha256 校验必失败**
   系统级 `core.autocrlf=true` 会把文本文件转成 CRLF，字节变了，另一端校验必然报
   `校验不通过（内容被改过）`。测试里的表现是 16/17，唯一失败是含中文名和二进制那条。
   修法：种子文件加 `.gitattributes`，核心是 `* -text`（禁止一切换行转换），
   外加常见二进制扩展名。这条一落地测试就 17/17。

7. **五处边角**
   - `ls --limit` 不带值时 `Number(true)` 得 1，只显示一个包 → 视为"不限"。
   - `expandPaths` 遇符号链接环硬崩 ELOOP → realpath 去重防环 + stat 失败 warn 跳过。
   - `MAX_SEEN_ENTRIES = 2000` 在两处硬编码 → 统一 import。
   - `clean --days 999` 方向易误读（以为是"保留 999 天"）→ help 写明"删掉超过 N 天的"。
   - `clean` 失败提示让用户跑 `relay clean --days 0 --push`，而 `--days <= 0` 是明确拒绝的 → 改成 `relay push-only`。

### 测试

- 从 17 条加到 22 条，全过。
- 新增的五条打的是 CLI 层的真实场景，不是单元测试：
  1. 在正常项目里误跑 send —— 必须报错，且不产生任何提交、不动 origin
  2. clean 之后又 send —— 别人发的包不能在远端消失
  3. 手动塞一个半截包（只有 `files/` 没 `manifest.json`）—— 不能被推出去
  4. 先跑 clean/doctor/失败的 init，再 send —— 假的中转站记号不能自己长出来
  5. 正常 init 出来的中转站仍被认出来 —— 闸门别关太死
- 另外在临时目录手工跑了一遍：A 建站 → send 一个中文名文件 + 一个二进制 →
  B 另建一站接管 → pull，两侧 sha256 完全一致（`* -text` 生效，零字节转换）。

### 第十个问题：闸门能被自己骗开（收紧①时发现的）

① 的第一版修法是"用 `relayDirKind()` 替代 `!isGitRepo()`，判定放在 `deviceId()` 之前"。
这是对的，但还不够 —— 还有**别的命令**会先碰 `deviceId()`：

- `relay clean`：第一行就是 `ctx()` → `deviceId()` → 写出 `.relay-local/device.json`
- `relay doctor`：同上（诊断命令竟然会改变被诊断的对象）
- `relay init`：`ctx()` 先写 device.json，然后才被"看起来是代码仓库"挡下

三次都会在**普通项目**里留下一份 `device.json`，而闸门过去正是拿它当
"这里是中转站"的证据。于是：项目里跑一次 `relay clean` → 再 `relay send`
→ 闸门看到 device.json 放行 → 用户的未提交改动照样被提交、推到项目自己的 origin。

根因是「判据依赖的记号，会被用来判定的那个函数自己写出来」—— 问一句就把条件满足了。

修法两层：

1. `looksLikeRelay()` 的判据从 `.git + device.json` 收紧成 `.git + boxes/ + device.json`。
   `boxes/` 只有 initRelay 真正走到建仓那一步才 mkdir，上面三条失败路径都到不了那里，
   造不出来。（老中转站也都有 boxes/：initRelay 一直无条件建它。）
2. 只读命令不再落盘：`src/config.js` 新增 `peekDevice(dir)`，只读、没有就返回 null；
   `doctor` 改用它，`cmdInit` 改成 initRelay 成功之后才调 `deviceId(dir)`，
   `cmdClean` 改成先过闸门再取设备身份。`bin/relay.js` 的 `ctx()`
   （`{dir, device: deviceId(dir)}` 二合一）删除，只剩不碰磁盘的 `dirCtx()`。

实测复现与验证：造一个有 origin、有未提交 `src/wip.js` 的普通项目，
依次跑 `clean` → `doctor` → `init`（被拒）→ `send`，四个命令之后
`.relay-local/device.json` 始终 ABSENT，`HEAD` 不变、origin 不变、工作区原样。

### 已知限制（未变）

- 单文件 ~95MB（GitHub 上限）
- 一次最多 200 个文件
- 只做本地 commit，**这一轮没有推远端**（本机没有 GitHub 凭据）

## 0.1.2 — 2026-11-28

发布公开版。这一轮没有新增功能，只做三件事：把两条并行的修复线合起来、**收掉硬编码的个人痕迹**、补上公开仓该有的门面。

### 1. 合并两条历史线（这是这次最实质的改动）

0.1.1 之后，同一份代码在两处各自修过不同的东西，谁也包含不了谁：

- **远端主线**修了 `expandPaths` 的稳健性：`realpath` 去重防符号链接环（`~/proj/loop -> ~/proj` 会让 `send` 撞 ELOOP 硬崩）、`statSync({throwIfNoEntry:false})` 让「遍历途中被删/没权限」跳过并 warn 而不是整次投递失败、非普通文件（FIFO/socket）跳过并说明。
- **另一条线**重写了 `boxProblem` 的判据：只数 `files/` 顶层会把保层级的箱（40 个文件在子目录里）数成 1 个，于是永远报「manifest 记 40 个，实际只有 1 个」；手机端装配时把 `manifest.json` 自复制进 `files/`，于是每箱都多一个、全部报数量不符。新判据改成**递归列相对路径 + 认出逐字节相同的自复制副本 + 只把「缺」当坏**（多给的文件会被另一端原样收下，不丢东西）。

这次以远端为基线，把后者的 `boxProblem` 与 4 条新回归用例（⑥保层级 ⑦自复制 ⑧真半截 ⑨箱内 .log）合进来。
**测试从 22 条变 26 条，全绿。**

### 2. 去掉硬编码的仓库地址与个人路径

`src/config.js` 的 `DEFAULT_REMOTE` 原来写死了一个具体账号的私有中转仓地址。这带来两个问题：

1. 别人 clone 下来直接 `relay init`，会往**作者的**仓库推；
2. 公开仓库里永久可见作者账号。

改为只从 `process.env.RELAY_REMOTE` 读，**不内置任何地址**。没配就明确报错并给出两种配法（`--remote <url>` 或 `export RELAY_REMOTE=<url>`），不再靠一个「默认值」把人引到错的地方。同时 README 与两份上线清单里的本机绝对路径、Windows 用户名、账号名一并换成占位符。

### 3. 公开仓门面

- 新增 `TECH-NOTES.md`：这份代码的设计取舍、每个数字的来源、以及「同一时刻两边各发一个为什么不冲突」的完整推演。
- README 补了安装前置（`--remote` 必填）与测试跑法。

### 已知限制（未变）

- 单文件 ~95MB（GitHub 上限）、一次最多 200 个文件。
- 没有后台服务：`pull` 要自己跑，或 `relay watch` 常驻轮询。
- 冲突是**靠结构避免**的，不是靠合并算法。两端如果非要改同一个箱，git 仍会报冲突——这个项目不解决那种用法。
