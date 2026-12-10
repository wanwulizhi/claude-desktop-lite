'use strict';

/**
 * Claude Desktop Lite — Electron 主进程
 *
 * 职责：
 *  1. 扫描 ~/.claude/projects/*.jsonl，提供会话列表与历史
 *  2. spawn `claude` CLI，走双向 stream-json
 *  3. 把 CLI 的 control_request(can_use_tool) 转给渲染进程弹卡片
 *  4. 把用户决定写回 stdin (control_response)
 */

const { app, BrowserWindow, ipcMain, dialog, shell, nativeTheme, session, nativeImage, screen, Notification } = require('electron');
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const readline = require('readline');

const PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PERMISSION_MODES = new Set(['default', 'acceptEdits', 'plan', 'bypassPermissions']);
const HISTORY_PAGE_SIZE = 300;
const HISTORY_CACHE_MAX = 4;
const INIT_TIMEOUT_MS = 20000;
/** 等待模型输出时，连续这么久没任何动静就先提示一次（可用环境变量缩短以便调试） */
const TURN_STALL_WARN_MS = Number(process.env.CDS_STALL_WARN_MS) || 60000;
/** 连续这么久没任何输出则视为卡死，中止本轮 */
const TURN_STALL_ABORT_MS = Number(process.env.CDS_STALL_ABORT_MS) || 180000;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const TOOL_RESULT_LIMIT = 50000;
/** 渲染进程刷新时用于恢复当前回合的事件上限（增量文本会合并，不会一 token 一条） */
const SNAPSHOT_EVENT_LIMIT = 5000;
const MAX_DIFF_PATCH = 400 * 1024;
const GIT_TIMEOUT_MS = 12000;

/** 会话列表的标题/cwd 缓存：文件 mtime+size 不变就不重读头部 */
const sessionMetaCache = new Map();
/** 已解析的历史块缓存：分页时避免反复解析整个 jsonl */
const historyCache = new Map();

let win = null;
/** 当前唯一的会话进程 */
let runtime = null; // { child, key, sessionId, cwd, resumeId }
/** 所有发往渲染进程的事件序号，用于刷新后去重 */
let eventSeq = 0;
/** 最近一轮的 Git 快照，只保留最新一轮，撤销后失效 */
let lastCheckpoint = null;

const PERF = !!process.env.CDS_PERF;
function perf(label, extra = '') {
  if (PERF) console.log(`[perf] ${label} ${extra}`);
}

// ---------------------------------------------------------------- 窗口

function windowStateFile() {
  return path.join(app.getPath('userData'), 'window-state.json');
}

/** 恢复上次窗口位置；位置不在任何显示器可见区域时只恢复尺寸 */
function loadWindowState() {
  try {
    const s = JSON.parse(fs.readFileSync(windowStateFile(), 'utf8'));
    if (!s || !Number.isFinite(s.width) || !Number.isFinite(s.height)) return {};
    const bounds = {
      width: Math.max(900, Math.round(s.width)),
      height: Math.max(600, Math.round(s.height)),
    };
    if (Number.isFinite(s.x) && Number.isFinite(s.y)) {
      const display = screen.getDisplayMatching({
        x: s.x, y: s.y, width: bounds.width, height: bounds.height,
      });
      const wa = display.workArea;
      const visible = s.x < wa.x + wa.width - 80 && s.x + bounds.width > wa.x + 80 &&
                      s.y < wa.y + wa.height - 80 && s.y + bounds.height > wa.y + 80;
      if (visible) {
        bounds.x = Math.round(s.x);
        bounds.y = Math.round(s.y);
      }
    }
    return bounds;
  } catch {
    return {};
  }
}

function saveWindowState() {
  if (!win || win.isDestroyed()) return;
  try {
    const b = win.getNormalBounds();
    fs.writeFileSync(windowStateFile(), JSON.stringify(b));
  } catch { /* ignore */ }
}

function createWindow() {
  const saved = loadWindowState();
  win = new BrowserWindow({
    width: saved.width || 1280,
    height: saved.height || 860,
    ...(saved.x !== undefined ? { x: saved.x, y: saved.y } : {}),
    minWidth: 900,
    minHeight: 600,
    show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1b1a17' : '#fbfaf7',
    autoHideMenuBar: true,
    title: 'Claude Desktop Lite',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.once('ready-to-show', () => win.show());
  win.on('close', saveWindowState);
  win.on('focus', () => { if (win && !win.isDestroyed()) win.flashFrame(false); });
  const e2e = !!(process.env.CDS_E2E || process.env.CDS_E2E_ENTER);
  const query = e2e
    ? {
        e2e: '1',
        cwd: process.cwd(),
        prompt: process.env.CDS_E2E_PROMPT || '只回复两个字：你好',
        model: process.env.CDS_E2E_MODEL || '',
        perf: process.env.CDS_PERF ? '1' : '',
        second: process.env.CDS_E2E_SECOND ? '1' : '',
        prewarm: process.env.CDS_E2E_PREWARM ? '1' : '',
        switch: process.env.CDS_E2E_SWITCH ? '1' : '',
        yolo: process.env.CDS_E2E_YOLO ? '1' : '',
        undo: process.env.CDS_E2E_UNDO ? '1' : '',
        reload: process.env.CDS_E2E_RELOAD ? '1' : '',
        queue: process.env.CDS_E2E_QUEUE ? '1' : '',
        deny: process.env.CDS_E2E_DENY ? '1' : '',
      }
    : undefined;
  if (process.env.CDS_E2E_ENTER) query.enter = '1';
  win.loadFile(
    path.join(__dirname, 'renderer', 'index.html'),
    e2e ? { query } : undefined
  );

  // 外链一律交给系统浏览器，防止点击链接后整个窗口离开 GUI
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternalSafe(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    const current = win.webContents.getURL();
    // 允许页内锚点（只有 hash 变化）
    if (url.split('#')[0] === current.split('#')[0]) return;
    e.preventDefault();
    openExternalSafe(url);
  });

  // 冒烟/端到端测试：转发渲染进程日志
  if (process.env.CDS_SMOKE || e2e) {
    win.webContents.on('console-message', (_e, level, message) => {
      console.log(`[renderer:${level}] ${message}`);
    });
    win.webContents.on('did-finish-load', () => console.log('[main] did-finish-load'));
    win.webContents.on('did-fail-load', (_e, code, desc) => console.log('[main] did-fail-load', code, desc));
    win.webContents.on('render-process-gone', (_e, details) => console.log('[main] renderer gone', JSON.stringify(details)));
  }

  // 真实按键测试：模拟输入文字并按 Enter
  if (process.env.CDS_E2E_ENTER) {
    win.webContents.on('did-finish-load', async () => {
      await new Promise((r) => setTimeout(r, 900));
      win.focus();
      win.webContents.focus();
      win.webContents.insertText('只回复两个字：你好');
      const val = await win.webContents.executeJavaScript('document.getElementById("input").value');
      console.log('[enter-test] value after insertText =', JSON.stringify(val));
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });
      console.log('[enter-test] typed and pressed Enter');
    });
  }

  // 截图（开发用）：CDS_SHOT=<png 路径>（E2E 模式下改为收到 result 后截图）
  if (process.env.CDS_SHOT && !e2e) {
    win.webContents.on('did-finish-load', async () => {
      await new Promise((r) => setTimeout(r, 1200));
      const img = await win.webContents.capturePage();
      fs.writeFileSync(process.env.CDS_SHOT, img.toPNG());
      console.log('[shot] saved', process.env.CDS_SHOT);
      app.quit();
    });
  }

  // 冒烟测试：CDS_SMOKE=1 时加载完自动退出
  if (process.env.CDS_SMOKE) {
    win.webContents.on('did-finish-load', () => {
      console.log('[smoke] renderer loaded');
      setTimeout(() => app.quit(), 3000);
    });
    win.webContents.on('did-fail-load', (_e, code, desc) => {
      console.error('[smoke] load failed', code, desc);
      app.quit();
    });
  }
}

