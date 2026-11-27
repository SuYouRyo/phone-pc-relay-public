#!/usr/bin/env node
// relay — 手机 ↔ 电脑 文件中转
//
// 用法见 `relay help`。设计取舍写在 README 里，这里只负责"好用"：
// 每条命令都要能单独跑、跑完说清楚发生了什么、出错时说清楚下一步做什么。

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import {
  DEFAULT_REMOTE, MAX_FILE_BYTES, WARN_FILE_BYTES, MAX_SEEN_ENTRIES,
  resolveRelayDir, deviceId, peekDevice, relayDirKind, shortId
} from '../src/config.js';
import { git, findGit, explain, remoteUrl } from '../src/git.js';
import {
  initRelay, ensureRelay, pushRelay, pullRelay, relayStatus, commitAll
} from '../src/relay.js';
import { installBox, expandPaths, listBoxes, loadState, saveState, mb, verifyBox } from '../src/box.js';

const argv = process.argv.slice(2);

// ---------- 参数解析 ----------
// 支持 --k v / --k= v / 布尔 --k。宁可多写十行，也不引依赖。
const flags = {};
const positional = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--') { positional.push(...argv.slice(i + 1)); break; }
  if (!a.startsWith('--')) { positional.push(a); continue; }
  const eq = a.indexOf('=');
  if (eq > -1) { flags[a.slice(2, eq)] = a.slice(eq + 1); continue; }
  const k = a.slice(2);
  const nxt = argv[i + 1];
  if (!nxt || nxt.startsWith('--')) flags[k] = true;
  else { flags[k] = nxt; i++; }
}

const cmd = positional[0] || 'help';
const rest = positional.slice(1);

// ---------- 输出小工具 ----------
const C = process.stdout.isTTY
  ? { b: '\x1b[1m', dim: '\x1b[2m', g: '\x1b[32m', y: '\x1b[33m', r: '\x1b[31m', c: '\x1b[36m', x: '\x1b[0m' }
  : { b: '', dim: '', g: '', y: '', r: '', c: '', x: '' };

const say = (...a) => console.log(...a);
const ok = (m) => say(`${C.g}✓${C.x} ${m}`);
const warn = (m) => say(`${C.y}!${C.x} ${m}`);
const bad = (m) => say(`${C.r}✗${C.x} ${m}`);
const dim = (m) => say(`${C.dim}${m}${C.x}`);
const head = (m) => say(`\n${C.b}${m}${C.x}`);

function die(msg, code = 1) {
  bad(msg);
  process.exit(code);
}

/** 统一的失败出口：把 git 原文也打出来，但不喧宾夺主。 */
function fail(e, extraHint = null) {
  const msg = e && e.message ? e.message : String(e);
  bad(msg.split('\n')[0]);
  const lines = msg.split('\n').slice(1).filter(Boolean);
  for (const l of lines) dim(`  ${l}`);
  if (extraHint) dim(`  → ${extraHint}`);
  process.exit(1);
}

/**
 * 只要目录、不要设备身份。
 *
 * 为什么不顺手返回 deviceId：deviceId() 有副作用 —— 它会**写**
 * .relay-local/device.json，而 looksLikeRelay() 的判据之一正是
 * "device.json 存在"（还要求 boxes/ 也在，但别给自己找麻烦）。
 * 于是"先问设备、再判断这是不是中转站"这个顺序会自我满足：
 * 问一句就把它变成了中转站，闸门永远放行（真实事故就是这么发生的）。
 *
 * 所以流程统一成三步，顺序不能换：
 *   1. dirCtx()          只算路径，不碰磁盘
 *   2. ensureRelayInitOrExplain(dir)  只读闸门，此时磁盘上还没多任何东西
 *   3. deviceId(dir)     过了闸门才落设备身份
 * 只读命令（ls / status / doctor）走 peekDevice()，连第 3 步都不做。
 */
function dirCtx() {
  return resolveRelayDir(flags.dir);
}

