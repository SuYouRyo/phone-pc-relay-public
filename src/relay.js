// 仓库（relay）的建立、同步与健康检查。
//
// 同步只有两个动作，两端完全对称：
//   push： 先把本地待发的箱写进 working tree → commit → pull --rebase → push
//   pull：  fetch → 快进合并 → 把别人的箱落到 inbox
//
// 为什么用 rebase 而不是 merge：两端只追加新目录，历史天然是线性的，
// rebase 不会产生无意义的合并提交，日志读起来就是"谁在什么时候发了什么"。
// 冲突在这种模型下不该出现；真出现了也一定要响亮地报错，绝不静默吞掉。

import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, LOCAL_DIR, DEFAULT_REMOTE, MAX_SEEN_ENTRIES, looksLikeRelay } from './config.js';
import { git, gitStrict, isGitRepo, remoteUrl, explain } from './git.js';
import { listBoxes, materializeBox, loadState, saveState } from './box.js';

/**
 * src 层自己的告警输出。
 * bin/relay.js 有一套带颜色的 warn，但这里不能依赖它（src 是库，
 * 也可能被测试直接导入），所以只往 stderr 写一行朴素文本。
 * 走 stderr 是因为这些是"你该知道但没挡住流程"的事，
 * 不该混进 stdout 的数据里。
 */
function warn(message) {
  process.stderr.write(`! ${message}\n`);
}

const GITIGNORE = [
  '# 每台设备自己的状态，绝不进仓库（同步过去会互相覆盖）',
  `${LOCAL_DIR}/`,
  '# 正在装配、还没装好的箱子。绝不能进仓库 ——',
  '# 另一端可能正好在这一刻 pull 到它，拿到一个只有一半文件的包。',
  '.relay-staging/',
  'inbox/',
  '.DS_Store',
  'Thumbs.db',
  '# 本地日志不进仓库。',
  '# ⚠️ 但 `boxes/` 里是**别人发来的原件**，必须原样保留 —— 2026-11-10 真事故：',
  '#   一条裸 `*.log` 把回执箱里的实测日志一起吃掉了，本地看着齐全，远端却成半截箱',
  '#   （manifest 记 3 个文件、实际只推到 2 个），事后只能撤回重发。',
  '#   所以紧跟一条 `!boxes/**` 把箱子里的文件兜回来。',
  '#   （实测：`.relay-local/` 那类被目录级排除的路径，里面的 negate 不生效，安全。）',
  '*.log',
  '!boxes/**',
  ''
].join('\n');

/**
 * 中转站根目录的几个固定文件。
 *
 * ⚠️ 这些内容必须**在所有设备上逐字节相同**。
 * 早期版本把设备 ID 写进了 README，结果第二台设备 init 时
 * 两边都新建了同名的 README，git 报 add/add 冲突 —— 而这正是
 * 整个方案号称"永不冲突"最不该出现的地方。
 * 教训：凡是被两端都写一次的种子文件，内容不能带任何设备信息。
 */
function seedFiles() {
  return {
    '.gitignore': GITIGNORE,
    // 这个文件是「校验和能对得上」的前提，不是可有可无的装饰。
    //
    // 真实症状：`node tests/run.mjs` 16/17，唯一失败的是
    //   ✗ send → pull：文件原样到达另一端（含中文名和二进制）
    //     校验不通过（内容被改过）：报告 2026.txt
    // 根因不在 relay 的逻辑里 —— 本机系统级 core.autocrlf=true
    // （.../ucrt64/etc/gitconfig），git 在 checkout 时把 LF 换成 CRLF，
    // 文件字节变了，manifest 里记的 sha256 自然对不上。
    //
    // `* -text` 是核心：禁止 git 对**任何**文件做换行转换。
    // 这个仓库传的是原始字节，"字节一模一样"就是唯一的验收标准。
    // 后面几行是额外提示：二进制文件不做 diff、不做合并。
    '.gitattributes': [
      '# 中转站里存的是原始字节，绝不能做换行转换。',
      '# 有下面这一行，core.autocrlf 设成 true 还是 input 都不影响内容。',
      '* -text',
      '',
      '# 二进制：不做 diff、不做合并、不做任何文本处理',
      '*.gz binary',
      '*.tar binary',
      '*.zip binary',
      '*.png binary',
      '*.jpg binary',
      '*.jpeg binary',
      '*.pdf binary',
      '*.bin binary',
      ''
    ].join('\n'),
    'README.md': [
      '# 手机 ↔ 电脑 中转站',
      '',
      '这个仓库只做一件事：给两台设备当交接点。',
      '',
      '- `boxes/<时间>-<设备>-<随机>/` 是一次投递（文件 + manifest.json）',
      '- 两端只**追加**新目录，从不修改对方已有的目录，所以永远不会冲突',
      '- 谁写的、什么时候、有哪些文件、校验和是多少，都在 manifest.json 里',
      '',
      '读写用 `relay` 这个命令行工具：`relay send` 发，`relay pull` 收。',
      ''
    ].join('\n'),
    'boxes/.gitkeep': ''
  };
}

