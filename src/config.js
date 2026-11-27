// 全局约定：目录、设备标识、常量。
//
// 设计前提（这是整个项目存在的理由）：
//   手机 24 小时在线，电脑会关机 —— 两端不能直连，中间必须有一个
//   永远在线的交接点。这里用 GitHub 私有仓库当那个点：
//   谁在线谁写，另一个人开机再读，不需要双方同时开机。
//
// 另一条硬约束：两端绝不能修改同一个文件。
//   所以每个"投递箱"都是一条全新路径（含唯一 id），
//   两台设备各写各的目录，git 永远不需要合并内容，也就永远不会冲突。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 中转仓库里的数据目录名（仓库根下）。 */
export const DATA_DIR = 'boxes';

/** 本机私有状态目录，绝不进 git（每台设备各自一份）。 */
export const LOCAL_DIR = '.relay-local';

/** 单个文件的大小上限：GitHub 单文件硬上限 100MB，留出余量。 */
export const MAX_FILE_BYTES = 95 * 1024 * 1024;

/** 超过这个大小给个提醒（推起来慢，但能推）。 */
export const WARN_FILE_BYTES = 40 * 1024 * 1024;

/** 包里最多带多少个文件（防止一次塞进一个目录）。 */
export const MAX_FILES_PER_BOX = 200;

/** 状态文件里保留多少条已读记录，防止无限增长。 */
export const MAX_SEEN_ENTRIES = 2000;

/**
 * 默认中转仓库：只从环境变量读（RELAY_REMOTE）。
 *
 * 刻意**不内置任何仓库地址** —— 每个用户的中转仓库是他自己的私有仓库，
 * 把作者的地址写进代码里，会让别人 clone 完直接往作者的仓库推。
 * 没配就必须显式给（relay init --remote <url> 或 export RELAY_REMOTE=...）。
 */
export const DEFAULT_REMOTE = process.env.RELAY_REMOTE || '';

/** 跨设备统一的时间格式，避免本地时区把两端的排序搞乱。 */
export function stamp(date = new Date()) {
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return (
    `${date.getUTCFullYear()}${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}` +
    `-${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}`
  );
}

/** 生成一个短随机后缀，保证同一秒内投递多次也不会撞名。 */
export function shortId() {
  return Math.random().toString(36).slice(2, 8);
}

/**
 * 文件名的可移植化：GitHub 上大小写敏感，Windows 上不敏感，
 * 中文名在 Windows 控制台容易乱码。这里保留可读性，只做最小清洗。
 */
export function safeName(name) {
  return String(name)
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '_')
    .slice(0, 120) || 'unnamed';
}

/**
 * 设备标识。同一台设备必须稳定（否则会把自己的包当成别人的），
 * 所以落盘保存，而不是每次随机生成。
 */
export function deviceId(dir) {
  const file = path.join(dir, LOCAL_DIR, 'device.json');
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (j && j.id) return j;
  } catch { /* 没有就建一个 */ }
  const id = {
    id: `${os.hostname().replace(/[^a-zA-Z0-9-]/g, '').toLowerCase() || 'device'}-${shortId()}`,
    name: os.hostname(),
    platform: process.platform,
    createdAt: new Date().toISOString()
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(id, null, 2));
  return id;
}

/**
 * 只**读**设备身份，没有就返回 null —— 绝不建、绝不写。
 *
 * 给只读命令（doctor / status）用。doctor 是"看看哪儿坏了"的诊断命令，
 * 它不该为了打印一行设备名就往用户目录里塞一个 .relay-local/device.json：
 * 那个文件是"这里是中转站"的证据之一，诊断命令顺手造出证据，等于
 * 把一个普通项目伪装成中转站，之后 send 的闸门就放行了。
 */
export function peekDevice(dir) {
  const file = path.join(dir, LOCAL_DIR, 'device.json');
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return j && j.id ? j : null;
  } catch {
    return null;
  }
}