// 测试隔离：允许用独立 userData 跑开发版，避免和正在运行的打包版抢单实例锁
if (process.env.CDS_USER_DATA) {
  try { app.setPath('userData', process.env.CDS_USER_DATA); } catch { /* ignore */ }
}

// 单实例：第二个进程直接聚焦已有窗口，避免两个 CLI 同时写同一个会话
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });

  app.whenReady().then(async () => {
    if (process.platform === 'win32') app.setAppUserModelId('com.claudedesktoplite.app');

    // 渲染进程不需要摄像头/麦克风等权限；只允许剪贴板写入（代码复制按钮）
    const allowedPermissions = new Set(['clipboard-sanitized-write']);
    session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
      callback(allowedPermissions.has(permission));
    });
    session.defaultSession.setPermissionCheckHandler((_wc, permission) => allowedPermissions.has(permission));

    // 开发用：清空应用偏好（localStorage）
    if (process.env.CDS_RESET_PREFS) {
      try { await session.defaultSession.clearStorageData({ storages: ['localstorage'] }); } catch { /* ignore */ }
      console.log('[reset] localStorage cleared');
      app.quit();
      return;
    }

    // 开发用：CDS_THEME=light|dark 强制主题（截图测试）
    if (process.env.CDS_THEME) nativeTheme.themeSource = process.env.CDS_THEME;
    createWindow();
  });
}

app.on('web-contents-created', (_e, contents) => {
  contents.on('will-attach-webview', (e) => e.preventDefault());
});

app.on('window-all-closed', () => {
  stopRuntime();
  if (process.platform !== 'darwin') app.quit();
});
app.on('before-quit', stopRuntime);

function send(type, data = {}) {
  const ev = { type, ...data, seq: ++eventSeq };

  // 只缓存“当前进行中的回合”，供渲染进程刷新后恢复；完成后由历史文件接管
  if (runtime?.turnActive) {
    const events = runtime.turnEvents;
    const last = events[events.length - 1];
    if (type === 'stream' && data.phase === 'delta' &&
        last?.type === 'stream' && last.phase === 'delta') {
      last.text += data.text;
    } else {
      events.push(ev);
      if (events.length > SNAPSHOT_EVENT_LIMIT) {
        events.splice(0, events.length - SNAPSHOT_EVENT_LIMIT);
      }
    }
  }

  if (type === 'status') {
    if (runtime) runtime.status = data.state;
    if (win && !win.isDestroyed()) {
      if (data.state === 'waiting-permission' && !win.isFocused()) win.flashFrame(true);
      else if (data.state === 'running' || data.state === 'ready' || data.state === 'idle') {
        win.flashFrame(false);
      }
    }
  }

  if (win && !win.isDestroyed()) win.webContents.send('chat:event', ev);
}

/** 窗口不在前台时弹系统通知；点击回到窗口 */
let lastNotify = { key: '', at: 0 };
function notifyUser(title, body) {
  if (!win || win.isDestroyed() || win.isFocused()) return;
  const now = Date.now();
  const key = `${title}|${body}`;
  if (lastNotify.key === key && now - lastNotify.at < 2000) return;
  lastNotify = { key, at: now };
  if (!Notification.isSupported()) return;
  const note = new Notification({ title, body });
  note.on('click', () => {
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });
  note.show();
}

// ---------------------------------------------------------------- Git 快照
//
// 每轮开始前用临时 index 把整个工作区写成一个 tree，回合结束后再写一次。
// 两个 tree 相减就是"这一轮改了什么"，不需要往用户分支加 commit，也不动真实 index。

function runGit(cwd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile('git', args, {
      cwd,
      env: { ...process.env, ...(opts.env || {}) },
      timeout: opts.timeout || GIT_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 32 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      resolve({
        ok: !error,
        stdout: stdout || '',
        stderr: stderr || '',
        error: error ? (error.message || String(error)) : null,
      });
    });
  });
}

async function gitRepoRoot(cwd) {
  if (!cwd) return null;
  const r = await runGit(cwd, ['rev-parse', '--show-toplevel']);
  return r.ok ? r.stdout.trim() || null : null;
}

/** 用临时 index 抓取工作区快照；返回 tree SHA，失败返回 null */
async function snapshotWorktree(root) {
  const indexFile = path.join(
    os.tmpdir(),
    `cds-index-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  const env = { GIT_INDEX_FILE: indexFile };
  try {
    let r = await runGit(root, ['read-tree', 'HEAD'], { env });
    if (!r.ok) r = await runGit(root, ['read-tree', '--empty'], { env });
    if (!r.ok) return null;

    r = await runGit(root, ['add', '-A'], { env, timeout: 20000 });
    if (!r.ok) return null;

    r = await runGit(root, ['write-tree'], { env });
    return r.ok ? r.stdout.trim() || null : null;
  } finally {
    fs.promises.unlink(indexFile).catch(() => {});
  }
}

/** 解析 `git diff --name-status -z` */
function parseNameStatus(raw) {
  const parts = String(raw || '').split('\0');
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const status = parts[i];
    if (!status) continue;
    if (status[0] === 'R' || status[0] === 'C') {
      const oldPath = parts[++i];
      const newPath = parts[++i];
      if (newPath) out.push({ status: status[0], oldPath, path: newPath });
    } else {
      const p = parts[++i];
      if (p) out.push({ status: status[0], path: p });
    }
  }
  return out;
}

function parseNumstat(raw) {
  const map = new Map();
  for (const line of String(raw || '').split('\n')) {
    const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
    if (!m) continue;
    map.set(m[3], {
      additions: m[1] === '-' ? 0 : Number(m[1]),
      deletions: m[2] === '-' ? 0 : Number(m[2]),
    });
  }
  return map;
}

async function createTurnCheckpoint(cwd) {
  // 新一轮开始后，上一轮的撤销立即失效
  lastCheckpoint = null;
  const root = await gitRepoRoot(cwd);
  if (!root) return null;
  const baselineTree = await snapshotWorktree(root);
  if (!baselineTree) return null;
  return {
    id: `turn-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    root,
    baselineTree,
  };
}