/** 种子文件在仓库里的相对路径（前斜杠，供 git pathspec 用）。 */
export const SEED_PATHS = [
  '.gitignore',
  '.gitattributes',
  'README.md',
  `${DATA_DIR}/.gitkeep`
];

/**
 * 判断一个 boxes/xxx 目录是不是**完整**的箱。
 * @returns {string|null} 有问题返回原因，没问题返回 null
 *
 * ⚠️ 2026-11-10 电脑端修了两个**稳定误报**（两个都是「把好箱report成半截箱」）：
 *   ① 只数 `files/` **顶层**文件 —— allinone 那类保层级的箱（bench/ bin/ docs/ src/ tests/）
 *      40 个文件被数成 1 个，于是「manifest 记 40 个，实际只有 1 个」。
 *      修：递归数，且 manifest 里的路径也按相对路径比（而不是拿 basename 去比）。
 *   ② 手机端装配时会把 `manifest.json` **自复制**一份进 `files/`（多出来的是逐字节副本），
 *      于是每箱都是 n+1，全部报「manifest 记 N 个，实际只有 N+1 个」。
 *      修：认出这个自复制副本并忽略它（校验 sha 相同才算，不同就是真异常）。
 *
 * 判据方向也改了：**「缺」才算坏**（manifest 里有、磁盘上没有 = 装配中断，这才是真半截）。
 * 多出来的文件不致命 —— 它会被另一端原样收下，既不影响校验也不丢东西，
 * 顶多算「多给了」，不该因此把整箱拦在推送之外。
 */
function boxProblem(boxDir) {
  const manifestFile = path.join(boxDir, 'manifest.json');
  if (!fs.existsSync(manifestFile)) return '缺 manifest.json';

  let manifest;
  let manifestRaw;
  try {
    manifestRaw = fs.readFileSync(manifestFile, 'utf8');
    manifest = JSON.parse(manifestRaw);
  } catch {
    return 'manifest.json 不是合法 JSON';
  }
  if (!manifest || !Array.isArray(manifest.files)) return 'manifest.json 里没有 files 数组';

  const filesDir = path.join(boxDir, 'files');
  let actual = [];
  if (fs.existsSync(filesDir)) {
    try {
      actual = walkFiles(filesDir); // 递归，返回相对 files/ 的 posix 路径
    } catch { /* 读不动就当 0 个，下面的缺失检查会报出来 */ }
  }

  // manifest 里的路径统一成「相对 files/ 的 posix 路径」：
  // 有人写 files/a/b.js，有人写 a/b.js，两种都得认。
  const expected = manifest.files
    .map((f) => String((f && (f.path ?? f.src ?? f.dst ?? f.name)) ?? ''))
    .map((p) => p.replace(/\\/g, '/').replace(/^\.?\/+/, '').replace(/^files\/+/, ''))
    .filter(Boolean);

  const actualSet = new Set(actual);

  // ② 认手机端的 manifest 自复制：files/manifest.json 与箱根 manifest.json 逐字节相同
  //    就当作「不是箱内文件」，从实际清单里剔除（否则永远 n+1）。
  if (actualSet.has('manifest.json') && !expected.includes('manifest.json')) {
    let sameAsRoot = false;
    try {
      sameAsRoot = fs.readFileSync(path.join(filesDir, 'manifest.json'), 'utf8') === manifestRaw;
    } catch { /* 读不动就按真·多余文件处理 */ }
    if (sameAsRoot) actualSet.delete('manifest.json');
  }

  // 核心判据：manifest 声明的文件，磁盘上必须都有（缺 = 真半截）
  const missing = expected.filter((n) => !actualSet.has(n));
  if (missing.length) {
    return `manifest 里有、磁盘上没有：${missing.slice(0, 3).join('、')}${missing.length > 3 ? ` 等 ${missing.length} 个` : ''}`;
  }
  return null;
}

