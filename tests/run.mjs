// 端到端测试：用本地 bare 仓库模拟两台设备，验证真实往返。
//
// 为什么不 mock git：这个项目的全部风险都在"两端真的走 git 会怎样"上
// （冲突、rebase、时区、文件名、大文件）。mock 掉 git 就等于没测。
// 所以这里起一个真实的 bare 仓库当远端，两个目录当手机和电脑。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findGit, git, remoteUrl } from '../src/git.js';
import { initRelay, pushRelay, pullRelay, relayStatus, scanBoxDirs } from '../src/relay.js';
import {
  createBox, installBox, expandPaths, listBoxes, materializeBox, sha256File, verifyBox
} from '../src/box.js';
import { deviceId, safeName, stamp, looksLikeRelay, relayDirKind } from '../src/config.js';

const GIT = findGit();
if (!GIT) {
  console.error('找不到 git，无法跑端到端测试。装上 git 再试。');
  process.exit(1);
}

// 下面三条回归用例要打的是 CLI 层（闸门、clean 的取舍都在 bin/relay.js 里），
// 所以必须真的把 CLI 当子进程跑一遍 —— 只调 src 的函数测不到命令行的行为。
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * 跑一条 relay 命令，返回 {code, out}（stdout 和 stderr 合在一起，方便断言）。
 * 用子进程而不是 import：要验的是"用户敲这条命令会发生什么"。
 */
function runCli(args, { cwd = tmpRoot } = {}) {
  const r = spawnSync(process.execPath, [path.join(REPO_ROOT, 'bin', 'relay.js'), ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 180000,
    env: { ...process.env }
  });
  return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
}

/** 远端 bare 仓库里现在有几个箱（看的是远端，不是本地镜像）。 */
function remoteBoxNames(remote) {
  const r = git(['--git-dir', remote, 'ls-tree', '-d', '--name-only', 'main', 'boxes/']);
  if (!r.ok) return [];
  return r.out.split('\n').filter(Boolean).map((l) => path.basename(l.trim()));
}

const queue = [];
const test = (name, fn) => queue.push([name, fn]);

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-test-'));
let n = 0;
const newDir = (p = 'd') => path.join(tmpRoot, `${p}${++n}`);

/** 起一个 bare 仓库当"远端"，返回它的本地路径（git 可以直接当远端地址用）。 */
function makeRemote() {
  const dir = newDir('remote');
  fs.mkdirSync(dir, { recursive: true });
  const r = git(['init', '--bare', '-b', 'main', dir]);
  assert.ok(r.ok, `bare init 失败：${r.err}`);
  return dir;
}

/** 两台设备各自建一个中转站，指向同一个远端。 */
function twoDevices() {
  const remote = makeRemote();
  const phoneDir = newDir('phone');
  const pcDir = newDir('pc');
  fs.mkdirSync(phoneDir, { recursive: true });
  fs.mkdirSync(pcDir, { recursive: true });
  const phone = deviceId(phoneDir);
  const pc = deviceId(pcDir);
  initRelay({ dir: phoneDir, remote, device: phone });
  initRelay({ dir: pcDir, remote, device: pc });
  return { remote, phoneDir, pcDir, phone, pc };
}

/** 造一个测试文件。 */
function makeFile(dir, name, content) {
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, name);
  fs.writeFileSync(p, content);
  return p;
}

/** 投递一个文件（走正规入口 installBox）。 */
function deliver(dir, device, files, extra = {}) {
  return installBox({
    stagingDir: path.join(dir, '.relay-staging'),
    repoDir: dir,
    device,
    files: expandPaths(files),
    note: extra.note || null,
    to: extra.to || null
  });
}

/** 在某台设备的 inbox 里找有没有这个文件名。 */
function inboxHas(dir, filename) {
  const root = path.join(dir, 'inbox');
  if (!fs.existsSync(root)) return null;
  for (const boxName of fs.readdirSync(root)) {
    if (boxName.includes('.part-')) continue;
    const filesDir = path.join(root, boxName, 'files');
    if (!fs.existsSync(filesDir)) continue;
    for (const f of fs.readdirSync(filesDir)) {
      if (f === filename) return path.join(filesDir, f);
    }
  }
  return null;
}

// ---------------- 用例 ----------------

test('版本戳是 UTC 且可排序', () => {
  const a = stamp(new Date(Date.UTC(2026, 10, 4, 7, 5, 9)));
  assert.equal(a, '20261104-070509');
  const earlier = stamp(new Date(Date.UTC(2026, 10, 4, 6, 59, 59)));
  assert.ok(earlier < a, '早的时间戳必须排在前面');
});