/** 回合结束后计算本轮改动；只有仍属于当前回合时才允许撤销 */
async function finishTurnCheckpoint(rt) {
  const cp = rt?.checkpoint;
  if (!cp) return;
  if (rt.turnDiffBusy) return; // 保留 checkpoint，下一个 result 再算
  rt.checkpoint = null;
  rt.turnDiffBusy = true;
  try {
    const afterTree = await snapshotWorktree(cp.root);
    if (!afterTree || afterTree === cp.baselineTree) return;

    const [names, nums, patch] = await Promise.all([
      runGit(cp.root, ['diff', '--name-status', '-z', cp.baselineTree, afterTree]),
      runGit(cp.root, ['diff', '--numstat', cp.baselineTree, afterTree]),
      runGit(cp.root, ['diff', '--no-color', cp.baselineTree, afterTree], { timeout: 20000 }),
    ]);
    if (!names.ok) return;

    const entries = parseNameStatus(names.stdout);
    if (!entries.length) return;
    // 切了会话或已经开了新回合时，旧回合的卡片不再插入当前对话
    const sameTurn = !rt.currentTurnId || rt.currentTurnId === cp.id;
    const stillCurrent = (!runtime || runtime === rt) && sameTurn;
    if (!stillCurrent) return;
    const numMap = parseNumstat(nums.stdout);
    const files = entries.map((e) => ({
      path: e.path,
      oldPath: e.oldPath,
      status: e.status,
      additions: numMap.get(e.path)?.additions || 0,
      deletions: numMap.get(e.path)?.deletions || 0,
    }));
    lastCheckpoint = {
      id: cp.id,
      root: cp.root,
      baselineTree: cp.baselineTree,
      afterTree,
      createdAt: Date.now(),
    };

    const fullPatch = patch.ok ? patch.stdout : '';
    const patchText = fullPatch.slice(0, MAX_DIFF_PATCH);
    send('turn-diff', {
      id: cp.id,
      sessionId: rt.sessionId || null,
      files,
      patch: patchText,
      patchTruncated: fullPatch.length > patchText.length,
      canUndo: stillCurrent,
    });
  } finally {
    rt.turnDiffBusy = false;
  }
}

function safeWorktreePath(root, rel) {
  if (typeof rel !== 'string' || !rel) return null;
  const rootAbs = path.resolve(root);
  const abs = path.resolve(rootAbs, rel);
  const inside = path.relative(rootAbs, abs);
  if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) return null;
  return abs;
}

async function restoreFromTree(root, tree, rel) {
  if (!safeWorktreePath(root, rel)) return;
  await runGit(root, ['restore', `--source=${tree}`, '--worktree', '--', rel]);
}

async function removeAddedFile(root, rel) {
  const abs = safeWorktreePath(root, rel);
  if (!abs) return;
  // 先清掉 index 里可能存在的记录，再删工作区文件
  await runGit(root, ['rm', '--cached', '--ignore-unmatch', '-q', '--', rel]);
  await fs.promises.rm(abs, { force: true }).catch(() => {});
}

async function undoTurn(id) {
  const cp = lastCheckpoint;
  if (!cp || cp.id !== id) return { ok: false, error: '这一轮的改动已不可撤销' };

  const res = await runGit(cp.root, ['diff', '--name-status', '-z', cp.baselineTree, cp.afterTree]);
  if (!res.ok) return { ok: false, error: '读取改动失败' };

  for (const e of parseNameStatus(res.stdout)) {
    if (e.status === 'A' || e.status === 'C') {
      await removeAddedFile(cp.root, e.path);
    } else if (e.status === 'R') {
      await removeAddedFile(cp.root, e.path);
      await restoreFromTree(cp.root, cp.baselineTree, e.oldPath);
    } else {
      // M / D / T：从基线 tree 恢复工作区文件
      await restoreFromTree(cp.root, cp.baselineTree, e.path);
    }
  }

  lastCheckpoint = null;
  send('turn-diff-undone', { id });
  return { ok: true };
}

/** 只允许 http(s) 外链交给系统浏览器 */
function openExternalSafe(url) {
  try {
    const u = new URL(url);
    if (u.protocol === 'http:' || u.protocol === 'https:') shell.openExternal(url);
  } catch { /* ignore invalid URL */ }
}

// ---------------------------------------------------------------- 会话扫描

/** 只读文件头部，避免把几百 MB 的 jsonl 全读进来 */
function readHead(file, bytes = 96 * 1024) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    const n = fs.readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, n).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

const IMAGE_MEDIA = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
};

function mediaTypeFor(file) {
  return IMAGE_MEDIA[path.extname(file).toLowerCase()] || null;
}

function walkMarkdown(dir, prefix = '') {
  const out = [];
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }

  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const full = path.join(dir, e.name);
    const nextPrefix = prefix ? `${prefix}:${e.name}` : e.name;
    if (e.isDirectory()) {
      out.push(...walkMarkdown(full, nextPrefix));
    } else if (e.name.endsWith('.md')) {
      out.push({ name: nextPrefix.replace(/\.md$/, ''), file: full });
    }
  }
  return out;
}

function readCommandDescription(file) {
  const head = readHead(file, 8192);
  const fm = head.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fm) return '';
  const m = fm[1].match(/^description:\s*(.+)$/m);
  return m ? m[1].trim().replace(/^["']|["']$/g, '') : '';
}

/** 扫描 user(~/.claude/commands) 与 project(<cwd>/.claude/commands) 的自定义命令 */
function readSettings() {
  const file = path.join(os.homedir(), '.claude', 'settings.json');
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
}

/** 从 settings.json 的 env 里整理出可用模型 */
function listModels() {
  const env = readSettings().env || {};
  const pairs = [
    ['ANTHROPIC_MODEL', 'ANTHROPIC_MODEL_NAME'],
    ['ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL_NAME'],
    ['ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL_NAME'],
    ['ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME'],
    ['ANTHROPIC_DEFAULT_FABLE_MODEL', 'ANTHROPIC_DEFAULT_FABLE_MODEL_NAME'],
  ];

  const models = [];
  const seen = new Set();
  for (const [key, nameKey] of pairs) {
    const id = env[key];
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      label: env[nameKey] || id,
      slot: key === 'ANTHROPIC_MODEL'
        ? 'default'
        : key.replace('ANTHROPIC_DEFAULT_', '').replace('_MODEL', '').toLowerCase(),
    });
  }
  return { current: env.ANTHROPIC_MODEL || '', models };
}

function listCommands(cwd) {
  const out = [];
  const userDir = path.join(os.homedir(), '.claude', 'commands');
  for (const c of walkMarkdown(userDir)) {
    out.push({ ...c, scope: 'user', description: readCommandDescription(c.file) });
  }
  if (cwd) {
    const projectDir = path.join(cwd, '.claude', 'commands');
    for (const c of walkMarkdown(projectDir)) {
      out.push({ ...c, scope: 'project', description: readCommandDescription(c.file) });
    }
  }
  // 项目命令排前面
  out.sort((a, b) => (a.scope === b.scope ? a.name.localeCompare(b.name) : a.scope === 'project' ? -1 : 1));
  return out;
}

function textFromContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n');
}

/** 只解析文件头部，提取标题与 cwd；结果按 mtime+size 缓存 */
function parseSessionHead(full) {
  let title = '';
  let cwd = '';
  let head;
  try { head = readHead(full); } catch { return { title, cwd }; }
  for (const line of head.split('\n')) {
    if (!line) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (!cwd && rec.cwd) cwd = rec.cwd;
    if (!title && rec.type === 'user' && rec.message) {
      const t = textFromContent(rec.message.content).trim();
      // 跳过 CLI 注入的系统消息（<local-command-caveat>、<system-reminder> 等）
      if (t && !t.startsWith('<')) title = t.replace(/\s+/g, ' ').slice(0, 80);
    }
    if (cwd && title) break;
  }
  return { title, cwd };
}