/**
 * 递归列出 dir 下所有**普通文件**，返回相对 dir 的 posix 路径（不含目录本身）。
 * 用 lstat 而不是 stat：指向目录的符号链接不该被当文件展开（会绕圈）。
 */
function walkFiles(dir, base = '') {
  const out = [];
  for (const d of fs.readdirSync(path.join(dir, base), { withFileTypes: true })) {
    const rel = base ? `${base}/${d.name}` : d.name;
    if (d.isDirectory()) out.push(...walkFiles(dir, rel));
    else if (d.isFile()) out.push(rel);
  }
  return out;
}

/**
 * 扫一遍 boxes/，把完整的箱和半截的箱分开。
 *
 * 为什么要分：`boxes/` 下可能存在只有 files/ 没有 manifest.json 的半截目录
 * （装配中断、手工拷进来、另一端删了一半）。以前 push 里那句 `git add -A`
 * 会把它一起提交推走，另一端 pull 到一个永远校验失败的坏包 ——
 * 而且**已经进了历史**，光删本地还删不干净。
 */
export function scanBoxDirs(dir) {
  const root = path.join(dir, DATA_DIR);
  const complete = [];
  const broken = [];
  if (!fs.existsSync(root)) return { complete, broken };

  for (const name of fs.readdirSync(root).sort()) {
    const boxDir = path.join(root, name);
    const st = fs.statSync(boxDir, { throwIfNoEntry: false });
    if (!st || !st.isDirectory()) continue; // .gitkeep 这类占位文件
    const reason = boxProblem(boxDir);
    if (reason) broken.push({ name, dir: boxDir, reason });
    else complete.push({ name, dir: boxDir });
  }
  return { complete, broken };
}

/**
 * 该 `git add` 哪几类路径。**所有提交都必须经过这里，不许再出现裸的 `add -A`。**
 *
 * 两条历史教训，都是真事故：
 *   1) 在别人的项目里跑 send，`add -A` 把用户所有未提交改动一起提交，
 *      并推到该项目**自己的 origin**；
 *   2) `clean --push` 时 `add -A` 把删除也一并提交，远端别人发的包跟着消失。
 *
 * 所以只认这几样：种子文件 + `boxes/`（半截箱用 pathspec 排除）。
 * 配合 `-A` 才能把"被删掉的箱"记进提交 —— clean 需要这一点。
 *
 * @returns {{paths:string[], broken:Array<{name:string,reason:string}>}}
 */
export function stagingPaths(dir) {
  const paths = [];
  for (const p of SEED_PATHS) {
    if (fs.existsSync(path.join(dir, p))) paths.push(p);
  }
  if (fs.existsSync(path.join(dir, DATA_DIR))) paths.push(DATA_DIR);

  const { broken } = scanBoxDirs(dir);
  // 用 literal：箱名目前只有字母数字和短横线，但 literal 能免掉
  // 将来箱名里出现通配符字符时的意外匹配。
  for (const b of broken) paths.push(`:(exclude,literal)${DATA_DIR}/${b.name}`);

  return { paths, broken };
}

/**
 * 只把该提交的路径放进 index（stagingPaths 的唯一执行者）。
 * @returns {{broken:Array<{name:string,reason:string}>}}
 */