test('文件名清洗：保留可读性，去掉 Windows 非法字符', () => {
  assert.equal(safeName('a/b:c*d?.txt'), 'a_b_c_d_.txt');
  assert.equal(safeName('报告 v2.pdf'), '报告 v2.pdf');
  assert.equal(safeName(''), 'unnamed');
  assert.equal(safeName('.hidden'), '_hidden');
});

test('设备 ID 稳定：同一个目录读两次一样，不同目录不一样', () => {
  const d1 = newDir();
  fs.mkdirSync(d1, { recursive: true });
  const a = deviceId(d1);
  const b = deviceId(d1);
  assert.equal(a.id, b.id, '同目录必须稳定，否则会把自己的包当成别人的');

  const d2 = newDir();
  fs.mkdirSync(d2, { recursive: true });
  assert.notEqual(deviceId(d2).id, a.id);
});

test('init 建出可识别的中转站结构', () => {
  const remote = makeRemote();
  const dir = newDir();
  fs.mkdirSync(dir, { recursive: true });
  initRelay({ dir, remote, device: deviceId(dir) });

  assert.ok(fs.existsSync(path.join(dir, '.git')));
  assert.ok(fs.existsSync(path.join(dir, 'boxes')));
  assert.ok(fs.existsSync(path.join(dir, '.gitignore')));
  assert.ok(looksLikeRelay(dir), 'init 出来的目录应能被 looksLikeRelay 认出');

  for (const p of ['.relay-local/state.json', 'inbox/x/manifest.json', '.relay-staging/boxes/x']) {
    const r = git(['check-ignore', p], { cwd: dir });
    assert.ok(r.ok, `${p} 必须被 gitignore`);
  }
});

test('send → pull：文件原样到达另一端（含中文名和二进制）', () => {
  const { phoneDir, pcDir, phone } = twoDevices();
  const src = newDir('src');
  const f1 = makeFile(src, '报告 2026.txt', '这是一个中文文件名的测试\n第二行');
  const f2 = makeFile(src, 'blob.bin', Buffer.from([0, 1, 2, 255, 254, 128, 7]));

  const box = deliver(phoneDir, phone, [f1, f2], { note: '给电脑的' });
  assert.equal(box.manifest.files.length, 2);

  pushRelay({ dir: phoneDir, message: 'test push' });

  const r = pullRelay({ dir: pcDir });
  assert.equal(r.newBoxes.length, 1, '电脑端应该收到 1 个包');

  const got = r.newBoxes[0];
  assert.ok(!got.error, `不该有校验错误：${got.error}`);
  assert.equal(got.manifest.note, '给电脑的');

  const got1 = path.join(got.files, '报告 2026.txt');
  const got2 = path.join(got.files, 'blob.bin');
  assert.ok(fs.existsSync(got1), '中文名文件应存在');
  assert.ok(fs.existsSync(got2), '二进制文件应存在');
  assert.equal(fs.readFileSync(got1, 'utf8'), '这是一个中文文件名的测试\n第二行');
  assert.deepEqual([...fs.readFileSync(got2)], [0, 1, 2, 255, 254, 128, 7]);

  assert.equal(sha256File(got1), sha256File(f1));
  assert.equal(sha256File(got2), sha256File(f2));
});

test('双向：同一时刻两边各发一个，互不冲突，都能拿到对方的', () => {
  const { phoneDir, pcDir, phone, pc } = twoDevices();
  const a = newDir('a');
  const b = newDir('b');

  deliver(phoneDir, phone, [makeFile(a, 'from-phone.txt', 'phone says hi')]);
  deliver(pcDir, pc, [makeFile(b, 'from-pc.txt', 'pc says hi')]);

  pushRelay({ dir: phoneDir, message: 'phone' });
  pushRelay({ dir: pcDir, message: 'pc' }); // 内部先 rebase 再推，不该冲突

  pullRelay({ dir: phoneDir });
  pullRelay({ dir: pcDir });

  assert.equal(listBoxes(phoneDir).length, 2, '手机端应有 2 个包');
  assert.equal(listBoxes(pcDir).length, 2, '电脑端应有 2 个包');

  assert.ok(inboxHas(phoneDir, 'from-pc.txt'), '手机应收到电脑发的文件');
  assert.ok(inboxHas(pcDir, 'from-phone.txt'), '电脑应收到手机发的文件');
});

test('重复 pull 幂等：不会把同一个包再落一遍', () => {
  const { phoneDir, pcDir, phone } = twoDevices();
  const s = newDir('s');
  deliver(phoneDir, phone, [makeFile(s, 'x.txt', 'hello')]);
  pushRelay({ dir: phoneDir });

  const r1 = pullRelay({ dir: pcDir });
  assert.equal(r1.newBoxes.length, 1);

  const r2 = pullRelay({ dir: pcDir });
  assert.equal(r2.newBoxes.length, 0, '第二次拉不该再报新包');

  const dirs = fs.readdirSync(path.join(pcDir, 'inbox')).filter((d) => !d.includes('.part-'));
  assert.equal(dirs.length, 1, 'inbox 里只该有一个目录，不能重复落地');
});