function listSessions() {
  const out = [];
  if (!fs.existsSync(PROJECTS_DIR)) return out;

  let dirNames;
  try { dirNames = fs.readdirSync(PROJECTS_DIR); } catch { return out; }
  const seen = new Set();

  for (const dirName of dirNames) {
    const dir = path.join(PROJECTS_DIR, dirName);
    let st;
    try { st = fs.statSync(dir); } catch { continue; }
    if (!st.isDirectory()) continue;

    let files;
    try { files = fs.readdirSync(dir); } catch { continue; }
    for (const file of files) {
      if (!file.endsWith('.jsonl')) continue;
      const full = path.join(dir, file);
      let fst;
      try { fst = fs.statSync(full); } catch { continue; }
      if (!fst.isFile()) continue;
      seen.add(full);

      const cached = sessionMetaCache.get(full);
      let meta;
      if (cached && cached.mtime === fst.mtimeMs && cached.size === fst.size) {
        meta = cached;
      } else {
        meta = { ...parseSessionHead(full), mtime: fst.mtimeMs, size: fst.size };
        sessionMetaCache.set(full, meta);
      }

      out.push({
        id: file.replace(/\.jsonl$/, ''),
        cwd: meta.cwd,
        title: meta.title || file,
        mtime: fst.mtimeMs,
      });
    }
  }

  // 清掉已删除会话的缓存
  for (const key of sessionMetaCache.keys()) {
    if (!seen.has(key)) sessionMetaCache.delete(key);
  }

  out.sort((a, b) => b.mtime - a.mtime);
  return out.slice(0, 300);
}

/** 把一条 jsonl 记录映射成渲染块；push 由调用方决定是否截断 */
function appendHistoryRecord(rec, push, onCwd) {
  if (rec.cwd) onCwd(rec.cwd);
  if (rec.isSidechain) return;
  if (rec.type !== 'user' && rec.type !== 'assistant') return;

  const content = rec.message && rec.message.content;
  if (!content) return;

  if (typeof content === 'string') {
    // 跳过 CLI 注入的系统文本
    if (rec.type === 'user' && content.trim().startsWith('<')) return;
    push({ kind: rec.type === 'user' ? 'user' : 'assistant', text: content });
    return;
  }
  if (!Array.isArray(content)) return;

  for (const b of content) {
    if (!b || !b.type) continue;
    if (b.type === 'text' && b.text.trim()) {
      if (rec.type === 'user' && b.text.trim().startsWith('<')) continue;
      push({ kind: rec.type === 'user' ? 'user' : 'assistant', text: b.text });
    } else if (b.type === 'tool_use') {
      push({ kind: 'tool_use', id: b.id, name: b.name, input: b.input });
    } else if (b.type === 'tool_result') {
      const full = textFromContent(b.content);
      push({
        kind: 'tool_result',
        toolUseId: b.tool_use_id,
        isError: !!b.is_error,
        text: full.slice(0, TOOL_RESULT_LIMIT),
        truncated: full.length > TOOL_RESULT_LIMIT,
        totalLength: full.length,
      });
    } else if (b.type === 'thinking' && b.thinking) {
      push({
        kind: 'thinking',
        text: b.thinking.slice(0, TOOL_RESULT_LIMIT),
        truncated: b.thinking.length > TOOL_RESULT_LIMIT,
      });
    }
  }
}

function findCwdInHead(file) {
  try {
    for (const line of readHead(file, 8192).split('\n')) {
      if (!line) continue;
      try {
        const rec = JSON.parse(line);
        if (rec.cwd) return rec.cwd;
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return '';
}

/**
 * 解析整个会话文件并按 mtime+size 缓存。
 * 分页只在这份数组上切片，避免每次「加载更早」都重新解析 10MB 的 jsonl。
 */
async function parseHistoryFile(file) {
  const st = fs.statSync(file);
  const cached = historyCache.get(file);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached;
  }

  const items = [];
  let cwd = '';
  // 最近一次请求实际带上的上下文 token 数（input + cache read + cache write）
  let contextTokens = 0;
  const push = (item) => items.push(item);
  const onCwd = (value) => { cwd = value; };

  try {
    const rl = readline.createInterface({
      input: fs.createReadStream(file, { encoding: 'utf8' }),
      crlfDelay: Infinity,
    });
    for await (const line of rl) {
      if (!line.trim()) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      const u = rec.type === 'assistant' ? rec.message?.usage : null;
      if (u) {
        const total = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
        if (total > 0) contextTokens = total;
      }
      if (rec.type === 'system' && rec.subtype === 'compact_boundary' && rec.compact_metadata) {
        const post = rec.compact_metadata.post_tokens;
        if (Number.isFinite(post)) contextTokens = post;
      }
      appendHistoryRecord(rec, push, onCwd);
    }
  } catch { /* 返回已经解析的部分 */ }

  if (!cwd) cwd = findCwdInHead(file);

  const entry = { mtimeMs: st.mtimeMs, size: st.size, items, cwd, contextTokens };
  historyCache.set(file, entry);
  if (historyCache.size > HISTORY_CACHE_MAX) {
    historyCache.delete(historyCache.keys().next().value);
  }
  return entry;
}

/** 在 ~/.claude/projects 的各子目录下按会话 ID 定位 jsonl；ID 已做白名单校验 */
function findSessionFile(sessionId) {
  if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) return null;
  if (!fs.existsSync(PROJECTS_DIR)) return null;

  let dirNames;
  try { dirNames = fs.readdirSync(PROJECTS_DIR); } catch { return null; }
  for (const dirName of dirNames) {
    const full = path.join(PROJECTS_DIR, dirName, `${sessionId}.jsonl`);
    try {
      if (fs.statSync(full).isFile()) return full;
    } catch { /* not here */ }
  }
  return null;
}

/**
 * 分页读取会话历史。
 *  - 不传 before：返回最后一页
 *  - 传 before：返回 nextBefore 之前的一页
 */
async function loadHistory(sessionId, opts = {}) {
  const empty = { id: sessionId, cwd: '', items: [], hasMore: false, nextBefore: 0, total: 0, contextTokens: 0 };
  if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) return empty;
  const file = findSessionFile(sessionId);
  if (!file) return empty;

  let entry;
  try { entry = await parseHistoryFile(file); } catch { return empty; }

  const total = entry.items.length;
  const limitRaw = Number.parseInt(opts?.limit, 10);
  const limit = Math.min(Math.max(Number.isFinite(limitRaw) ? limitRaw : HISTORY_PAGE_SIZE, 1), 1000);

  const beforeRaw = typeof opts?.before === 'number'
    ? opts.before
    : Number.parseInt(opts?.before, 10);
  const before = Number.isInteger(beforeRaw)
    ? Math.min(Math.max(beforeRaw, 0), total)
    : total;

  const start = Math.max(0, before - limit);
  return {
    id: sessionId,
    cwd: entry.cwd,
    items: entry.items.slice(start, before),
    hasMore: start > 0,
    nextBefore: start,
    total,
    contextTokens: entry.contextTokens || 0,
  };
}

// ---------------------------------------------------------------- 删除会话

/** CLI 为每个会话生成的派生数据（文件历史、环境快照等） */
const SESSION_SIDECAR_DIRS = [
  path.join(os.homedir(), '.claude', 'file-history'),
  path.join(os.homedir(), '.claude', 'session-env'),
];

function runtimeUsesSession(sessionId) {
  return !!runtime && (runtime.sessionId === sessionId || runtime.resumeId === sessionId);
}

/** 停止当前 CLI 进程并等待退出；Windows 上进程仍持有文件句柄时无法删除 */
function stopRuntimeAndWait(timeoutMs = 1500) {
  const child = runtime?.child;
  if (!child) { stopRuntime(); return Promise.resolve(); }

  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    child.once('exit', done);
    stopRuntime();
  });
}