export function stageRepo(dir) {
  const { paths, broken } = stagingPaths(dir);
  // 一条正向 pathspec 都没有时**不能**调用 add：
  // `git add -A --` 跟空参数就等于 add 全仓，正是我们要避免的那件事。
  if (paths.some((p) => !p.startsWith(':(exclude'))) {
    git(['add', '-A', '--', ...paths], { cwd: dir });
  }
  return { broken };
}

/**
 * 只 add 种子文件（init 用）。
 * 跟 stageRepo 分开：init 阶段 boxes/ 里可能还有本机遗留的东西，
 * 这时候只该提交我们自己写下去的那几个文件。
 */
export function stageSeedFiles(dir) {
  const present = SEED_PATHS.filter((p) => fs.existsSync(path.join(dir, p)));
  if (!present.length) return;
  git(['add', '--', ...present], { cwd: dir });
}

/**
 * 建仓。可重复执行，也用于「第二台设备接入已有中转站」。
 *
 * 关键分支：远端已经有历史时，**直接接管远端历史**，不自己造提交。
 * 否则两台设备各有一条从零开始的 main，第一次相遇就分叉。
 * （这也是记忆库项目里踩过的同一个坑：第二台只 clone，不 init。）
 */
export function initRelay({ dir, remote = null, device, adoptRemote = true }) {
  // 保护：不允许把中转站建在一个已有代码仓库里。
  // 两个仓库要分开 —— 代码仓库里混进投递包，以后 clone 代码就带着一堆文件。
  //
  // 判据用 boxes/（真正的中转站记号），不用 device.json：
  // deviceId() 有副作用，调用时就把 device.json 写下去了，
  // 用它当判据等于"刚问一句就自己把这个条件满足了"，保护直接失效。
  const isSeedRelay = fs.existsSync(path.join(dir, DATA_DIR));
  const looksLikeProject =
    fs.existsSync(path.join(dir, 'package.json')) &&
    (fs.existsSync(path.join(dir, 'src')) || fs.existsSync(path.join(dir, 'bin')));

  if (looksLikeProject && !isSeedRelay) {
    throw new Error(
      `这个目录看起来是代码仓库，不适合当中转站：${dir}\n` +
      `中转站应该放在单独的地方（默认 ~/.relay）。\n` +
      `如果确定要这么做，先用 --dir 指定一个空目录。`
    );
  }

  // 已有远端却指向别处 —— 大概率是"在一个已有仓库里误跑了 init"。
  // 早期版本会直接 set-url 覆盖，结果代码仓库的 origin 被悄悄改成数据仓库，
  // 一次 relay send 就把代码历史推到数据仓库去了（真实事故）。
  // 现在一律拒绝，把选择权交回给人。这段必须在改动任何东西之前。
  if (remote) {
    const cur = remoteUrl(dir);
    if (cur && cur !== remote) {
      throw new Error(
        `这个目录已经有一个指向别处的 git 远端，不敢改：\n` +
        `  现在  ${cur}\n` +
        `  想要  ${remote}\n` +
        `中转站要放在单独的目录里（默认 ~/.relay）。如果确实要换远端，\n` +
        `先自己跑：git remote set-url origin ${remote}`
      );
    }
  }

  fs.mkdirSync(path.join(dir, DATA_DIR), { recursive: true });
  fs.mkdirSync(path.join(dir, LOCAL_DIR), { recursive: true });

  if (!isGitRepo(dir)) {
    gitStrict(['init', '-b', 'main'], { cwd: dir });
  }

  // 提交身份必须落在**仓库级**配置上。
  // 只给 commit 传 -c 是不够的：rebase 会重放提交，那时用的是配置里的身份，
  // 没有就报 "Committer identity unknown"，整个拉取流程卡死。
  if (!git(['config', 'user.name'], { cwd: dir }).out.trim()) {
    gitStrict(['config', 'user.name', 'relay'], { cwd: dir });
  }
  if (!git(['config', 'user.email'], { cwd: dir }).out.trim()) {
    gitStrict(['config', 'user.email', 'relay@local'], { cwd: dir });
  }

  // 远端的两个分支到这里已经清楚了：要么没有（新建），要么就等于目标地址。
  if (remote && !remoteUrl(dir)) {
    gitStrict(['remote', 'add', 'origin', remote], { cwd: dir });
  }

  // 接管远端已有历史（第二台设备走这条路）
  let adopted = false;
  if (adoptRemote && remoteUrl(dir)) {
    const hasLocalCommits = git(['rev-parse', '--verify', 'HEAD'], { cwd: dir }).ok;
    if (!hasLocalCommits) {
      // 这里**绝不能**加 --depth 1。
      //
      // 浅克隆会在 .git/shallow 里留下一条永久记录：之后 `git log`、
      // `git rev-list --count` 都只看得到浅边界以内的历史，status 的
      // "领先/落后几个提交"从此是假的；而且 --depth 写进去就清不掉
      // （unshallow 要重新拉全部历史，等于白做一次浅克隆）。
      // 中转站本来就是靠提交历史工作的，为了省几秒钟把历史截断不划算。
      const f = git(['fetch', 'origin', 'main'], { cwd: dir, timeoutMs: 180000 });
      if (f.ok) {
        const co = git(['checkout', '-B', 'main', 'FETCH_HEAD'], { cwd: dir });
        if (co.ok) adopted = true;
      }
      // fetch 失败（网络/空仓库/没权限）不算错 —— 后面还会再试，现在先当作新仓库
    }
  }

  // 补齐种子文件：已存在的一律不覆盖（远端版本优先）
  for (const [rel, content] of Object.entries(seedFiles())) {
    const p = path.join(dir, rel);
    if (!fs.existsSync(p)) {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, content);
    }
  }

  // 只把**种子文件**放进 index，绝不 add -A。
  //
  // 两条路（新建 / 接管）行为必须一致：接管来的仓库以前不但不提交，
  // 连刚补下去的种子文件差异都留在 working tree 里没人管 ——
  // 下一次 send 才被顺手带进某个不相关的提交，或者干脆一直不提交，
  // 于是 .gitattributes 永远进不了仓库，别的设备也就永远拿不到它。
  // 现在统一：两条路都只看种子文件，有差异才提交（接管来的若种子文件
  // 已齐全，则什么也不提交，跟原来一样干净）。
  stageSeedFiles(dir);
  if (git(['diff', '--cached', '--quiet'], { cwd: dir }).code !== 0) {
    gitStrict(['-c', 'user.name=relay', '-c', 'user.email=relay@local', 'commit', '-m', 'relay: 初始化中转站'], { cwd: dir });
  }
  return { dir, adopted };
}