function fmtTime(iso) {
  if (!iso) return '从没';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '未知';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// ---------- 命令 ----------

function cmdHelp() {
  say(`
${C.b}relay${C.x} — 手机 ↔ 电脑 文件互传（用一个 GitHub 私有仓库当交接点）

${C.b}最常用的两条${C.x}
  ${C.c}relay send 照片.jpg 报告.pdf${C.x}    把文件发到中转站（另一端能拿到）
  ${C.c}relay pull${C.x}                       把别人发的东西取回本机 inbox

${C.b}第一次用${C.x}
  relay init                 初始化中转站（自动建目录、配远端）
  relay login                这台设备还没登录 GitHub 时跑一次

${C.b}看一眼${C.x}
  relay status               本地/远端差多少、有几件没取
  relay ls                   列出中转站里所有的包
  relay ls --inbox           列出已经取到本机的包
  relay doctor               自检：git、网络、凭据、仓库权限

${C.b}维护${C.x}
  relay clean --days 7       删掉**你自己发的**、超过 7 天的包（默认 30 天）
                             --days N 的意思是"删掉超过 N 天的"，不是"保留 N 天"；
                             别人的包一律不动。只删本机镜像，远端还在，下次 pull 会回来
  relay clean --days 7 --push  把这次的删除也推上去（只推你删掉的那几个箱）
  relay watch --interval 60  常驻：每 60 秒自动 pull 一次（另一端发的东西自动落地）

${C.b}路径与选项${C.x}
  --dir <目录>   中转站放在哪（默认 ~/.relay）
  --to <设备>    标明发给谁（只是标签，不影响谁能取）
  --note "说明"  给这次投递写一句说明
  --remote <url> 中转仓库地址（必填；也可先 export RELAY_REMOTE=<url>）

${C.dim}文件存在哪：中转站目录下的 inbox/<时间-设备-随机>/files/
单文件上限约 95MB（GitHub 限制），一次最多 200 个文件。${C.x}
`);
}

function cmdInit() {
  // 先只取目录。**不要**在 init 之前调 deviceId()：
  // init 可能失败（目录看着像代码仓库、origin 已指向别处、没权限），
  // 失败时若已经写下 .relay-local/device.json，就等于在一个普通项目里
  // 留下了"这里是中转站"的假记号。设备身份等 initRelay 成功了再落盘。
  const dir = dirCtx();
  const remote = typeof flags.remote === 'string' ? flags.remote : DEFAULT_REMOTE;
  if (!remote) {
    die('还没指定中转仓库。\n  用 relay init --remote <你的私有仓库地址>\n  或者先 export RELAY_REMOTE=<地址> 再跑一次。');
  }

  if (!findGit()) die('这台设备上找不到 git。先装 git（手机：apt install git；电脑：装 Git for Windows）。');

  try {
    initRelay({ dir, remote });
  } catch (e) {
    fail(e, '如果是权限问题，换一个可写目录：relay init --dir ~/relay');
  }

  const device = deviceId(dir);

  ok(`中转站已就绪：${dir}`);
  dim(`  远端      ${remote}`);
  dim(`  设备 ID   ${device.id}`);
  dim(`  设备名    ${device.name} (${device.platform})`);

  // 能不能连上远端，init 的时候就告诉用户，别等到发文件才发现
  head('连通性');
  const r = git(['ls-remote', '--heads', 'origin'], { cwd: dir, timeoutMs: 45000 });
  if (r.ok) {
    ok('能连上远端仓库');
    const branches = r.out.split('\n').filter(Boolean).map((l) => l.split('\t')[1]).filter(Boolean);
    if (!branches.length) warn('远端还是空的（没有任何分支），第一次 send 时会建好。');
  } else {
    const hint = explain(`${r.err}${r.out}`);
    warn(`连不上远端${hint ? `：${hint}` : ''}`);
    dim(`  ${(r.err || r.out).trim().split('\n')[0]}`);
  }

  head('下一步');
  say(`  ${C.c}relay send <文件或目录>${C.x}   发东西`);
  say(`  ${C.c}relay pull${C.x}               在另一端取东西`);
}

function cmdSend() {
  // 注意顺序，这里是 bug① 的真正现场：
  // 以前第一行是 `const { dir, device } = ctx()`，而 ctx() 会调 deviceId()，
  // deviceId() 会**写** .relay-local/device.json。looksLikeRelay() 的判据之一
  // 正是"device.json 存在" —— 于是在别人的项目里，光是把命令走起来，
  // 就已经亲手把"这是中转站"的证据写进去了，后面怎么判都会通过。
  // 所以：先只取目录 → 先判闸门 → 确认是中转站之后才拿设备身份。
  const dir = dirCtx();
  if (!rest.length) die('要发什么？例如：relay send 照片.jpg 或 relay send ./文件夹');

  // 先把能提前判的错都判掉，不要做到一半才失败
  let files;
  try {
    files = expandPaths(rest.map((p) => path.resolve(p)));
  } catch (e) {
    die(e.message);
  }
  if (!files.length) die('这些路径里没有文件。');

  const total = files.reduce((s, f) => s + f.bytes, 0);
  const big = files.filter((f) => f.bytes > WARN_FILE_BYTES);
  for (const f of big) warn(`这个文件比较大：${path.basename(f.abs)} ${mb(f.bytes)}，推上去会慢一些。`);

  // 闸门在 deviceId() 之前、在 installBox() 之前、在 commitAll() 之前。
  // 不是中转站就当场退出，一个字节都不往那个目录里写。
  ensureRelayInitOrExplain(dir);
  const device = deviceId(dir);

  let box;
  try {
    // installBox 内部两段式：先在仓库外的 .relay-staging 装好、校验完，
    // 再整体挪进仓库。另一端任何时刻 pull 都不会看到半个包。
    box = installBox({
      stagingDir: path.join(dir, '.relay-staging'),
      repoDir: dir,
      device,
      files,
      note: typeof flags.note === 'string' ? flags.note : null,
      to: typeof flags.to === 'string' ? flags.to : null
    });
  } catch (e) {
    fail(e);
  }

  ok(`装好了：${box.manifest.files.length} 个文件，共 ${mb(total)}`);
  for (const f of box.manifest.files) dim(`  ${f.path}  ${mb(f.bytes)}`);
  if (box.manifest.note) dim(`  说明：${box.manifest.note}`);

  head('推送');
  try {
    pushRelay({ dir, message: `relay: ${device.id} 投递 ${box.name}` });
  } catch (e) {
    fail(e, '文件已经放进中转站目录里，修好网络/凭据后再跑一次 `relay push-only` 或 `relay send` 别的文件。');
  }
  const st = loadState(dir);
  st.lastPushAt = new Date().toISOString();
  // 自己刚发的包直接记为"已读"。否则 status 会一直报"本机还有 1 个没取"，
  // 让人以为有东西等着自己拉——等的其实是自己刚发出去的那一份。
  st.seen = [...new Set([...(st.seen || []), box.name])].slice(-MAX_SEEN_ENTRIES);
  saveState(dir, st);

  ok('已推到远端，另一端 `relay pull` 就能拿到');
}

/**
 * 闸门：确认 dir 真的是中转站，不是**就先问清楚再动手**。
 *
 * 这里以前用的是 `!isGitRepo(dir)` —— "有 .git 就当作已经初始化"。
 * 这个判据错得代价很大：在一个普通代码项目里跑 `relay send 照片.jpg`，
 * 因为有 .git，闸门直接放行 → 走进 commitAll → 那里当时的 `git add -A`
 * 把**用户所有未提交改动**一起提交 → 再 push 到**该项目自己的 origin**。
 * 用户只想发一张照片，结果代码被推走了。
 *
 * 换成 relayDirKind()：它是只读的，不碰 device.json，也不写任何文件。
 *   relay    → 放行
 *   vacant   → 干净的/不存在的目录，自动初始化（少一步就少一个卡点）
 *   occupied → 别人的项目，**直接报错退出**。绝不 init、绝不 commit。
 *
 * @returns {string} 确认可用（已初始化）的目录
 */
function ensureRelayInitOrExplain(dir) {
  const kind = relayDirKind(dir);

  if (kind === 'relay') return dir;

  if (kind === 'vacant') {
    // 到这里才拿设备身份 —— 判定已经做完了，副作用不会再影响结论
    const device = deviceId(dir);
    const remote = typeof flags.remote === 'string' ? flags.remote : DEFAULT_REMOTE;
    if (!remote) {
      fail(new Error('还没指定中转仓库'), '用 relay init --remote <你的私有仓库地址>，或先 export RELAY_REMOTE=<地址>');
    }
    try {
      initRelay({ dir, remote, device });
      dim(`（这个目录还没初始化，已自动初始化：${dir}）`);
    } catch (e) {
      fail(e);
    }
    return dir;
  }

  // occupied：有 .git，但不像中转站。这是最危险的一种，必须停手。
  bad(`这个目录不是中转站：${dir}`);
  dim('  它已经是一个 git 仓库，但没有中转站的标记（.relay-local/device.json）。');
  dim('  这里大概率是你自己的项目。为了不动你的代码和 origin，relay 到此为止。');
  dim('');
  dim('  想把这台设备接上中转站，二选一：');
  dim(`    ${C.c}relay init${C.x}                      在默认位置（~/.relay）建一个，跟项目分开`);
  dim(`    ${C.c}relay init --dir <空目录>${C.x}        指定一个空目录`);
  dim('');
  dim('  如果你**确实**想把这个项目目录当中转站，先确认它会成为独立的数据仓库。');
  process.exit(1);
}

function cmdPull() {
  // 同样先把闸门走完再碰 device.json（见 cmdSend 顶部关于顺序的说明）
  const dir = dirCtx();
  ensureRelayInitOrExplain(dir);

  head('从远端取');
  let r;
  try {
    r = pullRelay({ dir, autoMaterialize: !flags['no-fetch'] });
  } catch (e) {
    fail(e, '网络或凭据问题。跑 `relay doctor` 看看具体卡在哪。');
  }

  if (!r.newBoxes.length) {
    ok('没有新东西（远端也没有更新的包）');
    return;
  }

  ok(`取到 ${r.newBoxes.length} 个包`);
  for (const b of r.newBoxes) {
    const m = b.manifest;
    if (b.error) {
      warn(`${b.name} 校验失败：${b.error}`);
      continue;
    }
    const n = (m.files || []).length;
    const bytes = (m.files || []).reduce((s, f) => s + (f.bytes || 0), 0);
    say(`  ${C.b}${b.name}${C.x}`);
    dim(`    来自 ${m.from?.name || m.from?.id || '?'} · ${n} 个文件 · ${mb(bytes)} · ${fmtTime(m.createdAt)}`);
    if (m.note) dim(`    说明：${m.note}`);
    say(`    ${C.c}${b.files}${C.x}`);
  }
}

function cmdLs() {
  const dir = dirCtx(); // ls 是只读的，不该顺手写出 device.json
  const inbox = !!flags.inbox;

  if (inbox) {
    const p = path.join(dir, 'inbox');
    if (!fs.existsSync(p)) return ok('本机 inbox 还是空的');
    const names = fs.readdirSync(p).filter((n) => !n.includes('.part-')).sort().reverse();
    if (!names.length) return ok('本机 inbox 还是空的');
    head(`本机 inbox（${names.length}）`);
    for (const n of names) {
      let m = null;
      try { m = JSON.parse(fs.readFileSync(path.join(p, n, 'manifest.json'), 'utf8')); } catch { /* ignore */ }
      const bytes = (m?.files || []).reduce((s, f) => s + (f.bytes || 0), 0);
      say(`  ${n}`);
      if (m) dim(`    来自 ${m.from?.name || '?'} · ${(m.files || []).length} 个文件 · ${mb(bytes)}` + (m.note ? ` · ${m.note}` : ''));
    }
    say(`\n${C.dim}路径：${p}${C.x}`);
    return;
  }

  if (!fs.existsSync(dir)) return die(`还没有中转站：${dir}\n先跑 \`relay init\`。`);
  const boxes = listBoxes(dir);
  if (!boxes.length) {
    say('中转站里还没有任何包。');
    dim(`  ${dir}/boxes/`);
    return;
  }
  const state = loadState(dir);
  const seen = new Set(state.seen || []);

  // --limit 的取值有三个坑，必须分开处理：
  //   没写 --limit          → flags.limit 是 undefined → 默认 50
  //   写了 --limit 但没给值  → flags.limit 是 **true**（解析器给的布尔）
  //                          → 以前直接 Number(true) === 1，于是只显示 1 个包，
  //                            而且看起来像"中转站里只有一个"，非常误导。
  //                          → 现在当作"不限"，也就是全部显示。
  //   写了 --limit 20       → 字符串 '20' → 20
  const limit = (() => {
    if (flags.limit === undefined) return 50;
    if (flags.limit === true) return Infinity; // 光写 --limit 就是"全都要"
    const n = Number(flags.limit);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 50;
  })();

  head(`中转站里的包（${boxes.length}）`);
  for (const b of boxes.slice(0, limit)) {
    const m = b.manifest;
    const isNew = !seen.has(b.name);
    say(`  ${isNew ? `${C.g}●${C.x}` : ' '} ${b.name}`);
    dim(
      `      来自 ${m.from?.name || '?'} · ${(m.files || []).length} 个文件 · ${mb(b.bytes)} · ${fmtTime(m.createdAt)}` +
      (m.note ? ` · ${m.note}` : '')
    );
  }
  if (Number.isFinite(limit) && boxes.length > limit) {
    dim(`  …还有 ${boxes.length - limit} 个，加 --limit ${boxes.length} 看全部（或直接 --limit 表示不限）`);
  }
  say(`\n${C.dim}● = 本机还没取过。路径：${dir}/boxes/${C.x}`);
}

function cmdStatus() {
  const dir = dirCtx(); // 只读命令：不写 device.json，没初始化就如实报"还没有中转站"
  if (!fs.existsSync(dir)) return die(`还没有中转站：${dir}\n先跑 \`relay init\`。`);

  const s = relayStatus(dir);
  head('中转站');
  say(`  目录    ${s.dir}`);
  say(`  远端    ${s.url || `${C.y}（没配）${C.x}`}`);
  say(`  设备    ${s.device ? `${s.device.name} · ${s.device.id}` : '未知'}`);

  head('同步');
  const fresh = s.unread.length;
  if (s.fetchedOnline === false) warn('这轮没连上远端，下面是上次已知的状态');

  const remoteCount = s.remoteBoxes === null ? '?' : s.remoteBoxes;
  say(`  远端中转站 ${remoteCount} 个包 · 本地镜像 ${s.boxes} 个 · 本机还没取 ${fresh} 个`);

  if (s.ahead === 0 && s.behind === 0) ok('本地和远端一致');
  else {
    if (s.ahead) say(`  ${C.y}↑${C.x} 本地有 ${s.ahead} 个提交没推上去（跑 \`relay send\` 或等下一次）`);
    if (s.behind) say(`  ${C.y}↓${C.x} 远端有 ${s.behind} 个提交没拉下来（跑 \`relay pull\` 就能拿到）`);
  }
  dim(`  上次拉取 ${fmtTime(s.lastPullAt)} · 上次推送 ${fmtTime(s.lastPushAt)}`);
}

function cmdDoctor() {
  // 只用目录、只**读**设备身份（peekDevice），绝不写 device.json。
  //
  // doctor 是"看看哪儿坏了"的诊断命令，用户很可能在项目目录里跑它。
  // 以前走 ctx() → deviceId()，光跑一次自检就往下写了一份
  // .relay-local/device.json —— 那是"这里是中转站"的证据之一，
  // 之后 send 的闸门就认了这个假证据。诊断命令不能改变被诊断的对象。
  const dir = dirCtx();
  const device = peekDevice(dir);
  head('自检');
  let problems = 0;

  // 1) node
  say(`  node     ${process.version}  ${C.dim}${process.platform}/${process.arch}${C.x}`);

  // 2) git
  const gitBin = findGit();
  if (!gitBin) { bad('git      找不到 —— 先装 git 再继续'); problems++; }
  else {
    const v = spawnSync(gitBin, ['--version'], { encoding: 'utf8' }).stdout.trim();
    ok(`git      ${v}  ${C.dim}${gitBin}${C.x}`);
  }

  // 3) 目录
  if (!fs.existsSync(dir)) { warn(`目录     ${dir} 还不存在（第一次 send 会自动建）`); }
  else {
    let writable = true;
    try { fs.accessSync(dir, fs.constants.W_OK); } catch { writable = false; }
    if (writable) ok(`目录     ${dir}（可写）`);
    else { bad(`目录     ${dir} 不可写`); problems++; }
  }
  if (device) say(`  设备     ${device.name} · ${device.id} ${C.dim}(${device.platform})${C.x}`);
  else say(`  设备     ${C.dim}还没建立设备身份（第一次 send 时才生成）${C.x}`);

  if (!gitBin) return finishDoctor(problems);

  // 4) 远端配置
  const url = fs.existsSync(path.join(dir, '.git')) ? remoteUrl(dir) : null;
  if (!url) warn('远端     没配（先 relay init --remote <地址> 或 export RELAY_REMOTE=<地址>）');
  else ok(`远端     ${url}`);

  // 5) 能不能连上 + 有没有写权限
  if (url) {
    const ls = git(['ls-remote', '--heads', 'origin'], { cwd: dir, timeoutMs: 45000 });
    if (!ls.ok) {
      const hint = explain(`${ls.err}${ls.out}`);
      bad(`连通     连不上远端${hint ? ` —— ${hint}` : ''}`);
      problems++;
    } else {
      ok('连通     能读到远端仓库（只读检查通过）');
      // 写权限没法在不产生副作用的前提下测，只能说明推断依据
      const branches = ls.out.split('\n').filter(Boolean).length;
      dim(`         远端有 ${branches} 个分支` + (branches === 0 ? '，看起来是个空仓库' : ''));
    }
  }

  // 6) 凭据来源提示
  head('凭据');
  const gh = spawnSync('gh', ['auth', 'status'], { encoding: 'utf8', timeout: 20000 });
  if (gh.status === 0) ok('gh CLI 已登录（git 会通过 gh 取凭据）');
  else {
    const credFile = path.join(os.homedir(), '.git-credentials');
    if (fs.existsSync(credFile)) ok('存在 ~/.git-credentials');
    else { warn('没找到 gh 登录，也没有 ~/.git-credentials'); dim('         私有仓库必须登录。跑 `relay login`。'); }
  }

  finishDoctor(problems);
}

function finishDoctor(problems) {
  head('结论');
  if (problems === 0) ok('没有发现阻塞问题');
  else bad(`发现 ${problems} 个问题，先按上面的提示修`);
  process.exit(problems === 0 ? 0 : 1);
}

function cmdLogin() {
  head('登录 GitHub');
  const gh = spawnSync('gh', ['auth', 'status'], { encoding: 'utf8', timeout: 20000 });
  if (gh.status === 0) {
    ok('gh 已经登录过了，不用再来一次');
    return;
  }
  say('这台设备要用私有仓库，必须先登录。两种方式选一种：\n');
  say(`  ${C.b}方式 1（推荐，有 gh CLI）${C.x}`);
  say('    gh auth login        # 选 GitHub.com → HTTPS → 用浏览器/设备码登录\n');
  say(`  ${C.b}方式 2（没有 gh，用 PAT）${C.x}`);
  say('    去 https://github.com/settings/tokens?type=beta 建一个 token（给 repo 读写权限）');
  say('    然后：');
  say('    git config --global credential.helper store');
  say('    echo "https://<你的用户名>:<TOKEN>@github.com" > ~/.git-credentials');
  say('    chmod 600 ~/.git-credentials        # Windows 上跳过这行\n');
  dim('token 写在这个文件里是明文，只存在本机，权限设成只有自己能读就够用。');
}

function cmdClean() {
  // 先过闸门，再碰 device.json。clean 也是用户容易在项目目录里误跑的命令，
  // 而它以前第一行就是 ctx() → deviceId()，等于"先给自己发一张中转站身份证"。
  const dir = dirCtx();
  ensureRelayInitOrExplain(dir);
  const device = deviceId(dir);
  const days = flags.days === undefined || flags.days === true ? 30 : Number(flags.days);
  if (!Number.isFinite(days) || days <= 0) die('--days 要是个正数，比如 --days 7（删掉超过 7 天的包）');

  const boxes = listBoxes(dir);
  const cutoff = Date.now() - days * 86400000;
  const aged = boxes.filter((b) => {
    const t = new Date(b.manifest?.createdAt).getTime();
    return Number.isFinite(t) && t < cutoff;
  });

  // ── 只删**自己发的**包 ──────────────────────────────────────────
  //
  // 以前这里是"过期就删，谁发的都删"。真实事故：A 发了 3 个包，B pull 了一次，
  // 然后 B 在自己机器上跑 `relay clean --days 0.0001 --push`，A 的 3 个包
  // 从 B 本地消失；紧接着 B 一 send，`git add -A` 把那三处**删除**也提交推走，
  // 远端的包就跟着没了 —— 一份别人还没取的文件，被第三方设备清掉了。
  //
  // 中转站是共享仓库，谁的包谁自己清。别人的包一颗字节都不动。
  const mine = aged.filter((b) => b.manifest?.from?.id === device.id);
  const others = aged.filter((b) => b.manifest?.from?.id !== device.id);
  const stale = mine;

  if (others.length) {
    warn(`跳过 ${others.length} 个别人发的包（不删别人的东西）`);
    for (const b of others) dim(`  ${b.name}  来自 ${b.manifest?.from?.name || b.manifest?.from?.id || '?'}`);
  }

  if (!stale.length) {
    return ok(`没有超过 ${days} 天、且是你自己发的包`);
  }

  head(`将删除 ${stale.length} 个包（你自己发的，超过 ${days} 天）`);
  for (const b of stale) dim(`  ${b.name}  ${fmtTime(b.manifest.createdAt)}`);

  if (flags['dry-run']) {
    warn('这是预演，没有真删。去掉 --dry-run 才执行。');
    return;
  }

  for (const b of stale) fs.rmSync(b.dir, { recursive: true, force: true });
  ok(`已从本地删除 ${stale.length} 个包`);

  // 从 state.seen 里摘掉被删的箱名。
  // 不摘的话就应了 help 里那句假话的反面：这些名字永远留在"已读"里，
  // 就算远端还留着（比如你只是本地手滑删了），下一次 pull 也不会再收它们 ——
  // "删本地，下次 pull 会回来"必须真的能做到，就得把 seen 一起清掉。
  const st = loadState(dir);
  const removed = new Set(stale.map((b) => b.name));
  const before = (st.seen || []).length;
  st.seen = (st.seen || []).filter((n) => !removed.has(n));
  if (st.seen.length !== before) saveState(dir, st);

  if (flags.push) {
    try {
      // 这里**不能**用裸 commitAll：它内部会是 `git add -A`，
      // 于是删除以外的任何本地改动都会被顺手提交推走。
      // commitAll 已经改成只 add stagingPaths()（种子文件 + boxes/），
      // 配合 `-A` 正好把"删掉这几个箱"记进提交，别的一概不碰。
      const committed = commitAll(dir, `relay: 清理 ${stale.length} 个过期包`);
      if (committed) {
        pushRelay({ dir, message: `relay: 清理 ${stale.length} 个过期包（你自己发的，${days} 天前）` });
        ok('远端的也删了');
      } else {
        dim('远端本来就没有这些包，不用推。');
      }
    } catch (e) {
      fail(e, '本地已删，但远端没删成。本地箱目录已经不在了，修好网络后再跑一次 `relay push-only` 把删除推上去。');
    }
  } else {
    dim('只删了本地。要让另一个设备也删掉，加 --push。');
  }
}

async function cmdWatch() {
  const dir = dirCtx();
  ensureRelayInitOrExplain(dir);
  const interval = Number(flags.interval || 60) * 1000;

  head(`常驻：每 ${interval / 1000} 秒拉一次`);
  dim('Ctrl+C 退出。');

  let stop = false;
  process.on('SIGINT', () => { stop = true; say('\n停止。'); process.exit(0); });

  let lastCount = 0;
  while (!stop) {
    try {
      const r = pullRelay({ dir, autoMaterialize: true });
      if (r.newBoxes.length) {
        for (const b of r.newBoxes) {
          if (b.error) { warn(`${b.name} 校验失败：${b.error}`); continue; }
          say(`${C.g}↓${C.x} 收到 ${b.name} 来自 ${b.manifest.from?.name || '?'} → ${b.files}`);
        }
        lastCount += r.newBoxes.length;
      }
    } catch (e) {
      warn(`这轮没拉成：${(e.message || e).split('\n')[0]}`);
      dim('  下一轮会重试。长期失败就跑 `relay doctor`。');
    }
    await new Promise((res) => setTimeout(res, interval));
  }
}

// 只推不打包：send 推送失败后，文件已经在中转站目录里，重推用这个
function cmdPushOnly() {
  const dir = dirCtx();
  ensureRelayInitOrExplain(dir);
  const device = deviceId(dir);
  try {
    pushRelay({ dir, message: `relay: ${device.id} 补推` });
  } catch (e) {
    fail(e);
  }
  ok('推上去了');
}

// ---------- 分发 ----------
try {
  switch (cmd) {
    case 'help': case '-h': case '--help': cmdHelp(); break;
    case 'init': cmdInit(); break;
    case 'send': case 'put': case 'push': cmdSend(); break;
    case 'push-only': cmdPushOnly(); break;
    case 'pull': case 'get': cmdPull(); break;
    case 'ls': case 'list': cmdLs(); break;
    case 'status': cmdStatus(); break;
    case 'doctor': cmdDoctor(); break;
    case 'login': cmdLogin(); break;
    case 'clean': cmdClean(); break;
    case 'watch': await cmdWatch(); break;
    default:
      bad(`不认识的命令：${cmd}`);
      dim('跑 `relay help` 看有哪些命令');
      process.exit(1);
  }
} catch (e) {
  fail(e);
}