/** 优先丢进回收站；失败时重试，最后降级为永久删除 */
async function trashOrUnlink(file) {
  let lastErr;
  for (let i = 0; i < 3; i++) {
    try {
      await shell.trashItem(file);
      return 'trash';
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 120));
    }
  }
  try {
    await fs.promises.unlink(file);
    return 'unlink';
  } catch (err) {
    lastErr = err;
  }
  throw lastErr;
}

async function deleteSession(sessionId, title) {
  if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) {
    return { ok: false, error: '无效的会话 ID' };
  }

  const file = findSessionFile(sessionId);
  if (!file) return { ok: false, error: '会话文件不存在，可能已被删除' };

  if (win && !win.isDestroyed()) {
    const choice = await dialog.showMessageBox(win, {
      type: 'warning',
      buttons: ['取消', '删除'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      title: '删除对话',
      message: '确定要删除这个对话吗？',
      detail: `“${String(title || sessionId).slice(0, 120)}”\n\n会话文件会被移到回收站。`,
    });
    if (choice.response !== 1) return { ok: false, canceled: true };
  }

  // 先停掉正在写这个会话的 CLI，避免文件被占用或被重新创建
  if (runtimeUsesSession(sessionId)) await stopRuntimeAndWait();

  let mode;
  try {
    mode = await trashOrUnlink(file);
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }

  sessionMetaCache.delete(file);
  historyCache.delete(file);

  // 清理派生数据；失败不影响主流程
  const projectDir = path.dirname(file);
  const sidecars = [
    path.join(projectDir, sessionId), // 子代理 transcript 等
    ...SESSION_SIDECAR_DIRS.map((dir) => path.join(dir, sessionId)),
  ];
  for (const p of sidecars) {
    try {
      const st = await fs.promises.lstat(p);
      if (st.isDirectory()) await fs.promises.rm(p, { recursive: true, force: true });
      else await fs.promises.unlink(p);
    } catch { /* 不存在或无法删除 */ }
  }

  return { ok: true, trashed: mode === 'trash' };
}

// ---------------------------------------------------------------- CLI 进程

function stopRuntime() {
  if (!runtime?.child) { runtime = null; return; }
  const { child } = runtime;
  if (runtime.initTimer) {
    clearTimeout(runtime.initTimer);
    runtime.initTimer = null;
  }
  disarmStall(runtime);
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else {
      child.kill('SIGTERM');
    }
  } catch { /* ignore */ }
  runtime = null;
  send('status', { state: 'idle' });
}

/** 向当前 CLI 进程写一行 JSON；进程已退出/管道已断开时安全返回 false */
function writeStdin(payload) {
  const stdin = runtime?.child?.stdin;
  if (!stdin || stdin.destroyed || !stdin.writable) return false;
  try {
    stdin.write(JSON.stringify(payload) + '\n');
    return true;
  } catch {
    return false;
  }
}

/**
 * CLI 在收到第一条用户消息之前不会发 init（预热进程可以一直空闲），
 * 所以超时只能从写入消息后开始算；否则空闲预热会被误判为初始化失败。
 */
function armInitTimeout(rt) {
  if (!rt || rt.sessionId || rt.initTimer) return;
  rt.initTimer = setTimeout(() => {
    if (runtime !== rt || rt.sessionId) return;
    send('error', { message: `Claude CLI 初始化超时（${INIT_TIMEOUT_MS / 1000} 秒），请检查登录状态或网络。` });
    stopRuntime();
  }, INIT_TIMEOUT_MS);
}

/**
 * 模型静默看门狗：awaitingModel 期间，每收到一段输出就把计时器往后推；
 * 工具执行、等待用户授权时不算静默，直接清除。
 * 避免 API 请求挂起时界面永远停在「运行中」。
 */
function disarmStall(rt) {
  if (!rt) return;
  if (rt.stallTimer) {
    clearTimeout(rt.stallTimer);
    rt.stallTimer = null;
  }
  rt.stallWarned = false;
}

function armStall(rt) {
  if (!rt || !rt.turnActive || runtime !== rt || !rt.awaitingModel) return;
  if (rt.stallTimer) clearTimeout(rt.stallTimer);
  rt.stallWarned = false;
  rt.stallTimer = setTimeout(() => stallTick(rt), TURN_STALL_WARN_MS);
}

function stallTick(rt) {
  if (runtime !== rt || !rt.turnActive || !rt.awaitingModel) return;
  rt.stallTimer = null;
  if (!rt.stallWarned) {
    // 先提示，不打断：慢模型可能只是首字慢
    rt.stallWarned = true;
    send('stall', { seconds: TURN_STALL_WARN_MS / 1000 });
    rt.stallTimer = setTimeout(() => stallTick(rt), TURN_STALL_ABORT_MS - TURN_STALL_WARN_MS);
    return;
  }
  rt.stallWarned = false;
  send('error', {
    message: `模型已连续 ${TURN_STALL_ABORT_MS / 1000} 秒没有任何输出，已中止本轮。` +
      '已生成的内容都在会话记录里，可以重新发送消息继续。',
  });
  stopRuntime();
}