/** 确保某个目录已经是一个配置好远端的中转站。 */
export function ensureRelay({ dir, remote = null }) {
  if (!fs.existsSync(path.join(dir, '.git'))) {
    throw new Error(`这个目录还不是中转站：${dir}\n先跑一次 \`relay init\`。`);
  }
  if (remote) {
    const cur = remoteUrl(dir);
    if (!cur) gitStrict(['remote', 'add', 'origin', remote], { cwd: dir });
    else if (cur !== remote) gitStrict(['remote', 'set-url', 'origin', remote], { cwd: dir });
  }
  const url = remoteUrl(dir) || DEFAULT_REMOTE;
  if (!url) {
    throw new Error('这个中转站还没配远端仓库。\n先跑 relay init --remote <你的私有仓库地址>，或 export RELAY_REMOTE=<地址>。');
  }
  return url;
}

/** git 提交身份：没有全局配置时给个占位，不能让每台设备都因为这事失败。 */
function commitIdentity(dir) {
  const name = git(['config', 'user.name'], { cwd: dir });
  const email = git(['config', 'user.email'], { cwd: dir });
  return {
    name: name.ok && name.out.trim() ? null : 'relay',
    email: email.ok && email.out.trim() ? null : 'relay@local'
  };
}

/**
 * 提交 working tree 里的改动（没有改动就跳过）。
 *
 * 以前这里是裸的 `git add -A`，等于「这个仓库里的一切都归我管」：
 * 用户的未提交改动、编辑器临时文件、别人手抄进来还没写完的箱，
 * 全被扫进同一个提交。现在只碰 stagingPaths() 认的那几类路径。
 *
 * @returns {boolean} 有没有产生提交
 */