/**
 * 解析中转仓库所在目录。
 * 优先级：--dir > RELAY_DIR 环境变量 > 当前目录向上找 .git > 工作区默认位置。
 */
export function resolveRelayDir(explicit) {
  if (explicit && explicit !== true) return path.resolve(String(explicit));
  if (process.env.RELAY_DIR) return path.resolve(process.env.RELAY_DIR);

  // 从当前目录往上找，看有没有已经是中转仓库的目录
  let cur = process.cwd();
  for (let i = 0; i < 8; i++) {
    if (looksLikeRelay(cur)) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  // 默认落点：~/.relay（手机、电脑一致，不污染任何工作区）
  return path.join(os.homedir(), '.relay');
}

/**
 * 这个目录看起来是不是一个中转仓库。
 *
 * 判据要三样同时成立：`.git` + `boxes/` + `.relay-local/device.json`。
 *
 * 早期版本只认 `package.json`，结果在项目自己目录里跑 init 时，
 * 会把**代码仓库**当成数据仓库接手 —— 代码仓库里塞进 boxes/ 和投递包。
 * 教训：判断"这是不是中转站"不能靠"它像个仓库"，要有中转站自己留下的记号。
 *
 * 为什么还要 `boxes/` 这一条（少了它闸门能被自己骗开）：
 * `deviceId()` 有副作用，会写 `.relay-local/device.json`。于是任何**先碰了
 * deviceId() 又失败了**的命令，都会在那个目录里留下一份"这是中转站"的假证据：
 *   - 在普通项目里跑 `relay clean` / `relay doctor`（都会走 ctx() → deviceId()）
 *   - 在普通项目里跑 `relay init`，被"看起来是代码仓库"挡下（device.json 已写下）
 * 之后用户再跑 send，闸门看到 device.json 就放行 —— 用户的代码照样被提交推走。
 * 这就是「问一句就自己把条件满足了」。
 *
 * `boxes/` 只有 initRelay 真正走到建仓那一步才会 mkdir，上面三条失败路径都
 * 到不了那里，所以它不能靠"顺手调用"造出来。拿它当必要条件，闸门才关得住。
 * （老中转站也都有 boxes/：initRelay 一直无条件建它。）
 */
export function looksLikeRelay(dir) {
  return (
    fs.existsSync(path.join(dir, '.git')) &&
    fs.existsSync(path.join(dir, DATA_DIR)) &&
    fs.existsSync(path.join(dir, LOCAL_DIR, 'device.json'))
  );
}

/**
 * 这个目录**将来**能不能当中转站 —— 纯只读，不产生任何副作用。
 *
 * 为什么还要一个"将来时"版本：looksLikeRelay 要求 device.json 已经存在，
 * 而 deviceId() 写文件正好会造出 device.json。于是"先问一句再判断"这个
 * 顺序会自己把条件满足掉，闸门形同虚设（真实事故：在别人项目里跑 send，
 * 判定通过 → 跳过 init → commitAll 把用户的未提交改动 add -A 提交并推到
 * 该项目自己的 origin）。所以闸门必须用一个**不读 device.json、也不写它**的判据。
 *
 * 返回三态：
 *   'relay'    已经是中转站（有 .git + device.json）—— 直接用
 *   'vacant'   空的/不存在的目录，或只有 boxes/ 这类我们自己的目录 —— 可以自动 init
 *   'occupied' 已经是一个 git 仓库但不像中转站（大概率是别人的项目）—— 必须拒绝
 */
export function relayDirKind(dir) {
  if (!fs.existsSync(dir)) return 'vacant';
  if (looksLikeRelay(dir)) return 'relay';

  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    // 读不动就别猜，交给调用方报错
    return 'occupied';
  }

  if (fs.existsSync(path.join(dir, '.git'))) return 'occupied';

  // 没有 .git：只有"我们自己会放的东西"才算空
  const allowed = new Set([DATA_DIR, LOCAL_DIR, '.relay-staging', 'inbox']);
  const others = names.filter((n) => !allowed.has(n));
  return others.length ? 'occupied' : 'vacant';
}