function startRuntime({ cwd, resumeId, permissionMode }) {
  if (resumeId && (typeof resumeId !== 'string' || !SESSION_ID_RE.test(resumeId))) {
    send('error', { message: '无效的会话 ID，已取消启动。' });
    return { ok: false, error: '无效的会话 ID' };
  }

  const workdir = cwd || os.homedir();
  try {
    if (!fs.statSync(workdir).isDirectory()) throw new Error('not a directory');
  } catch {
    send('error', { message: `工作目录不存在：${workdir}` });
    return { ok: false, error: '工作目录不存在' };
  }

  const wanted = PERMISSION_MODES.has(permissionMode) ? permissionMode : 'default';
  const key = `${workdir}|${resumeId || ''}`;

  if (runtime && runtime.key === key && runtime.child && !runtime.child.killed) {
    if (runtime.permissionMode === wanted) return { ok: true, reused: true };

    // 非 bypass 模式可以热切换，避免重启丢失会话
    if (!(wanted === 'bypassPermissions' && !runtime.launchedBypass)) {
      if (writeStdin({
        type: 'control_request',
        request_id: `setmode-${Date.now()}`,
        request: { subtype: 'set_permission_mode', mode: wanted },
      })) {
        runtime.permissionMode = wanted;
        return { ok: true, reused: true, modeChanged: true };
      }
    }
    // 切到 bypass 需要带危险参数重启
  }

  stopRuntime();

  // 与官方 VS Code 扩展相同的启动方式
  const args = [
    '--output-format', 'stream-json',
    '--input-format', 'stream-json',
    '--verbose',
    '--permission-prompt-tool', 'stdio',
    // 逐字流式：CLI 会额外发出 stream_event 增量
    '--include-partial-messages',
  ];
  if (resumeId) args.push('--resume', resumeId);

  // 权限模式：bypassPermissions 必须在启动时用危险参数
  if (wanted === 'bypassPermissions') {
    args.push('--dangerously-skip-permissions');
  } else if (wanted !== 'default') {
    args.push('--permission-mode', wanted);
  }

  const spawnAt = Date.now();
  let child;
  try {
    child = spawn('claude', args, {
      cwd: workdir,
      // Windows 上 claude 是 .cmd shim，必须走 shell 才能解析
      shell: process.platform === 'win32',
      windowsHide: true,
      env: { ...process.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (err) {
    send('error', { message: `无法启动 claude: ${err.message}` });
    return { ok: false };
  }

  runtime = {
    child,
    key,
    sessionId: resumeId || null,
    cwd: workdir,
    resumeId: resumeId || null,
    permissionMode: wanted,
    launchedBypass: wanted === 'bypassPermissions',
    initTimer: null,
    stallTimer: null,
    stallWarned: false,
    awaitingModel: false,
    status: 'starting',
    model: null,
    // 刷新恢复：保留最近一轮的事件（完成后也保留到下一轮），以及这一轮的 Git 快照
    turnActive: false,
    turnEvents: [],
    hadUserMessage: false,
    checkpoint: null,
    currentTurnId: null,
    turnDiffBusy: false,
  };
  send('status', { state: 'starting' });
  perf('spawn-called');
  child.on('spawn', () => perf('process-spawned', `+${Date.now() - spawnAt}ms pid=${child.pid}`));

  // 初始化超时由 armInitTimeout() 在首条消息写入后开始计时（预热进程不超时）

  child.on('error', (err) => {
    // 只处理当前进程；已被替换的旧进程错误不打扰新会话
    if (runtime?.child !== child) return;
    if (runtime.initTimer) { clearTimeout(runtime.initTimer); runtime.initTimer = null; }
    disarmStall(runtime);
    send('error', { message: `claude 进程错误: ${err.message}（确认 claude 在 PATH 中）` });
    send('status', { state: 'idle' });
    runtime = null;
  });

  child.on('exit', (code) => {
    // 切会话/停止后旧进程退出时不能再改新会话状态
    if (runtime?.child !== child) return;
    if (runtime.initTimer) { clearTimeout(runtime.initTimer); runtime.initTimer = null; }
    disarmStall(runtime);
    send('status', { state: 'idle', code });
    runtime = null;
  });

  // CLI 退出后写 stdin 会触发 EPIPE；不监听会直接崩主进程
  child.stdin?.on('error', (err) => {
    console.error('[claude stdin]', err.message);
  });

  // stdout: JSONL 事件流
  if (child.stdout) {
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      // 旧进程残留的 stdout 不能追加到新会话
      if (runtime?.child !== child) return;
      if (!line.trim()) return;
      let ev;
      try { ev = JSON.parse(line); } catch { return; }
      handleEvent(ev, child);
    });
  }

  // stderr: 只转发非噪声内容
  child.stderr?.on('data', (buf) => {
    if (runtime?.child !== child) return;
    const text = buf.toString('utf8').trim();
    if (text) send('stderr', { text });
  });

  return { ok: true };
}

function handleEvent(ev, child) {
  switch (ev.type) {
    case 'system': {
      if (ev.subtype === 'init') {
        perf('session-init', `+${Date.now() - (runtime?.sendAt || Date.now())}ms`);
        if (runtime) {
          if (runtime.initTimer) { clearTimeout(runtime.initTimer); runtime.initTimer = null; }
          runtime.sessionId = ev.session_id;
          if (ev.model) runtime.model = ev.model;
          // 新会话建立后，key 以真实 session id 为准，后续 start 才能复用进程
          runtime.key = `${runtime.cwd}|${ev.session_id}`;
        }
        send('session', {
          sessionId: ev.session_id,
          cwd: ev.cwd || runtime?.cwd,
          model: ev.model,
          tools: ev.tools,
        });
        send('status', { state: 'ready' });
      } else if (ev.subtype === 'compact_boundary') {
        // /compact 完成：把压缩前后的上下文大小告诉界面
        const meta = ev.compact_metadata || {};
        send('compact', {
          trigger: meta.trigger,
          preTokens: meta.pre_tokens,
          postTokens: meta.post_tokens,
          droppedTokens: meta.cumulative_dropped_tokens,
          durationMs: meta.duration_ms,
        });
      }
      break;
    }

    case 'assistant': {
      const blocks = ev.message?.content || [];
      if (runtime) {
        // 接下来要执行工具时没有模型输出可等；否则继续盯住这段静默
        const wantsTool = blocks.some((b) => b && b.type === 'tool_use');
        if (wantsTool) {
          runtime.awaitingModel = false;
          disarmStall(runtime);
        } else {
          armStall(runtime);
        }
      }
      for (const b of blocks) {
        if (b.type === 'text' && b.text) {
          send('block', { kind: 'assistant', text: b.text, messageId: ev.message?.id });
        } else if (b.type === 'tool_use') {
          send('block', { kind: 'tool_use', id: b.id, name: b.name, input: b.input });
        } else if (b.type === 'thinking' && b.thinking) {
          send('block', { kind: 'thinking', text: b.thinking });
        }
      }
      break;
    }

    case 'user': {
      const blocks = ev.message?.content;
      if (!Array.isArray(blocks)) break;
      let hasToolResult = false;
      for (const b of blocks) {
        if (b.type === 'tool_result') {
          hasToolResult = true;
          const full = textFromContent(b.content);
          send('block', {
            kind: 'tool_result',
            toolUseId: b.tool_use_id,
            isError: !!b.is_error,
            text: full.slice(0, TOOL_RESULT_LIMIT),
            truncated: full.length > TOOL_RESULT_LIMIT,
            totalLength: full.length,
          });
        }
      }
      // 工具已执行完，CLI 接下来会再请求模型；从这里开始重新计时
      if (hasToolResult) {
        if (runtime) runtime.awaitingModel = true;
        armStall(runtime);
      }
      break;
    }

    case 'result': {
      if (runtime) runtime.awaitingModel = false;
      disarmStall(runtime);
      perf('result', `+${Date.now() - (runtime?.sendAt || Date.now())}ms`);
      send('result', {
        subtype: ev.subtype,
        isError: !!ev.is_error,
        durationMs: ev.duration_ms,
        totalCostUsd: ev.total_cost_usd,
        numTurns: ev.num_turns,
        result: typeof ev.result === 'string' ? ev.result.slice(0, 2000) : undefined,
      });
      notifyUser(ev.is_error ? 'Claude 运行结束' : 'Claude 已完成本轮',
        String(ev.result || '').slice(0, 120) || '点击查看回复');
      // 保留这一轮的事件缓存：刷新发生在结果之后时，仍能完整重建最后一轮
      if (runtime) {
        const rt = runtime;
        const settledTurnId = rt.currentTurnId;
        void finishTurnCheckpoint(rt)
          .catch(() => {})
          .finally(() => send('turn-settled', { id: settledTurnId }));
      }
      send('status', { state: 'idle' });
      break;
    }

    case 'stream_event': {
      // 每段流式输出都把静默计时器往后推
      armStall(runtime);
      const e = ev.event || {};
      if (e.type === 'message_start') {
        if (runtime) runtime.streamMessageId = e.message?.id || null;
        perf('message-start', `+${Date.now() - (runtime?.sendAt || Date.now())}ms`);
        send('stream', { phase: 'start', messageId: e.message?.id || null });
      } else if (e.type === 'content_block_start' && e.content_block?.type === 'thinking') {
        // 推理模型的思考过程也是流式的，转发给界面实时展示
        send('stream', { phase: 'thinking-start' });
      } else if (e.type === 'content_block_delta' && e.delta?.type === 'thinking_delta') {
        if (e.delta.thinking) send('stream', { phase: 'thinking', text: e.delta.thinking });
      } else if (e.type === 'content_block_delta' && e.delta?.type === 'text_delta') {
        if (runtime && !runtime.firstDeltaAt) {
          runtime.firstDeltaAt = Date.now();
          perf('first-delta', `+${Date.now() - (runtime.sendAt || Date.now())}ms`);
        }
        send('stream', { phase: 'delta', text: e.delta.text });
      } else if (e.type === 'message_stop') {
        send('stream', { phase: 'stop', messageId: runtime?.streamMessageId || null });
      }
      break;
    }

    case 'control_request': {
      handleControlRequest(ev, child);
      break;
    }

    case 'control_response': {
      const r = ev.response || {};
      send('control', {
        requestId: r.request_id,
        subtype: r.subtype,
        model: r.response && r.response.model,
        mode: r.response && r.response.mode,
        error: r.error,
      });
      break;
    }

    default:
      // stream_event / 其他：MVP 暂不处理
      break;
  }
}

function handleControlRequest(ev, child) {
  const req = ev.request || {};
  if (req.subtype !== 'can_use_tool') return;

  // 在等用户授权/回答，不属于模型无响应
  if (runtime) runtime.awaitingModel = false;
  disarmStall(runtime);

  // AskUserQuestion 不是权限审批，而是模型向用户提问：
  // 必须把用户选择的答案写回 updatedInput.answers，否则工具会返回“用户未回答”。
  if (req.tool_name === 'AskUserQuestion') {
    send('question', {
      requestId: ev.request_id,
      toolUseId: req.tool_use_id,
      input: req.input || {},
      questions: (req.input && Array.isArray(req.input.questions)) ? req.input.questions : [],
      agentId: req.agent_id || req.agentId || null,
    });
    notifyUser('Claude 想问你', '有一个问题需要你回答');
    send('status', { state: 'waiting-permission' });
    return;
  }

  send('permission', {
    requestId: ev.request_id,
    toolName: req.tool_name || 'Unknown',
    input: req.input || {},
    suggestions: req.permission_suggestions || [],
    decisionReason: req.decision_reason,
    toolUseId: req.tool_use_id,
    agentId: req.agent_id || req.agentId || null,
  });
  notifyUser('Claude 等待授权', `${req.tool_name || '工具调用'} 需要你批准`);
  send('status', { state: 'waiting-permission' });
}

/** 已经回答的权限/提问不再出现在刷新恢复的事件里 */
function dropBufferedEvent(type, requestId) {
  if (!runtime?.turnEvents?.length) return;
  runtime.turnEvents = runtime.turnEvents.filter(
    (e) => !(e.type === type && e.requestId === requestId)
  );
}

/** 回答 AskUserQuestion：把选项写进 updatedInput.answers（问题文本 -> 答案） */
function sendQuestionAnswer({ requestId, toolUseId, input, answers, annotations }) {
  if (!runtime?.child?.stdin || runtime.child.stdin.destroyed) return false;
  if (typeof requestId !== 'string' || !requestId) return false;

  const cleanAnswers = {};
  if (answers && typeof answers === 'object') {
    for (const [k, v] of Object.entries(answers)) {
      if (typeof k === 'string' && typeof v === 'string' && v) cleanAnswers[k] = v;
    }
  }
  const cleanAnnotations = {};
  if (annotations && typeof annotations === 'object') {
    for (const [k, v] of Object.entries(annotations)) {
      if (typeof k !== 'string' || !v || typeof v !== 'object') continue;
      const note = {};
      if (typeof v.preview === 'string' && v.preview) note.preview = v.preview;
      if (typeof v.notes === 'string' && v.notes) note.notes = v.notes;
      if (Object.keys(note).length) cleanAnnotations[k] = note;
    }
  }

  const response = {
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: requestId,
      response: {
        behavior: 'allow',
        // 必须保留原 questions（工具输入 schema 要求），再合并 answers
        updatedInput: {
          ...(input && typeof input === 'object' ? input : {}),
          answers: cleanAnswers,
          ...(Object.keys(cleanAnnotations).length ? { annotations: cleanAnnotations } : {}),
        },
        toolUseID: toolUseId,
      },
    },
  };
  if (!writeStdin(response)) return false;
  dropBufferedEvent('question', requestId);
  if (runtime) runtime.awaitingModel = true;
  armStall(runtime);
  send('status', { state: 'running' });
  return true;
}

function sendPermissionResponse({ requestId, approved, always, toolUseId, suggestions, input, reason }) {
  if (!runtime?.child?.stdin || runtime.child.stdin.destroyed) return;

  const note = typeof reason === 'string' ? reason.trim().slice(0, 500) : '';
  const response = approved

    ? {
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: requestId,
          response: {
            behavior: 'allow',
            updatedInput: input,
            // 选了「始终允许」：把 CLI 给出的建议回传，由 CLI 持久化
            updatedPermissions: always ? suggestions : undefined,
            toolUseID: toolUseId,
          },
        },
      }
    : {
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: requestId,
          response: {
            behavior: 'deny',
            message: note ? `用户拒绝了该操作：${note}` : '用户拒绝了该操作',
            interrupt: true,
            toolUseID: toolUseId,
          },
        },
      };

  if (writeStdin(response)) {
    dropBufferedEvent('permission', requestId);
    if (runtime) runtime.awaitingModel = true;
    armStall(runtime);
    send('status', { state: 'running' });
  }
}