export function commitAll(dir, message) {
  const { broken } = stageRepo(dir);
  for (const b of broken) {
    warn(`跳过半截箱 ${b.name}（${b.reason}）—— 不会提交也不会推送`);
  }
  const staged = git(['diff', '--cached', '--quiet'], { cwd: dir });
  if (staged.code === 0) return false; // 没变化
  const id = commitIdentity(dir);
  const cfg = [];
  if (id.name) cfg.push('-c', 'user.name=relay');
  if (id.email) cfg.push('-c', 'user.email=relay@local');
  gitStrict([...cfg, 'commit', '-m', message], { cwd: dir });
  return true;
}

/**
 * 推：提交本地箱 → 拉远端 → 再推。
 * 先拉后推是关键：另一端可能刚发过东西，直接推会被拒绝。
 */
export function pushRelay({ dir, message = null }) {
  const url = ensureRelay({ dir });
  const brand = `relay push ${new Date().toISOString()}`;

  commitAll(dir, message || brand);

  // 先对齐远端。远端是空的（新仓库）时 pull 会失败，这不算错误。
  const pulled = git(['pull', '--rebase', '--no-edit', 'origin', 'main'], { cwd: dir, timeoutMs: 180000 });
  if (!pulled.ok) {
    const t = `${pulled.err}${pulled.out}`;
    // 新仓库还没有任何提交 / 分支不存在 —— 可以继续往下推
    const tolerable = /couldn't find remote ref|no such ref|does not appear|not found|fatal: couldn't find remote/i.test(t);
    if (!tolerable) {
      const hint = explain(t);
      throw new Error(`拉取远端失败${hint ? `：${hint}` : ''}\n${t.trim()}`);
    }
  }

  const pushed = git(['push', '-u', 'origin', 'main'], { cwd: dir, timeoutMs: 300000 });
  if (!pushed.ok) {
    const t = `${pushed.err}${pushed.out}`;
    const hint = explain(t);
    throw new Error(`推送失败${hint ? `：${hint}` : ''}\n${t.trim()}`);
  }
  return { ok: true, url };
}

/** 拉：取远端最新 → 快进 → 收集新箱。 */
export function pullRelay({ dir, autoMaterialize = true }) {
  const url = ensureRelay({ dir });

  const fetched = git(['fetch', 'origin', 'main'], { cwd: dir, timeoutMs: 180000 });
  if (!fetched.ok) {
    const t = `${fetched.err}${fetched.out}`;
    const tolerable = /couldn't find remote ref|no such ref/i.test(t);
    if (!tolerable) {
      const hint = explain(t);
      throw new Error(`拉取远端失败${hint ? `：${hint}` : ''}\n${t.trim()}`);
    }
    return { ok: true, url, newBoxes: [], merged: false };
  }

  const before = git(['rev-parse', 'HEAD'], { cwd: dir }).out.trim();
  const merge = git(['merge', '--ff-only', 'origin/main'], { cwd: dir, timeoutMs: 60000 });
  if (!merge.ok) {
    // 本地有未推送的提交 → 用 rebase 把自己挪到远端之上（我们的模型下不会冲突）
    const rebased = git(['rebase', 'origin/main'], { cwd: dir, timeoutMs: 60000 });
    if (!rebased.ok) {
      git(['rebase', '--abort'], { cwd: dir });
      throw new Error(
        '本地和远端的历史分叉了，自动合并失败。\n' +
        '通常是两端改到了同一个文件（这个方案里本不该发生）。\n' +
        '先跑 `relay status` 看看，必要时手动处理。'
      );
    }
  }
  const after = git(['rev-parse', 'HEAD'], { cwd: dir }).out.trim();
  const merged = before !== after;

  // 收集本机还没收过的箱。
  //
  // 两个过滤条件，都来自真实踩坑：
  //   1) 见过的（seen）不再收 —— 保证 pull 幂等；
  //   2) **自己发的不收** —— 否则手机上发一个文件，下一次 pull 会把它
  //      原样搬回自己的 inbox，白占一份空间，看着还像"别人发我的"。
  const state = loadState(dir);
  const seen = new Set(state.seen || []);
  const boxes = listBoxes(dir);
  const me = (() => {
    try { return JSON.parse(fs.readFileSync(path.join(dir, LOCAL_DIR, 'device.json'), 'utf8')).id; }
    catch { return null; }
  })();
  const fresh = boxes.filter((b) => !seen.has(b.name) && b.manifest?.from?.id !== me);
  const own = boxes.filter((b) => !seen.has(b.name) && b.manifest?.from?.id === me);

  // 自己的包直接标记为已读，免得每次都重新判断
  for (const b of own) seen.add(b.name);

  const done = [];
  for (const b of fresh) {
    let materialized = null;
    if (autoMaterialize) {
      try {
        materialized = materializeBox({ repoDir: dir, name: b.name, inboxDir: path.join(dir, 'inbox') });
      } catch (e) {
        // 一箱坏了不能耽误别的箱
        done.push({ name: b.name, manifest: b.manifest, dest: null, error: e.message });
        continue;
      }
    }
    seen.add(b.name);
    done.push({ name: b.name, manifest: b.manifest, dest: materialized?.dest || null, files: materialized?.files || null });
  }

  state.seen = [...seen].slice(-MAX_SEEN_ENTRIES);
  state.lastPullAt = new Date().toISOString();
  saveState(dir, state);

  return { ok: true, url, newBoxes: done, merged, total: boxes.length };
}

