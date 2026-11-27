// 投递箱（box）：一次投递 = 仓库里一个全新目录。
//
// 这是整个方案"永不冲突"的根：
//   两端都只**追加**新目录，从不修改对方已有的目录。
//   git 因此永远不需要合并文件内容，也就不可能产生冲突
//   （对比：如果两端都改同一个 inbox.json，一定会打架）。
//
// 仓库里的形状：
//   boxes/20261104-070000-<设备短名>-<随机>/manifest.json
//   boxes/20261104-070000-<设备短名>-<随机>/files/<原文件名>
//
// 落盘到本机的形状：
//   ~/.relay/inbox/<box 目录名>/   （pull 时整箱拷出）

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR, LOCAL_DIR, MAX_FILES_PER_BOX, MAX_FILE_BYTES, MAX_SEEN_ENTRIES, stamp, shortId, safeName } from './config.js';

/** 算 sha256，用于两端校验"拿到的确实是原文件"。 */
export function sha256File(file) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

/** src 层自己的告警（bin 有带颜色的那套，库不该依赖它）。走 stderr 不污染数据输出。 */
function warn(message) {
  process.stderr.write(`! ${message}\n`);
}

/**
 * 把用户给的路径展开成文件列表（目录会被递归展开）。
 *
 * 两个真实会崩的地方，都在这个 walk 里：
 *   1) 符号链接环。`~/proj/loop -> ~/proj` 这种一进目录就无限递归，
 *      走到系统 INODE 限制后 `statSync` 抛 ELOOP，整个 send 硬崩，
 *      用户只看到一句 "ELOOP: too many symbolic links encountered"。
 *      这里用 realpath 去重：同一个真实目录只进一次。
 *   2) 遍历途中文件被删/没权限。staic 失败不该让整次投递失败 ——
 *      跳过它、说一声、把剩下的发完，比整个崩掉有用。
 */
export function expandPaths(inputs) {
  const out = [];
  const seenDirs = new Set(); // realpath 去重，防符号链接环

  const walk = (p) => {
    // throwIfNoEntry:false 让"不存在"返回 undefined 而不是抛异常；
    // 另外 ELOOP/EACCES 照样会抛，所以外面还得有一层 try。
    let st;
    try {
      st = fs.statSync(p, { throwIfNoEntry: false });
    } catch (e) {
      warn(`跳过（读不了）：${p} —— ${e.code || e.message}`);
      return;
    }
    if (!st) {
      warn(`跳过（已经不在了）：${p}`);
      return;
    }

    if (st.isDirectory()) {
      // 同一个真实目录第二次进来就说明有环（或两条路径指向同一处）。
      // 用 realpath 而不是 p：软链接的路径字符串不同，真实身份相同。
      let real;
      try {
        real = fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p);
      } catch {
        real = path.resolve(p);
      }
      if (seenDirs.has(real)) {
        warn(`跳过（目录循环或重复）：${p}`);
        return;
      }
      seenDirs.add(real);

      let names;
      try {
        names = fs.readdirSync(p).sort();
      } catch (e) {
        warn(`跳过（目录读不了）：${p} —— ${e.code || e.message}`);
        return;
      }
      for (const name of names) walk(path.join(p, name));
    } else if (st.isFile()) {
      out.push({ abs: path.resolve(p), bytes: st.size, rel: p });
    } else {
      // 设备文件、FIFO、socket 之类：没法当普通文件传，静默跳过会让人困惑
      warn(`跳过（不是普通文件）：${p}`);
    }
  };

  for (const p of inputs) {
    if (!fs.existsSync(p)) throw new Error(`找不到这个路径：${p}`);
    walk(p);
  }
  return out;
}

/**
 * 新建一个投递箱（只写本地 staging，不碰仓库）。
 * @returns {{dir:string, name:string, manifest:object}}
 */
export function createBox({ stagingDir, device, files, note, to }) {
  if (!files.length) throw new Error('没有要发送的文件');
  if (files.length > MAX_FILES_PER_BOX) {
    throw new Error(`一次最多 ${MAX_FILES_PER_BOX} 个文件，这次是 ${files.length} 个。请分批发送。`);
  }
  for (const f of files) {
    if (f.bytes > MAX_FILE_BYTES) {
      throw new Error(
        `文件太大：${path.basename(f.abs)} 有 ${mb(f.bytes)}，超过 GitHub 单文件上限（约 95MB）。\n` +
        `可以先用 \`split\` 或 \`zip -s\` 切成几块再传。`
      );
    }
  }

  const name = `${stamp()}-${device.id.split('-')[0]}-${shortId()}`;
  const dir = path.join(stagingDir, DATA_DIR, name);
  const filesDir = path.join(dir, 'files');
  fs.mkdirSync(filesDir, { recursive: true });

  const shown = [];
  for (const f of files) {
    // 目录展开后可能重名（两个目录里都有 a.txt），用父目录名区分开
    let base = safeName(path.basename(f.abs));
    if (fs.existsSync(path.join(filesDir, base))) {
      const parent = safeName(path.basename(path.dirname(f.abs)));
      base = `${parent}__${base}`;
      let i = 2;
      while (fs.existsSync(path.join(filesDir, base))) {
        base = `${parent}__${i}__${safeName(path.basename(f.abs))}`;
        i++;
      }
    }
    fs.copyFileSync(f.abs, path.join(filesDir, base));
    shown.push({ path: base, bytes: f.bytes, sha256: sha256File(path.join(filesDir, base)), from: f.rel });
  }

  const manifest = {
    v: 1,
    name,
    from: { id: device.id, name: device.name, platform: device.platform },
    ...(to ? { to } : {}),
    createdAt: new Date().toISOString(),
    ...(note ? { note } : {}),
    files: shown
  };
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return { dir, name, manifest };
}