test('篡改检测：仓库里的文件被改过就拒绝落地', () => {
  const { phoneDir, pcDir, phone } = twoDevices();
  const s = newDir('s');
  deliver(phoneDir, phone, [makeFile(s, 'real.txt', '原始内容')]);
  pushRelay({ dir: phoneDir });
  const r = pullRelay({ dir: pcDir });
  const name = r.newBoxes[0].name;

  const target = path.join(pcDir, 'boxes', name, 'files', 'real.txt');
  fs.writeFileSync(target, '被篡改过的内容');

  const boxDir = path.join(pcDir, 'boxes', name);
  const manifest = JSON.parse(fs.readFileSync(path.join(boxDir, 'manifest.json'), 'utf8'));
  const problems = verifyBox(boxDir, manifest);
  assert.ok(problems.length > 0, '改了内容必须能被发现');
  assert.match(problems[0], /校验不通过/);

  assert.throws(
    () => materializeBox({ repoDir: pcDir, name, inboxDir: path.join(pcDir, 'inbox2') }),
    /校验失败/
  );
});

test('目录投递：递归展开，重名文件不会互相覆盖', () => {
  const { phone } = twoDevices();
  const root = newDir('tree');
  makeFile(path.join(root, 'a'), 'note.txt', 'A 里的');
  makeFile(path.join(root, 'b'), 'note.txt', 'B 里的');

  const files = expandPaths([root]);
  assert.equal(files.length, 2);

  const box = createBox({ stagingDir: newDir('stg'), device: phone, files });
  const names = box.manifest.files.map((f) => f.path);
  assert.equal(names.length, 2);
  assert.notEqual(names[0], names[1], '重名必须被区分开');

  const contents = names.map((p) => fs.readFileSync(path.join(box.dir, 'files', p), 'utf8'));
  assert.deepEqual(contents.sort(), ['A 里的', 'B 里的']);
});

test('不存在的路径：直接报错，不做半截事', () => {
  assert.throws(() => expandPaths(['/definitely/not/here/xyz']), /找不到这个路径/);
});

test('status 能反映领先/落后与包数量', () => {
  const { phoneDir, pcDir, phone } = twoDevices();
  const s = newDir('s');
  deliver(phoneDir, phone, [makeFile(s, 'z.txt', 'z')]);
  pushRelay({ dir: phoneDir });

  const st = relayStatus(pcDir);
  // 用 >= 而不是 ==：这个远端是两个设备共用的，前面用例留下的提交也会算进来。
  // 断言要盯"能不能看见自己还没拉的东西"，而不是精确到几。
  assert.ok(st.behind >= 1, `电脑端应至少落后 1 个提交，实际 ${st.behind}`);
  // 不能断言 ahead === 0：initRelay 自己会留下一个初始提交，
  // 那台设备可能本来就领先 1 个。这里只关心"别把落后的方向算反"。
  assert.ok(st.ahead >= 0);
  // 关键：还没 pull 的时候，本地目录里确实没有这个包，
  // 但"中转站里有几个包"问的是远端 —— 必须能给用户正确答案。
  assert.equal(st.boxes, 0, '没拉之前本地镜像里不该有包');
  assert.ok(st.remoteBoxes >= 1, `远端应至少 1 个包，实际 ${st.remoteBoxes}`);

  pullRelay({ dir: pcDir });
  const st2 = relayStatus(pcDir);
  assert.equal(st2.behind, 0, '拉完之后不该再落后');
  assert.equal(st2.boxes, 1, '拉完之后本地镜像里也应有 1 个包');
});

test('空仓库首次推送不报错（远端还没有 main 分支）', () => {
  const remote = makeRemote();
  const dir = newDir();
  fs.mkdirSync(dir, { recursive: true });
  const dev = deviceId(dir);
  initRelay({ dir, remote, device: dev });

  const s = newDir('s');
  deliver(dir, dev, [makeFile(s, 'first.txt', '第一个包')]);

  assert.doesNotThrow(() => pushRelay({ dir }), '空远端的首次推送必须成功');

  const dir2 = newDir();
  fs.mkdirSync(dir2, { recursive: true });
  initRelay({ dir: dir2, remote, device: deviceId(dir2) });
  const r = pullRelay({ dir: dir2 });
  assert.equal(r.newBoxes.length, 1);
});