/** 状态：本地 / 远端差多少、有几个箱还没收。 */
export function relayStatus(dir, { fetch = true } = {}) {
  const url = remoteUrl(dir);
  const state = loadState(dir);
  const seen = new Set(state.seen || []);
  const boxes = listBoxes(dir);
  // "还没取"只算别人发的。自己发出去的包不算"等着我去取"，
  // 否则发完一个文件，status 立刻显示"本机还有 1 个没取"，误导。
  const me = (() => {
    try { return JSON.parse(fs.readFileSync(path.join(dir, LOCAL_DIR, 'device.json'), 'utf8')).id; }
    catch { return null; }
  })();
  const unread = boxes.filter((b) => !seen.has(b.name) && b.manifest?.from?.id !== me);

  // 必须先 fetch，否则 origin/main 是本机上次看到的位置，
  // "落后几个提交"永远是 0 —— 那会给人"已经同步好了"的错觉。
  // 网络不通不算错，退化成"按上次已知的远端状态"就好。
  let fetchedOnline = null;
  if (fetch && url) {
    const f = git(['fetch', 'origin', 'main', '--quiet'], { cwd: dir, timeoutMs: 45000 });
    fetchedOnline = f.ok;
  }

  const ahead = git(['rev-list', '--count', 'origin/main..HEAD'], { cwd: dir }).out.trim();
  const behind = git(['rev-list', '--count', 'HEAD..origin/main'], { cwd: dir }).out.trim();

  // 远端此刻有几个包 —— 直接看远端的树，而不是看本地拉到哪了。
  // 用户问"中转站里有什么"问的是远端；本地那份只是镜像。
  // -d 只列目录：boxes/ 下面还有 .gitkeep 这类占位文件，不能算成箱子。
  let remoteBoxes = null;
  const tree = git(['ls-tree', '-d', '--name-only', 'origin/main', `${DATA_DIR}/`], { cwd: dir, timeoutMs: 30000 });
  if (tree.ok) remoteBoxes = tree.out.split('\n').filter(Boolean).length;

  return {
    dir,
    url,
    boxes: boxes.length,
    remoteBoxes,
    unread,
    ahead: Number(ahead) || 0,
    behind: Number(behind) || 0,
    fetchedOnline,
    lastPullAt: state.lastPullAt || null,
    lastPushAt: state.lastPushAt || null,
    device: (() => {
      try { return JSON.parse(fs.readFileSync(path.join(dir, LOCAL_DIR, 'device.json'), 'utf8')); }
      catch { return null; }
    })()
  };
}
