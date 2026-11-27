// git 封装层。
//
// 为什么所有 git 调用都走这里：
//   1) 环境差异大（手机是 Ubuntu 容器、电脑是 Windows + MSYS2），PATH 里常常没有 git，
//      只有一个隐藏在别处的 exe。探测逻辑放一处，两个平台都不会"找不到 git"。
//   2) 每次调用都要禁掉交互式提示（GIT_TERMINAL_PROMPT=0），
//      否则凭据缺失时进程会挂在那里等输入，在无头环境里就是永久卡死。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

let cachedGit = null;

/**
 * 找一个能用的 git。找不到返回 null。
 * 顺序：GIT_BIN 环境变量 → PATH 里的 git → 几个常见绝对路径（Windows 上尤其需要）。
 */
export function findGit() {
  if (cachedGit !== null) return cachedGit || null;

  const candidates = [];
  if (process.env.GIT_BIN) candidates.push(process.env.GIT_BIN);
  candidates.push('git');

  if (process.platform === 'win32') {
    const home = os.homedir();
    candidates.push(
      'C:/Program Files/Git/cmd/git.exe',
      'C:/Program Files/Git/bin/git.exe',
      path.join(home, '.dsh/profiles/desktop/node_modules/@dsh-ops/bash-win32-x64/ucrt64/bin/git.exe'),
      'C:/msys64/ucrt64/bin/git.exe'
    );
  } else {
    candidates.push('/usr/bin/git', '/usr/local/bin/git');
  }

  for (const c of candidates) {
    try {
      const r = spawnSync(c, ['--version'], { encoding: 'utf8', timeout: 10000 });
      if (r.status === 0 && /git version/i.test(r.stdout || '')) {
        cachedGit = c;
        return c;
      }
    } catch { /* 换下一个 */ }
  }
  cachedGit = '';
  return null;
}

/** 供测试注入：重置探测缓存。 */
export function resetGitCache() {
  cachedGit = null;
}

/**
 * 跑一条 git 命令。
 * @returns {{ok:boolean, out:string, err:string, code:number}}
 *   永不抛异常 —— 调用方统一看 ok，避免每处都写 try/catch。
 */
export function git(args, opts = {}) {
  const bin = findGit();
  if (!bin) return { ok: false, out: '', err: '这台设备上找不到 git 命令', code: -1 };

  const env = {
    ...process.env,
    // 无头环境必须禁掉这几样，否则会挂起等输入：
    GIT_TERMINAL_PROMPT: '0',       // 不要在终端里问账号密码
    GIT_ASKPASS: '',                // 不要弹图形化密码框
    GIT_SSH_COMMAND: 'ssh -o BatchMode=yes',
    // 手机容器里经常没有干净的用户目录，明确指定，避免 git 报警告甚至失败
    HOME: process.env.HOME || os.homedir(),
    // 中文文件名 / 中文 commit message 不要被转义成八进制，日志里要能读
    GIT_CONFIG_PARAMETERS: "'core.quotepath=false'"
  };
  // 测试用：允许把 GIT_CONFIG_GLOBAL 指到一个临时文件，不污染真机配置
  if (opts.configGlobal) env.GIT_CONFIG_GLOBAL = opts.configGlobal;

  const r = spawnSync(bin, args, {
    cwd: opts.cwd,
    env,
    encoding: 'utf8',
    timeout: opts.timeoutMs || 120000,
    maxBuffer: 32 * 1024 * 1024
  });

  if (r.error) {
    const timedOut = r.error.code === 'ETIMEDOUT' || /timed? ?out/i.test(r.error.message);
    return {
      ok: false,
      out: r.stdout || '',
      err: timedOut ? `git 超时（${opts.timeoutMs || 120000}ms）：git ${args[0]}` : r.error.message,
      code: timedOut ? -2 : -1
    };
  }
  return { ok: r.status === 0, out: r.stdout || '', err: r.stderr || '', code: r.status ?? -1 };
}

/** 跑一条 git 且失败就抛 —— 用于"必须成功否则整体中止"的步骤。 */
export function gitStrict(args, opts = {}) {
  const r = git(args, opts);
  if (!r.ok) {
    const msg = (r.err || r.out || '').trim() || `git ${args.join(' ')} 失败`;
    throw new Error(msg);
  }
  return r.out;
}

/** 这个目录是不是一个 git 工作区（含子目录）。 */
export function isGitRepo(dir) {
  if (!fs.existsSync(dir)) return false;
  const r = git(['rev-parse', '--is-inside-work-tree'], { cwd: dir, timeoutMs: 15000 });
  return r.ok && r.out.trim() === 'true';
}

/** 取当前仓库根目录（没有就返回 null）。 */
export function repoRoot(dir) {
  const r = git(['rev-parse', '--show-toplevel'], { cwd: dir, timeoutMs: 15000 });
  return r.ok ? r.out.trim() : null;
}

/** 有远端吗？有就返回地址。 */
export function remoteUrl(dir, name = 'origin') {
  const r = git(['remote', 'get-url', name], { cwd: dir, timeoutMs: 15000 });
  return r.ok ? r.out.trim() : null;
}

/**
 * 把 ERR 翻译成人话。
 * 排错占了这个项目一半的使用体验 —— 报错原文（fatal: could not read Username）
 * 对普通用户没有任何意义，必须给出"下一步做什么"。
 */
export function explain(errText) {
  const t = String(errText || '');
  if (/could not read Username|Authentication failed|terminal prompts disabled|403/i.test(t)) {
    return '这台设备还没登录 GitHub。跑一次 `relay login`，或手动执行 `gh auth login` 后重试。';
  }
  if (/Could not resolve host|Name or service not known|Temporary failure in name resolution|network is unreachable/i.test(t)) {
    return '连不上 github.com：先确认本机能不能打开网页，必要时开代理（https_proxy）。';
  }
  if (/does not appear to be a git repository|not found|Repository not found/i.test(t)) {
    return '远端的仓库不存在或没权限。确认仓库地址拼写、以及这个账号能看到它（私有仓库要登录）。';
  }
  if (/non-fast-forward|rejected|fetch first/i.test(t)) {
    return '远端有你这边没有的提交。跑 `relay pull` 合并后再 `relay send`。';
  }
  if (/exceeds GitHub's file size limit|file is too big|large files/i.test(t)) {
    return '文件太大，GitHub 单文件上限 100MB。把这个文件切成几块，或用别的通道传。';
  }
  if (/index\.lock|Unable to create .*index\.lock/i.test(t)) {
    return '有个 git 进程卡住了。删掉 .git/index.lock 再重试（确认没有别的 relay 在跑）。';
  }
  if (/detected dubious ownership/i.test(t)) {
    return 'git 认为这个目录属主可疑（常见于容器/挂载盘）。执行：git config --global --add safe.directory <中转目录>';
  }
  return null;
}