test('大文件在打包前就被挡住（不留半截状态）', () => {
  const { phone } = twoDevices();
  const s = newDir('s');
  const f = makeFile(s, 'huge.bin', '');
  fs.truncateSync(f, 96 * 1024 * 1024); // 稀疏文件：不真占盘
  const files = expandPaths([f]);
  assert.throws(() => createBox({ stagingDir: newDir('stg'), device: phone, files }), /文件太大/);
});

test('空投递被拒绝：没有文件就不该产生一个空箱', () => {
  const { phoneDir, phone } = twoDevices();
  assert.throws(
    () => installBox({
      stagingDir: path.join(phoneDir, '.relay-staging'),
      repoDir: phoneDir, device: phone, files: []
    }),
    /没有要发送的文件/
  );
});


test('自己发的包不会被自己的 pull 收回到 inbox', () => {
  const { phoneDir, pcDir, phone } = twoDevices();
  const s = newDir('s');
  const f = makeFile(s, 'mine.txt', '我自己发的');

  deliver(phoneDir, phone, [f]);
  pushRelay({ dir: phoneDir });

  // 手机自己再 pull 一次：不该把自己发的东西搬回自己 inbox
  const r = pullRelay({ dir: phoneDir });
  assert.equal(r.newBoxes.length, 0, '自己发的包不该被自己收回');
  assert.equal(inboxHas(phoneDir, 'mine.txt'), null, 'inbox 里不该出现自己发的文件');

  // 但电脑端必须能正常收到
  const r2 = pullRelay({ dir: pcDir });
  assert.equal(r2.newBoxes.length, 1, '另一端必须收到');
});


test('不会把代码仓库误当成中转站', () => {
  // 造一个像代码仓库的目录（有 package.json + src/ + .git）
  const dir = newDir('proj');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"x"}');
  git(['init', '-b', 'main'], { cwd: dir });
  git(['add', '-A'], { cwd: dir });
  git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init'], { cwd: dir });

  // 它不该被认成中转站（判据只认 .relay-local/device.json）
  assert.equal(looksLikeRelay(dir), false, '有 package.json 不等于中转站');

  // 在里面 init 应该被拒绝，而不是把代码仓库污染成数据仓库
  assert.throws(
    () => initRelay({ dir, remote: makeRemote(), device: deviceId(dir) }),
    /看起来是代码仓库/
  );
});


test('init 绝不覆盖已有仓库的 origin（真实事故回归）', () => {
  const dir = newDir('existing');
  fs.mkdirSync(dir, { recursive: true });
  const other = makeRemote();
  const target = makeRemote();
  initRelay({ dir, remote: other, device: deviceId(dir) });

  // 在已经指向 other 的仓库上，再 init 到 target 必须被拒绝
  assert.throws(
    () => initRelay({ dir, remote: target, device: deviceId(dir) }),
    /指向别处的 git 远端/
  );

  // 而且 origin 必须没被改动
  assert.equal(remoteUrl(dir), other, 'origin 不能被偷偷改掉');
});

// ---------------- 三条真实场景回归（打 CLI 层） ----------------

test('回归①：在正常项目里误跑 send —— 必须报错，且不产生任何提交、不动 origin', () => {
  // 造一个标准代码项目：有 .git、有 origin、还有**未提交的改动**
  const proj = newDir('proj');
  fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'package.json'), '{"name":"my-app"}');
  fs.writeFileSync(path.join(proj, 'src', 'index.js'), 'console.log(1)\n');
  git(['init', '-b', 'main'], { cwd: proj });
  git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A'], { cwd: proj });
  git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init'], { cwd: proj });

  const projRemote = makeRemote();
  git(['remote', 'add', 'origin', projRemote], { cwd: proj });

  // 用户正在改代码，还没提交 —— 这一段是最宝贵的东西，绝不能被 relay 带走
  fs.writeFileSync(path.join(proj, 'src', 'wip.js'), '// 写了一半\n');
  fs.writeFileSync(path.join(proj, 'package.json'), '{"name":"my-app","version":"9.9.9"}');

  const headBefore = git(['rev-parse', 'HEAD'], { cwd: proj }).out.trim();
  const countBefore = git(['rev-list', '--count', 'HEAD'], { cwd: proj }).out.trim();
  const originBefore = remoteUrl(proj);

  // 用户想发一张照片，人在项目目录里，随手跑了 send
  const photo = makeFile(newDir('pic'), '照片.jpg', 'not-really-a-jpeg');
  const r = runCli(['send', photo, '--dir', proj], { cwd: proj });

  assert.notEqual(r.code, 0, `在别人项目里 send 必须失败，实际退出码 ${r.code}\n输出：${r.out}`);
  assert.match(r.out, /不是中转站/, `应该说清楚这不是中转站，实际输出：${r.out}`);

  // 一个提交都不能多
  assert.equal(
    git(['rev-list', '--count', 'HEAD'], { cwd: proj }).out.trim(),
    countBefore,
    '绝不能产生任何提交'
  );
  assert.equal(git(['rev-parse', 'HEAD'], { cwd: proj }).out.trim(), headBefore, 'HEAD 不能动');

  // 用户的未提交改动必须原样还在 working tree 里（没被 add，更没被 commit）
  assert.equal(fs.readFileSync(path.join(proj, 'src', 'wip.js'), 'utf8'), '// 写了一半\n');
  const st = git(['status', '--porcelain'], { cwd: proj }).out;
  assert.match(st, /\?\? src\/wip\.js/, 'wip.js 应该还是未跟踪状态');
  assert.match(st, /M package\.json/, 'package.json 应该还是已修改未暂存状态');
  assert.doesNotMatch(st, /^A /m, '不该有被 add 进 index 的新文件');

  // origin 不能被改成中转站地址
  assert.equal(remoteUrl(proj), originBefore, 'origin 绝不能被改动');

  // 项目里不该多出 relay 的痕迹
  assert.equal(fs.existsSync(path.join(proj, 'boxes')), false, '不该在项目里建 boxes/');
  assert.equal(
    fs.existsSync(path.join(proj, '.relay-local', 'device.json')),
    false,
    '更不该写 device.json —— 写了它，下次判定就会把自己骗过去'
  );
});