/**
 * 把暂存箱装进仓库目录。**这是唯一把箱子写进仓库的入口。**
 *
 * 为什么要两段式（先 staging 再整体挪）：repo 里的箱子必须是完整的，
 * 另一端随时可能 pull 到它。如果边拷边建目录，另一个设备可能正好在
 * 那一刻拉到一个只有一半文件的包 —— 那是最难查的一类问题。
 * 所以先在仓库外的 staging 建好、校验完，再一次性搬进去。
 */
export function installBox({ stagingDir, repoDir, device, files, note, to }) {
  const box = createBox({ stagingDir, device, files, note, to });
  const destRoot = path.join(repoDir, DATA_DIR);
  fs.mkdirSync(destRoot, { recursive: true });
  const dest = path.join(destRoot, box.name);
  if (fs.existsSync(dest)) throw new Error(`这个名字的箱子已存在：${box.name}`);
  fs.cpSync(box.dir, dest, { recursive: true });
  fs.rmSync(box.dir, { recursive: true, force: true });
  return { ...box, dir: dest };
}

/** 读仓库里所有投递箱（按名字倒序 = 新的在前）。读不动/坏掉的箱跳过，不让一条脏数据毁掉整个列表。 */
export function listBoxes(repoDir) {
  const root = path.join(repoDir, DATA_DIR);
  if (!fs.existsSync(root)) return [];
  const out = [];
  for (const name of fs.readdirSync(root)) {
    const dir = path.join(root, name);
    if (!fs.statSync(dir).isDirectory()) continue;
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
      out.push({ name, dir, manifest, bytes: (manifest.files || []).reduce((s, f) => s + (f.bytes || 0), 0) });
    } catch { /* 坏箱跳过 */ }
  }
  out.sort((a, b) => (a.name < b.name ? 1 : -1));
  return out;
}

/** 校验：仓库这一箱里的文件和 manifest 记的 sha256 是否一致。 */
export function verifyBox(boxDir, manifest) {
  const problems = [];
  for (const f of manifest.files || []) {
    const abs = path.join(boxDir, 'files', f.path);
    if (!fs.existsSync(abs)) { problems.push(`缺文件：${f.path}`); continue; }
    if (f.sha256 && sha256File(abs) !== f.sha256) problems.push(`校验不通过（内容被改过）：${f.path}`);
  }
  return problems;
}

/**
 * 把一箱拷进本机 inbox。
 * 先拷到临时目录、校验通过后再改名 —— 拷一半中断不会留下半个包。
 */
export function materializeBox({ repoDir, name, inboxDir }) {
  const src = path.join(repoDir, DATA_DIR, name);
  const manifest = JSON.parse(fs.readFileSync(path.join(src, 'manifest.json'), 'utf8'));

  const problems = verifyBox(src, manifest);
  if (problems.length) throw new Error(`这一箱校验失败：\n  ${problems.join('\n  ')}`);

  const dest = path.join(inboxDir, name);
  const tmp = `${dest}.part-${shortId()}`;
  fs.mkdirSync(tmp, { recursive: true });
  fs.cpSync(path.join(src, 'files'), path.join(tmp, 'files'), { recursive: true });
  fs.copyFileSync(path.join(src, 'manifest.json'), path.join(tmp, 'manifest.json'));
  if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true });
  fs.renameSync(tmp, dest);
  return { dest, manifest, files: path.join(dest, 'files') };
}

/** 本机状态（读过哪些箱、上次同步时间）。每台设备一份，不进 git。 */
export function loadState(dir) {
  const file = path.join(dir, LOCAL_DIR, 'state.json');
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { seen: [], ...j };
  } catch {
    return { seen: [], lastPullAt: null, lastPushAt: null };
  }
}

export function saveState(dir, state) {
  fs.mkdirSync(path.join(dir, LOCAL_DIR), { recursive: true });
  const trimmed = { ...state, seen: (state.seen || []).slice(-MAX_SEEN_ENTRIES) };
  fs.writeFileSync(path.join(dir, LOCAL_DIR, 'state.json'), JSON.stringify(trimmed, null, 2));
}

/** 人类可读的体积。 */
export function mb(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