function setModel(model) {
  if (typeof model !== 'string' || !model.trim() || model.length > 200) {
    return { ok: false, error: '无效的模型' };
  }
  if (!runtime?.child?.stdin || runtime.child.stdin.destroyed) {
    return { ok: false, error: '会话尚未启动' };
  }
  const requestId = `setmodel-${Date.now()}`;
  const message = {
    type: 'control_request',
    request_id: requestId,
    request: { subtype: 'set_model', model },
  };
  if (!writeStdin(message)) return { ok: false, error: '会话已结束' };
  runtime.model = model;
  return { ok: true, requestId };
}

async function setPermissionMode(mode) {
  if (!runtime) return { ok: false, error: '会话尚未启动' };

  // bypass 模式只能在启动时开启，需要带 --resume 重启进程
  if (mode === 'bypassPermissions' && !runtime.launchedBypass) {
    const cwd = runtime.cwd;
    const resumeId = runtime.sessionId || runtime.resumeId || null;
    const oldChild = runtime.child;
    stopRuntime();

    // 等旧进程真正退出，避免 taskkill 的进程树清理影响新进程
    await new Promise((resolve) => {
      if (!oldChild || oldChild.exitCode !== null) return resolve();
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      oldChild.once('exit', finish);
      setTimeout(finish, 800);
    });

    const res = startRuntime({ cwd, resumeId, permissionMode: mode });
    return { ok: !!(res && res.ok), restarted: true };
  }

  if (mode === 'bypassPermissions' && runtime.launchedBypass) {
    runtime.permissionMode = mode;
    return { ok: true };
  }

  if (!runtime.child?.stdin || runtime.child.stdin.destroyed) {
    return { ok: false, error: '会话未就绪' };
  }

  const requestId = `setmode-${Date.now()}`;
  if (!writeStdin({
    type: 'control_request',
    request_id: requestId,
    request: { subtype: 'set_permission_mode', mode },
  })) {
    return { ok: false, error: '会话已结束' };
  }
  runtime.permissionMode = mode;
  return { ok: true, requestId };
}