test('回归②：clean 之后又 send —— 别人发的包不能在远端消失', () => {
  const { remote, phoneDir, pcDir, phone, pc } = twoDevices();

  // A（手机）发 3 个包
  const mine = [];
  for (let i = 1; i <= 3; i++) {
    const s = newDir('a');
    mine.push(deliver(phoneDir, phone, [makeFile(s, `a${i}.txt`, `来自手机的 ${i}`)]).name);
  }
  pushRelay({ dir: phoneDir, message: 'A 发 3 个' });
  assert.equal(remoteBoxNames(remote).length, 3, '远端应有 A 的 3 个包');

  // B（电脑）拉下来
  pullRelay({ dir: pcDir });
  assert.equal(listBoxes(pcDir).length, 3, 'B 本地镜像应有 3 个包');

  // 让这 3 个箱在 B 眼里"很老"（改本地镜像的 manifest，模拟隔了很多天）
  const longAgo = new Date(Date.now() - 400 * 86400000).toISOString();
  for (const name of mine) {
    const mf = path.join(pcDir, 'boxes', name, 'manifest.json');
    const m = JSON.parse(fs.readFileSync(mf, 'utf8'));
    m.createdAt = longAgo; // 只为让 clean 判定它们过期，不动文件的 sha
    fs.writeFileSync(mf, JSON.stringify(m, null, 2));
  }

  // B 手滑（或者本来想清自己的），在 B 上跑 clean --days 30 --push
  const cl = runCli(['clean', '--days', '30', '--push', '--dir', pcDir], { cwd: pcDir });
  assert.equal(cl.code, 0, `clean 本身不该失败：${cl.out}`);
  assert.match(cl.out, /跳过 3 个别人发的包/, `必须明说跳过了别人的包，实际：${cl.out}`);

  // 关键：A 的包一个都不能少
  assert.deepEqual(
    remoteBoxNames(remote).sort(),
    [...mine].sort(),
    '别人的包必须原样留在远端'
  );
  assert.equal(listBoxes(pcDir).length, 3, 'B 本地的镜像也不该被删');

  // B 再发自己的东西（这一步以前会用 add -A 把删除一起推走）
  const s = newDir('b');
  const bBox = deliver(pcDir, pc, [makeFile(s, 'b.txt', '来自电脑的')]).name;
  pushRelay({ dir: pcDir, message: 'B 发 1 个' });

  const after = remoteBoxNames(remote);
  for (const name of mine) {
    assert.ok(after.includes(name), `B 之后的 send 把 A 的包弄没了：${name}`);
  }
  assert.ok(after.includes(bBox), 'B 自己的包应该在远端');
});

test('回归③：手动塞一个半截包（只有 files/ 没 manifest.json）—— 不能被推出去', () => {
  const { remote, phoneDir, pcDir, phone } = twoDevices();

  // 正常的一个包
  const s = newDir('s');
  const good = deliver(phoneDir, phone, [makeFile(s, 'good.txt', '完整的一包')]).name;

  // 手工塞进去的半截目录：有 files/，没 manifest.json（装配中断、或别人拷进来的）
  const half = '20260101-000000-phone-zzzzzz';
  const halfDir = path.join(phoneDir, 'boxes', half, 'files');
  fs.mkdirSync(halfDir, { recursive: true });
  fs.writeFileSync(path.join(halfDir, 'half.txt'), '只有一半');

  // 另一种坏法：有 manifest，但记的文件数跟磁盘上对不上
  const short = '20260101-000000-phone-yyyyyy';
  const shortDir = path.join(phoneDir, 'boxes', short);
  fs.mkdirSync(path.join(shortDir, 'files'), { recursive: true });
  fs.writeFileSync(path.join(shortDir, 'files', 'present.txt'), '在的');
  fs.writeFileSync(
    path.join(shortDir, 'manifest.json'),
    JSON.stringify({
      name: short,
      createdAt: new Date().toISOString(),
      from: { id: phone.id, name: phone.name },
      files: [
        { path: 'present.txt', bytes: 6, sha256: 'x' },
        { path: 'missing.txt', bytes: 6, sha256: 'y' } // 磁盘上没有
      ]
    }, null, 2)
  );

  // 推送：坏包必须一个都上不去
  const pr = git(['status', '--porcelain'], { cwd: phoneDir });
  pushRelay({ dir: phoneDir, message: 'test push' });

  const names = remoteBoxNames(remote);
  assert.ok(names.includes(good), '完整包应该推上去');
  assert.equal(names.includes(half), false, '缺 manifest.json 的半截包绝不能被推上去');
  assert.equal(names.includes(short), false, '文件数对不上的包绝不能被推上去');
  assert.equal(names.length, 1, `远端只该有那一个完整包，实际：${names.join(',')}`);

  // 而且半截包也不能被 git 跟踪（否则下一次 add 还是会带上去）
  const tracked = git(['ls-files', 'boxes'], { cwd: phoneDir }).out;
  assert.equal(tracked.includes(half), false, `半截包不该进 index：${tracked}`);
  assert.equal(tracked.includes(short), false, '不完整的包不该进 index');
  assert.ok(tracked.includes(good), '完整包应该在 index 里');

  // 另一端 pull 不该收到坏包，也不该因为坏包报错
  const r = pullRelay({ dir: pcDir });
  assert.equal(r.newBoxes.length, 1, '只该收到那个完整的包');
  assert.ok(!r.newBoxes[0].error, `完整包不该有校验错误：${r.newBoxes[0].error}`);
  assert.equal(listBoxes(pcDir).length, 1);

  // 兜底：本地半截包还在原地（我们只是不推它，没有替用户删东西）
  assert.ok(fs.existsSync(path.join(halfDir, 'half.txt')), '本地半截包应保留，等人自己收拾');
  void pr;
});

test('回归④：先跑 clean/doctor/失败的 init，再 send —— 假的中转站记号不能自己长出来', () => {
  // 这是回归①的加强版，堵的是一条"自证"链：
  //
  // deviceId() 有副作用，会写 .relay-local/device.json，而闸门正是拿
  // "device.json 存在"当"这里是中转站"的证据。于是一个普通项目里，
  // 只要跑过任何一条"先取设备身份、再失败"的命令（clean / doctor /
  // 被挡下的 init），那个目录里就凭空多了一份"这是中转站"的假记号 ——
  // 之后 send 就放行了，用户的未提交代码照样被提交并推到项目自己的 origin。
  //
  // 这一条按顺序把三条污染路径全跑一遍，最后必须仍然拒绝 send。
  const proj = newDir('proj2');
  fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'package.json'), '{"name":"my-app"}');
  fs.writeFileSync(path.join(proj, 'src', 'index.js'), 'console.log(1)\n');
  git(['init', '-b', 'main'], { cwd: proj });
  git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A'], { cwd: proj });
  git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init'], { cwd: proj });

  const projRemote = makeRemote();
  git(['remote', 'add', 'origin', projRemote], { cwd: proj });

  // 用户改了一半的代码，没提交
  fs.writeFileSync(path.join(proj, 'src', 'wip.js'), '// 写了一半\n');

  const headBefore = git(['rev-parse', 'HEAD'], { cwd: proj }).out.trim();
  const originBefore = remoteUrl(proj);
  const deviceFile = path.join(proj, '.relay-local', 'device.json');

  // ① 在普通项目里跑 clean（过去第一行就是 ctx() → deviceId() → 写出 device.json）
  runCli(['clean', '--dir', proj]);
  assert.equal(fs.existsSync(deviceFile), false, 'clean 不该在普通项目里写下 device.json');

  // ② 跑 doctor（诊断命令不该改变被诊断的对象）
  runCli(['doctor', '--dir', proj]);
  assert.equal(fs.existsSync(deviceFile), false, 'doctor 不该在普通项目里写下 device.json');

  // ③ 跑 init，它会被"看起来是代码仓库"挡下 —— 挡下之前不能先留记号
  const initR = runCli(['init', '--dir', proj]);
  assert.notEqual(initR.code, 0, 'init 在代码仓库里必须失败');
  assert.equal(fs.existsSync(deviceFile), false, '失败的 init 不该留下 device.json');

  // 到这里那个"假证据"必须一个都没有。再 send：依然要拒绝。
  const sendR = runCli(['send', path.join(proj, 'src', 'index.js'), '--dir', proj]);
  assert.notEqual(sendR.code, 0, '在普通项目里 send 必须报错退出');
  assert.match(sendR.out, /不是中转站|看起来是代码仓库/);

  // 代码和 origin 一颗字节都没动
  assert.equal(git(['rev-parse', 'HEAD'], { cwd: proj }).out.trim(), headBefore, '不能产生提交');
  assert.equal(remoteUrl(proj), originBefore, '不能改 origin');
  const st = git(['status', '--porcelain'], { cwd: proj }).out;
  assert.ok(st.includes('?? src/wip.js'), `用户的改动必须原样留着：${st}`);
  assert.equal(/^A /m.test(st), false, `绝不该有东西被 add 进 index：${st}`);
  assert.equal(fs.existsSync(path.join(proj, 'boxes')), false, '不该在项目里建 boxes/');
});