async function sendUserMessage(input) {
  const rt = runtime;
  if (!rt?.child?.stdin) return false;

  const raw = typeof input === 'string' ? { text: input } : (input || {});
  const text = typeof raw.text === 'string' ? raw.text : '';
  const images = Array.isArray(raw.images) ? raw.images : [];

  const content = [];
  if (text.trim()) content.push({ type: 'text', text });

  for (const image of images) {
    // 剪贴板/浏览器拖入的图片没有磁盘路径，渲染进程直接传 data URL
    if (image && typeof image === 'object') {
      const m = /^data:(image\/[^;,]+);base64,(.+)$/s.exec(image.dataUrl || '');
      if (!m) continue;
      const base64 = m[2];
      // 单张上限 20MB，避免一次性灌爆 stdin
      if (!base64 || base64.length > 28 * 1024 * 1024) continue;
      content.push({
        type: 'image',
        source: { type: 'base64', media_type: m[1], data: base64 },
      });
      continue;
    }

    const mediaType = mediaTypeFor(image);
    if (!mediaType) continue;
    try {
      const data = await fs.promises.readFile(image);
      // 读取期间可能已经切了会话
      if (runtime !== rt) return false;
      if (!data.length || data.length > MAX_IMAGE_BYTES) continue;
      content.push({
        type: 'image',
        source: { type: 'base64', media_type: mediaType, data: data.toString('base64') },
      });
    } catch { /* 跳过读不到的文件 */ }
  }

  if (!content.length) return false;
  if (runtime !== rt) return false;

  // 发送前抓一份工作区快照；不是 Git 仓库或 git 不可用时静默跳过
  const checkpoint = await createTurnCheckpoint(rt.cwd);
  if (runtime !== rt) return false;

  const payload = {
    type: 'user',
    session_id: rt.sessionId || '',
    message: { role: 'user', content },
    parent_tool_use_id: null,
  };
  if (!writeStdin(payload)) return false;

  // 从这里开始缓存事件，渲染进程刷新后可以恢复当前回合
  rt.checkpoint = checkpoint;
  rt.currentTurnId = checkpoint?.id || null;
  rt.turnActive = true;
  rt.hadUserMessage = true;
  const imageCount = content.filter((c) => c.type === 'image').length;
  rt.turnEvents = [{
    type: 'user-local',
    text: text.trim() || (imageCount ? '（图片）' : ''),
    imageCount,
    seq: ++eventSeq,
  }];

  rt.sendAt = Date.now();
  rt.firstDeltaAt = 0;
  rt.awaitingModel = true;
  armInitTimeout(rt);
  armStall(rt);
  perf('stdin-write', `chars=${text.length}`);
  send('status', { state: 'running' });
  return true;
}

// ---------------------------------------------------------------- IPC

ipcMain.handle('sessions:list', () => {
  const t = Date.now();
  const rows = listSessions();
  perf('list-sessions', `+${Date.now() - t}ms n=${rows.length}`);
  return rows;
});
ipcMain.handle('sessions:history', (_e, id, opts) => loadHistory(id, opts));
ipcMain.handle('sessions:delete', (_e, id, title) => deleteSession(id, title));

ipcMain.handle('dialog:pickFolder', async () => {
  const res = await dialog.showOpenDialog(win, {
    title: '选择项目文件夹',
    properties: ['openDirectory'],
  });
  return res.canceled ? null : res.filePaths[0];
});

ipcMain.handle('commands:list', (_e, cwd) => listCommands(cwd));
ipcMain.handle('models:list', () => listModels());
ipcMain.handle('chat:setModel', (_e, model) => setModel(model));
ipcMain.handle('chat:setPermissionMode', (_e, mode) => {
  if (!PERMISSION_MODES.has(mode)) return { ok: false, error: '无效的权限模式' };
  return setPermissionMode(mode);
});

ipcMain.handle('theme:get', () => nativeTheme.themeSource);
ipcMain.handle('theme:set', (_e, mode) => {
  if (['system', 'light', 'dark'].includes(mode)) nativeTheme.themeSource = mode;
  return nativeTheme.themeSource;
});

ipcMain.handle('files:pickImages', async () => {
  const res = await dialog.showOpenDialog(win, {
    title: '选择图片',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'] }],
  });
  return res.canceled ? [] : res.filePaths;
});

ipcMain.handle('files:toDataUrl', async (_e, file) => {
  // 只允许图片，避免渲染进程借这个通道读任意文件
  const mediaType = mediaTypeFor(file);
  if (!mediaType) return null;
  try {
    const st = await fs.promises.stat(file);
    if (!st.isFile() || st.size > MAX_IMAGE_BYTES) return null;

    // 用 nativeImage 生成缩略图，避免把整张大图 base64 塞进 DOM
    const img = nativeImage.createFromPath(file);
    if (!img.isEmpty()) {
      const { width } = img.getSize();
      const preview = width > 640 ? img.resize({ width: 640 }) : img;
      return preview.toDataURL();
    }

    const data = await fs.promises.readFile(file);
    return `data:${mediaType};base64,${data.toString('base64')}`;
  } catch {
    return null;
  }
});

ipcMain.handle('chat:start', (_e, opts) => startRuntime(opts || {}));
ipcMain.handle('chat:send', (_e, payload) => sendUserMessage(payload));
ipcMain.on('chat:permission', (_e, payload) => sendPermissionResponse(payload));
ipcMain.on('chat:answerQuestion', (_e, payload) => sendQuestionAnswer(payload || {}));
ipcMain.on('chat:stop', () => stopRuntime());

/** 渲染进程刷新后恢复：当前会话 + 进行中回合的事件 */
ipcMain.handle('chat:snapshot', () => {
  if (!runtime || !runtime.sessionId || !runtime.hadUserMessage) return null;
  const status = runtime.status || 'idle';
  return {
    sessionId: runtime.sessionId,
    cwd: runtime.cwd,
    status,
    running: status === 'starting' || status === 'running' || status === 'waiting-permission',
    model: runtime.model || null,
    permissionMode: runtime.permissionMode,
    seq: eventSeq,
    events: runtime.turnEvents.slice(),
  };
});
ipcMain.handle('chat:undoTurn', (_e, id) => undoTurn(id));

ipcMain.on('shell:openExternal', (_e, url) => openExternalSafe(url));

/** 工具卡片里的“打开文件/在资源管理器中显示”：只接受存在的绝对路径 */
async function validFilePath(p) {
  if (typeof p !== 'string' || !path.isAbsolute(p)) return false;
  try {
    const st = await fs.promises.stat(p);
    return st.isFile();
  } catch {
    return false;
  }
}

ipcMain.handle('shell:openPath', async (_e, p) => {
  if (!(await validFilePath(p))) return false;
  const err = await shell.openPath(p);
  return !err;
});

ipcMain.handle('shell:showInFolder', async (_e, p) => {
  if (!(await validFilePath(p))) return false;
  shell.showItemInFolder(p);
  return true;
});

// 端到端测试钩子（仅在 CDS_E2E=1 时由渲染进程调用）
ipcMain.on('e2e:done', async () => {
  console.log('[e2e] done');
  if (process.env.CDS_SHOT && win && !win.isDestroyed()) {
    await new Promise((r) => setTimeout(r, 600));
    const img = await win.webContents.capturePage();
    fs.writeFileSync(process.env.CDS_SHOT, img.toPNG());
    console.log('[shot] saved', process.env.CDS_SHOT);
  }
  setTimeout(() => app.quit(), 300);
});