test('回归⑤：正常 init 出来的中转站仍被认出来 —— 闸门别关太死', () => {
  // 收紧闸门的风险是"把真正的中转站也挡在门外"。一个正常 init 出来的
  // 目录必须仍然被认成中转站，两台设备之间的投递必须照旧能用。
  const { phoneDir, pcDir, phone } = twoDevices();
  assert.equal(looksLikeRelay(phoneDir), true, 'init 出来的目录必须被认成中转站');
  assert.equal(relayDirKind(phoneDir), 'relay');

  const f = makeFile(newDir('gate-src'), '笔记.txt', '闸门别关太死\n');
  deliver(phoneDir, phone, [f]);
  pushRelay({ dir: phoneDir, message: 'gate test' });
  const r = pullRelay({ dir: pcDir });
  assert.equal(r.newBoxes.length, 1, '正常中转站之间的投递必须照旧可用');
  assert.ok(inboxHas(pcDir, '笔记.txt'), '文件应该到对面');
});

// ---------------- 回归⑥⑦：半截箱判据的两个稳定误报（2026-11-10 电脑端修） ----------------
//
// 这两个 bug 一个报错方向反了、一个判据写窄了，共同后果是**好箱被当成半截箱**：
// relay 打印「跳过半截箱」、不提交不推送。虽然只是 warn 不阻断，但噪音大到会掩盖真问题
// （真坏箱混在里面没人看），而且每条都冤枉手机端。
test('回归⑥：保层级的箱（文件在子目录里）不能被数成 1 个文件', () => {
  const dir = newDir('deepnest');
  fs.mkdirSync(path.join(dir, 'boxes'), { recursive: true });
  const boxName = '20260101-000000-x-deep';
  const boxDir = path.join(dir, 'boxes', boxName);
  // 还原真实踩到的形状：allinone 40 个文件散在 bench/ bin/ docs/ src/ tests/
  const layout = ['README.md', 'bin/cm.js', 'src/idf.js', 'src/upkeep.js', 'docs/numbers.json', 'tests/cases/upkeep.mjs'];
  for (const rel of layout) {
    const p = path.join(boxDir, 'files', rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, `// ${rel}\n`);
  }
  const manifest = {
    v: 1,
    name: boxName,
    from: { id: 'phone', name: 'phone', platform: 'android' },
    createdAt: new Date().toISOString(),
    files: layout.map((rel) => ({ path: rel, sha256: sha256File(path.join(boxDir, 'files', rel)) }))
  };
  fs.writeFileSync(path.join(boxDir, 'manifest.json'), JSON.stringify(manifest, null, 2));

  const { complete, broken } = scanBoxDirs(dir);
  assert.equal(broken.length, 0,
    `保层级的完整箱被误判成半截了：${broken.map((b) => b.reason).join('；')}`);
  assert.equal(complete.length, 1, '应当被认成完整箱');
});

test('回归⑦：files/manifest.json 自复制（手机端每箱都多这一个）不能算「数量不符」', () => {
  const dir = newDir('deepcopy');
  fs.mkdirSync(path.join(dir, 'boxes'), { recursive: true });
  const boxName = '20260101-000001-x-copy';
  const boxDir = path.join(dir, 'boxes', boxName);
  const filesDir = path.join(boxDir, 'files');
  fs.mkdirSync(filesDir, { recursive: true });
  fs.writeFileSync(path.join(filesDir, '回执.md'), '# 回执\n');

  const manifest = {
    v: 1,
    name: boxName,
    from: { id: 'phone', name: 'phone', platform: 'android' },
    createdAt: new Date().toISOString(),
    files: [{ path: '回执.md', sha256: sha256File(path.join(filesDir, '回执.md')) }]
  };
  const raw = JSON.stringify(manifest, null, 2);
  fs.writeFileSync(path.join(boxDir, 'manifest.json'), raw);
  // 真实形状：手机端装配时把 manifest 自己又拷了一份进 files/
  fs.writeFileSync(path.join(filesDir, 'manifest.json'), raw);

  const { complete, broken } = scanBoxDirs(dir);
  assert.equal(broken.length, 0,
    `自复制 manifest 被当成半截了：${broken.map((b) => b.reason).join('；')}`);
  assert.equal(complete.length, 1, '应当被认成完整箱');
});

test('回归⑧：真半截（manifest 有、磁盘没有）仍必须拦住', () => {
  const dir = newDir('reallyhalf');
  fs.mkdirSync(path.join(dir, 'boxes'), { recursive: true });
  const boxName = '20260101-000002-x-half';
  const boxDir = path.join(dir, 'boxes', boxName);
  const filesDir = path.join(boxDir, 'files');
  fs.mkdirSync(filesDir, { recursive: true });
  fs.writeFileSync(path.join(filesDir, '只有一个.md'), 'x\n');

  const manifest = {
    v: 1,
    name: boxName,
    from: { id: 'pc', name: 'pc', platform: 'win32' },
    createdAt: new Date().toISOString(),
    files: [
      { path: '只有一个.md', sha256: sha256File(path.join(filesDir, '只有一个.md')) },
      { path: '声明了但没拷进来.md', sha256: 'deadbeef' }
    ]
  };
  fs.writeFileSync(path.join(boxDir, 'manifest.json'), JSON.stringify(manifest, null, 2));

  const { complete, broken } = scanBoxDirs(dir);
  assert.equal(broken.length, 1, '真半截箱必须被拦（别把闸门改松了）');
  assert.equal(complete.length, 0);
  assert.ok(broken[0].reason.includes('声明了但没拷进来'), `原因要说清哪个文件缺：${broken[0].reason}`);
});

// ---------------- 回归⑨：箱子里带 .log 的文件必须真的推得上去（`.gitignore` 吃掉过） ----------------
//
// 2026-11-10 真事故：`.gitignore` 里一条裸 `*.log` 把回执箱里的实测日志一起吃掉了。
// 本地 `relay send` 一切正常、manifest 也记了 3 个文件，但 `git add` 静默跳过那个 .log，
// 推到远端只剩 2 个 —— 远端成半截箱，对面 pull 下来还校验失败，只能撤回重发。
// 所以这条用例必须走**真实 push → pull**，只查 .gitignore 文本不算数。
test('回归⑨：箱内带 .log 的文件必须原样送到另一端（.gitignore 不能吃掉箱子里的原件）', () => {
  const { phoneDir, pcDir, phone } = twoDevices();

  const srcDir = newDir('logsrc');
  const logFile = makeFile(srcDir, '实测日志-第四批四箱-20261110.log', '第一行\n第二行\n');
  const mdFile = makeFile(srcDir, '电脑回执.md', '# 回执\n');

  const box = deliver(phoneDir, phone, [logFile, mdFile], { note: '带日志的回执' });
  assert.equal(box.manifest.files.length, 2, 'manifest 应记 2 个文件');

  pushRelay({ dir: phoneDir, message: 'log box test' });
  const r = pullRelay({ dir: pcDir });
  assert.equal(r.newBoxes.length, 1, '整箱必须能过去');

  // 关键断言：.log 那个文件真的到了对面，而且字节一致（不是只剩 manifest 里的一行记录）
  const got = inboxHas(pcDir, '实测日志-第四批四箱-20261110.log');
  assert.ok(got, '.log 文件必须被推到远端 —— 它被 .gitignore 吃掉过一次，整箱变半截');
  assert.equal(fs.readFileSync(got, 'utf8'), '第一行\n第二行\n', '.log 内容必须原样，不做换行转换');
  assert.ok(inboxHas(pcDir, '电脑回执.md'), '同箱的 .md 也该在');
});

// ---------------- 跑 ----------------
const results = [];
for (const [name, fn] of queue) {
  try { await fn(); results.push([true, name]); }
  catch (e) { results.push([false, name, e.message]); }
}

let pass = 0;
for (const [good, name, err] of results) {
  if (good) { pass++; console.log(`  ✓ ${name}`); }
  else console.log(`  ✗ ${name}\n      ${err}`);
}
console.log(`\n${pass}/${results.length} 通过`);
fs.rmSync(tmpRoot, { recursive: true, force: true });
process.exit(pass === results.length ? 0 : 1);
