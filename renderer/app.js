'use strict';

console.log('[renderer] app.js loaded');

const $ = (id) => document.getElementById(id);
const messagesEl = $('messages');
const inputEl = $('input');
const overlay = $('perm-overlay');

const QUERY = new URLSearchParams(location.search);
const E2E = QUERY.get('e2e') === '1';
const PERF = QUERY.get('perf') === '1';
let e2eDeltaCount = 0;
let perfSendAt = 0;
let perfFirstDeltaLogged = false;

function perfLog(label) {
  if (PERF) console.log(`[perf] ${label} +${Math.round(performance.now() - perfSendAt)}ms`);
}
if (E2E) console.log('[e2e] script start, cwd=', new URLSearchParams(location.search).get('cwd'));

let state = {
  sessionId: null,
  cwd: null,
  resumeId: null,
  running: false,
  status: 'idle',
  sessionTitle: '新会话',
  model: null,
  pendingModel: null,
  models: [],
  permissionMode: localStorage.getItem('cds.permissionMode') || 'default',
  theme: localStorage.getItem('cds.theme') || 'system',
};

const PERMISSION_MODES = [
  { id: 'default', label: '标准', desc: '每次工具调用都询问' },
  { id: 'acceptEdits', label: '接受编辑', desc: '文件修改自动通过，命令仍需确认' },
  { id: 'plan', label: '计划', desc: '只读规划，不执行修改' },
  { id: 'bypassPermissions', label: 'YOLO', desc: '跳过所有权限确认（危险）', danger: true },
];

const THEME_MODES = [
  { id: 'system', label: '跟随系统', icon: 'i-contrast' },
  { id: 'light', label: '亮色', icon: 'i-sun' },
  { id: 'dark', label: '暗色', icon: 'i-moon' },
];
let permQueue = [];
let currentPerm = null;
let questionQueue = [];
let currentQuestion = null;
// 运行中继续发送的消息先排队，等 result 后自动发出
let sendQueue = [];
// 刷新恢复：快照回放完成前先缓存实时事件，避免顺序错乱
let liveEventQueue = [];
let liveEventsReady = false;
let lastEventSeq = 0;
const toolCards = new Map();
const orphanToolResults = new Map();
let readGroup = null;
let currentTurn = null;
let turnList = [];

// 历史分页：当前页游标 + 渲染目标（加载更早时写入 fragment，避免触发滚动）
const HISTORY_PAGE_SIZE = 300;
let historyState = null; // { sessionId, before, hasMore, loading }
let renderTarget = messagesEl;
let renderAutoScroll = true;

// 流式渲染状态
let streamState = null; // { id, text, el, raf }
let lastStreamed = null; // { id, text } —— 用于和完整 assistant 消息去重

// 实时思考块：增量渲染在过程组里，完整 thinking 块到达时复用同一节点
let liveThinking = null; // { pre, text, timer }

// 附件与斜杠命令
const IMAGE_EXT = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'];
let attachments = [];
let slashCommands = [];
let slashCwd = null;
let slashItems = [];
let slashActive = 0;

// 客户端命令：由 GUI 自己实现（CLI 内建命令在 stream-json 模式下不会生效）
const CLIENT_COMMANDS = [
  { name: 'model', scope: 'client', kind: 'client', description: '切换模型（会话内即时生效）' },
  { name: 'compact', scope: 'client', kind: 'client', description: '压缩当前会话上下文（大会话续聊更快）' },
  { name: 'clear', scope: 'client', kind: 'client', description: '开始新对话（保留项目）' },
  { name: 'help', scope: 'client', kind: 'client', description: '查看可用命令' },
];

// 内置提示模板：选中后直接填入提示词（不依赖 CLI 的内建命令）
const BUILTIN_COMMANDS = [
  { name: 'summary', scope: 'builtin', description: '总结当前对话', prompt: '请用要点总结我们到目前为止的对话。' },
  { name: 'explain', scope: 'builtin', description: '说明项目结构和技术栈', prompt: '请简要说明这个项目的目录结构、技术栈和主要入口。' },
  { name: 'review', scope: 'builtin', description: '审查未提交的改动', prompt: '请审查当前工作区未提交的改动，指出潜在问题和改进点。' },
  { name: 'test', scope: 'builtin', description: '运行测试并分析失败', prompt: '运行这个项目的测试，并分析失败的用例。' },
];

function resetStream() {
  if (streamState?.renderTimer) clearTimeout(streamState.renderTimer);
  streamState = null;
  lastStreamed = null;
  if (liveThinking?.timer) clearTimeout(liveThinking.timer);
  liveThinking = null;
}

// ---------------------------------------------------------------- 工具函数

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

let toastTimer = null;
function showToast(text, isError = false) {
  const el = $('toast');
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('error', isError);
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, isError ? 6000 : 3000);
}

// GFM Markdown（marked + DOMPurify），代码高亮由 Prism 在 enhance 阶段完成
marked.setOptions({ gfm: true, breaks: true });

function renderMarkdown(text) {
  if (!text) return '';
  return DOMPurify.sanitize(marked.parse(text), { USE_PROFILES: { html: true } });
}

/** 给已插入的 Markdown 内容加：代码块外框/复制按钮、语法高亮、外链处理 */
function enhanceMarkdown(container) {
  // 点击交给 #messages 上的委托处理器，流式渲染（未 enhance）的链接也能生效
  container.querySelectorAll('a').forEach((a) => {
    a.setAttribute('target', '_blank');
    a.setAttribute('rel', 'noreferrer');
  });

  container.querySelectorAll('pre > code').forEach((code) => {
    const pre = code.parentElement;
    if (!pre || pre.parentElement?.classList.contains('code-block')) return;

    const langClass = [...code.classList].find((c) => c.startsWith('language-'));
    const lang = langClass ? langClass.replace('language-', '') : 'text';

    const wrap = document.createElement('div');
    wrap.className = 'code-block';

    const head = document.createElement('div');
    head.className = 'code-head';
    head.innerHTML = `<span class="lang">${escapeHtml(lang)}</span>`;

    const btn = document.createElement('button');
    btn.className = 'copy-btn';
    btn.textContent = '复制';
    btn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(code.textContent);
        btn.textContent = '已复制';
        setTimeout(() => { btn.textContent = '复制'; }, 1200);
      } catch { /* ignore */ }
    });
    head.appendChild(btn);

    pre.parentNode.insertBefore(wrap, pre);
    wrap.appendChild(head);
    wrap.appendChild(pre);

    if (window.Prism) {
      try { Prism.highlightElement(code); } catch { /* ignore */ }
    }
  });
}

/** 是否贴着底部（允许 80px 误差） */
function nearBottom() {
  return messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 80;
}

function updateScrollButton() {
  const btn = $('scroll-bottom');
  if (btn) btn.hidden = nearBottom();
}

function scrollBottom() {
  messagesEl.scrollTop = messagesEl.scrollHeight;
  updateScrollButton();
}

/** 过程组内部滚动：仅当用户本来就在底部时才跟随 */
function stickProcessBody(el) {
  const body = el?.closest?.('.tp-body');
  if (!body) return;
  if (body.scrollHeight - body.scrollTop - body.clientHeight < 80) {
    body.scrollTop = body.scrollHeight;
  }
}

/** 统一的消息追加入口：历史分页时写入 fragment 且不滚动 */
function appendNode(node) {
  renderTarget.appendChild(node);
  if (renderAutoScroll) scrollBottom();
}

function clearMessages() {
  messagesEl.innerHTML = '';
  toolCards.clear();
  orphanToolResults.clear();
  historyState = null;
  renderTarget = messagesEl;
  renderAutoScroll = true;
  resetTurns();
}

function showEmpty() {
  const tpl = $('empty-template');
  messagesEl.innerHTML = '';
  resetTurns();
  if (tpl) messagesEl.appendChild(tpl.content.cloneNode(true));
  bindEmptySuggestions();
}

/** 空状态里的快捷提示：填入输入框，不直接发送 */
function bindEmptySuggestions() {
  messagesEl.querySelectorAll('.suggest').forEach((btn) => {
    btn.addEventListener('click', () => {
      inputEl.value = btn.dataset.prompt || '';
      inputEl.focus();
      autoResize();
      updateSlashMenu();
    });
  });
}

function removeEmpty() {
  const empty = $('empty');
  if (empty) empty.remove();
}

function renderHistoryItem(it) {
  if (it.kind === 'user') addMessage('user', it.text);
  else if (it.kind === 'assistant') addMessage('assistant', it.text);
  else if (it.kind === 'tool_use') addToolUse(it);
  else if (it.kind === 'tool_result') addToolResult(it);
  else if (it.kind === 'thinking') addThinking(it.text, it.truncated);
}

/** 把历史块按用户消息切成“轮”，每轮一个过程组；已完成的过程组统一折叠 */
function renderHistoryItems(items, target, { autoScroll = false, openLast = false } = {}) {
  const prevTarget = renderTarget;
  const prevAuto = renderAutoScroll;
  renderTarget = target;
  renderAutoScroll = autoScroll;
  readGroup = null;

  const groups = [];
  let current = null;
  for (const it of items) {
    if (it.kind === 'user') {
      current = { user: it, items: [] };
      groups.push(current);
    } else {
      if (!current) {
        current = { user: null, items: [] };
        groups.push(current);
      }
      current.items.push(it);
    }
  }

  try {
    groups.forEach((group, index) => {
      const turn = beginTurn({ historical: true, collapsePrevious: false });
      if (group.user) addMessage('user', group.user.text);

      const hasProcess = group.items.some((it) => it.kind === 'tool_use' || it.kind === 'thinking');
      if (hasProcess) ensureProcess(turn);

      for (const it of group.items) renderHistoryItem(it);
      finalizeTurn(turn, { keepOpen: openLast && index === groups.length - 1 });
    });
  } finally {
    readGroup = null;
    renderTarget = prevTarget;
    renderAutoScroll = prevAuto;
    currentTurn = null;
  }
}

function addMessage(kind, text) {
  readGroup = null;
  removeEmpty();
  const div = document.createElement('div');
  div.className = `msg ${kind}`;
  div.innerHTML = `<div class="who">${kind === 'user' ? '你' : 'Claude'}</div>
                   <div class="bubble">${renderMarkdown(text)}</div>`;
  enhanceMarkdown(div.querySelector('.bubble'));

  const turn = ensureTurn();
  if (kind === 'user') {
    turn.el.appendChild(div);
    if (renderAutoScroll) scrollBottom();
  } else {
    appendAssistantNode(turn, div);
  }
  return div;
}

function addSystem(text, isError = false) {
  readGroup = null;
  removeEmpty();
  const div = document.createElement('div');
  div.className = `msg system${isError ? ' error' : ''}`;
  div.innerHTML = `<div class="bubble">${escapeHtml(text)}</div>`;
  appendNode(div);
}

function addThinking(text, truncated = false) {
  readGroup = null;
  removeEmpty();
  const turn = ensureTurn();
  recordActivity(turn, 'thinking');

  const div = document.createElement('div');
  div.className = 'tp-thinking';
  div.innerHTML = '<div class="tp-thinking-label">思考</div><pre></pre>';
  div.querySelector('pre').textContent = truncated
    ? `${text}\n\n…（思考内容过长，已截断）`
    : text;
  appendProcessNode(turn, div);
}

/** 思考增量开始：在过程组里建一个可增量更新的思考卡片 */
function beginLiveThinking() {
  readGroup = null;
  removeEmpty();
  const turn = ensureTurn();
  recordActivity(turn, 'thinking');

  const div = document.createElement('div');
  div.className = 'tp-thinking';
  div.innerHTML = '<div class="tp-thinking-label">思考</div><pre></pre>';
  appendProcessNode(turn, div);
  liveThinking = { pre: div.querySelector('pre'), text: '', timer: null };
}

function updateLiveThinking(text) {
  if (!liveThinking) beginLiveThinking();
  const lt = liveThinking;
  if (!lt) return;
  lt.text += text;
  if (lt.timer) return;
  // 与正文一致节流：思考也可能很长，不必每个增量都重排
  lt.timer = setTimeout(() => {
    lt.timer = null;
    lt.pre.textContent = lt.text;
    stickProcessBody(lt.pre);
    if (renderAutoScroll) scrollBottom();
  }, 80);
}

/** 完整 thinking 块到达：复用流式节点收尾，避免再插入一张重复卡片 */
function finishLiveThinking(fullText) {
  const lt = liveThinking;
  liveThinking = null;
  if (!lt) return false;
  if (lt.timer) { clearTimeout(lt.timer); lt.timer = null; }
  lt.pre.textContent = fullText || lt.text;
  stickProcessBody(lt.pre);
  if (renderAutoScroll) scrollBottom();
  return true;
}

function summarizeTool(name, input) {
  if (!input) return '';
  if (input.command) return input.command;
  if (input.file_path) return input.file_path;
  if (input.path) return input.path;
  if (input.pattern) return input.pattern;
  if (input.url) return input.url;
  const s = JSON.stringify(input);
  return s.length > 80 ? s.slice(0, 80) + '…' : s;
}

// ---------------------------------------------------------------- 工具卡片视图

const EDIT_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>';
const WRITE_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M12 13v6M9 16h6"/></svg>';
const SEARCH_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.6-3.6"/></svg>';
const TODO_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="4"/><path d="m8 12 2.5 2.5L16 9"/></svg>';
const GLOBE_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a15 15 0 0 1 0 18"/><path d="M12 3a15 15 0 0 0 0 18"/></svg>';
const TASK_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="8" width="16" height="12" rx="3"/><path d="M9 8V6a3 3 0 0 1 6 0v2"/><circle cx="9" cy="14" r="1" fill="currentColor" stroke="none"/><circle cx="15" cy="14" r="1" fill="currentColor" stroke="none"/></svg>';
const NOTEBOOK_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="3" width="14" height="18" rx="2"/><path d="M9 3v18"/><path d="M12 7h4M12 11h4"/></svg>';
const SKILL_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v18M3 12h18"/><path d="M5.6 5.6l12.8 12.8M18.4 5.6 5.6 18.4" opacity=".55"/></svg>';

const TOOL_ICONS = {
  Bash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3 3-3 3"/><path d="M13 15h4"/></svg>',
  Read: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M8 13h8M8 17h5"/></svg>',
  Edit: EDIT_ICON,
  MultiEdit: EDIT_ICON,
  Write: WRITE_ICON,
  Glob: SEARCH_ICON,
  Grep: SEARCH_ICON,
  TodoWrite: TODO_ICON,
  WebFetch: GLOBE_ICON,
  WebSearch: GLOBE_ICON,
  Task: TASK_ICON,
  Agent: TASK_ICON,
  Skill: SKILL_ICON,
  NotebookEdit: NOTEBOOK_ICON,
  default: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v8M8 12h8"/></svg>',
};

// ---------------------------------------------------------------- 单轮过程组
// 参考 DSH：一轮 = 一次用户请求 → 最终回答。thinking 和工具调用都收进同一个
// 可折叠过程组，完成后折叠为一行，最终回答留在组外。

const THINK_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/><path d="M18.5 15.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z"/></svg>';

const PROCESS_ACTIVITY = {
  thinking: { live: '思考中', done: '完成分析', icon: THINK_ICON },
  read: { live: '正在读取文件', done: '读取文件', icon: TOOL_ICONS.Read },
  readImage: { live: '正在读取图片', done: '读取图片', icon: TOOL_ICONS.Read },
  search: { live: '正在搜索代码', done: '搜索代码', icon: TOOL_ICONS.Grep },
  edit: { live: '正在修改文件', done: '修改文件', icon: TOOL_ICONS.Edit },
  write: { live: '正在写入文件', done: '写入文件', icon: TOOL_ICONS.Write },
  commands: { live: '正在执行命令', done: '执行命令', icon: TOOL_ICONS.Bash },
  code: { live: '正在运行代码', done: '运行代码', icon: TOOL_ICONS.default },
  webSearch: { live: '正在搜索网页', done: '搜索网页', icon: GLOBE_ICON },
  webFetch: { live: '正在访问网页', done: '访问网页', icon: GLOBE_ICON },
  subagents: { live: '正在协调子代理', done: '协调子代理', icon: TASK_ICON },
  plan: { live: '正在更新计划', done: '更新计划', icon: TODO_ICON },
  questions: { live: '正在提问', done: '提问', icon: TOOL_ICONS.default },
  tools: { live: '正在调用工具', done: '调用工具', icon: TOOL_ICONS.default },
  answering: { live: '正在回答', done: '回答', icon: THINK_ICON },
};

function activityForTool(name) {
  if (SHELL_TOOLS.has(name)) return 'commands';
  switch (name) {
    case 'Read': return 'read';
    case 'Glob':
    case 'Grep': return 'search';
    case 'Edit':
    case 'MultiEdit': return 'edit';
    case 'Write': return 'write';
    case 'WebSearch': return 'webSearch';
    case 'WebFetch': return 'webFetch';
    case 'Task':
    case 'Agent': return 'subagents';
    case 'TodoWrite': return 'plan';
    default: return 'tools';
  }
}

function processActivity(kind) {
  return PROCESS_ACTIVITY[kind] || PROCESS_ACTIVITY.tools;
}

function resetTurns() {
  currentTurn = null;
  turnList = [];
  readGroup = null;
}

function beginTurn({ historical = false, collapsePrevious = true } = {}) {
  if (!historical && currentTurn && !currentTurn.closed) {
    finalizeTurn(currentTurn, { failed: true });
  }
  if (collapsePrevious) {
    // 上一条已完成且用户没有手动操作过的过程组，在新一轮开始时收起
    for (const t of turnList) {
      if (t.closed && t.process && !t.process.manual && !t.process.failed) {
        setProcessOpen(t, false);
      }
    }
  }

  const el = document.createElement('div');
  el.className = 'turn';
  renderTarget.appendChild(el);
  if (renderAutoScroll) scrollBottom();

  const turn = {
    el,
    process: null,
    assistantEls: [],
    counts: new Map(),
    activityOrder: [],
    activity: 'thinking',
    startedAt: performance.now(),
    endedAt: 0,
    closed: false,
    failed: false,
    historical,
  };
  turnList.push(turn);
  currentTurn = turn;
  readGroup = null;
  return turn;
}

function ensureTurn() {
  return currentTurn || beginTurn();
}

function ensureProcess(turn) {
  if (!turn) return null;
  if (turn.process) return turn.process;

  const el = document.createElement('div');
  el.className = 'turn-process';
  el.innerHTML = `
    <button class="tp-head" type="button" aria-expanded="true">
      <span class="tp-icon" aria-hidden="true"></span>
      <span class="tp-title"></span>
      <span class="tp-chevron" aria-hidden="true">${CHEVRON_ICON}</span>
    </button>
    <div class="tp-body"></div>`;

  const process = {
    el,
    head: el.querySelector('.tp-head'),
    iconEl: el.querySelector('.tp-icon'),
    titleEl: el.querySelector('.tp-title'),
    body: el.querySelector('.tp-body'),
    open: true,
    manual: false,
    completed: false,
    failed: false,
  };
  turn.process = process;

  process.head.addEventListener('click', () => {
    process.manual = true;
    setProcessOpen(turn, !process.open);
  });

  turn.el.appendChild(el);
  // 过程组出现之前已经渲染的中间 assistant 文本，按原顺序收进来
  for (const node of turn.assistantEls) {
    if (node.parentNode === turn.el) process.body.appendChild(node);
  }

  updateProcessHeader(turn);
  return process;
}

function setProcessOpen(turn, open) {
  const process = turn?.process;
  if (!process) return;
  process.open = !!open;
  process.body.hidden = !process.open;
  process.el.classList.toggle('open', process.open);
  process.head.setAttribute('aria-expanded', String(process.open));
}

function setLiveActivity(turn, kind) {
  if (!turn || turn.closed) return;
  turn.activity = kind;
  if (turn.process && !turn.process.completed) updateProcessHeader(turn);
}

function recordActivity(turn, kind) {
  if (!turn) return;
  if (!turn.counts.has(kind)) turn.activityOrder.push(kind);
  turn.counts.set(kind, (turn.counts.get(kind) || 0) + 1);
  turn.activity = kind;
  ensureProcess(turn);
  updateProcessHeader(turn);
}

function completedProcessTitle(turn) {
  const labels = turn.activityOrder.slice(0, 3).map((kind) => processActivity(kind).done);
  let title = labels.length ? labels.join('、') : '已完成';
  if (turn.activityOrder.length > 3) title += ' 等';
  const ms = (turn.endedAt || performance.now()) - turn.startedAt;
  if (ms >= 800) title += ` · ${formatDuration(ms)}`;
  if (turn.process?.failed) title = `执行失败 · ${title}`;
  return title;
}

function updateProcessHeader(turn) {
  const process = turn?.process;
  if (!process) return;
  const kind = turn.activity || 'thinking';
  const info = processActivity(kind);
  process.iconEl.innerHTML = info.icon;
  process.titleEl.textContent = process.completed
    ? completedProcessTitle(turn)
    : `${info.live}…`;
}

function appendProcessNode(turn, node) {
  const process = ensureProcess(turn);
  if (!process) { appendNode(node); return; }
  const stick = process.body.scrollHeight - process.body.scrollTop - process.body.clientHeight < 60;
  process.body.appendChild(node);
  if (stick) process.body.scrollTop = process.body.scrollHeight;
  if (renderAutoScroll) scrollBottom();
}

function appendAssistantNode(turn, div) {
  if (!turn) return;
  const body = turn.process?.body;
  const stick = body
    ? body.scrollHeight - body.scrollTop - body.clientHeight < 80
    : false;
  const target = body || turn.el;
  target.appendChild(div);
  if (stick) body.scrollTop = body.scrollHeight;
  turn.assistantEls.push(div);
  if (!turn.historical) setLiveActivity(turn, 'answering');
  if (renderAutoScroll) scrollBottom();
}

function finalizeTurn(turn, { failed = false, keepOpen = false } = {}) {
  if (!turn || turn.closed) return;
  turn.closed = true;
  turn.endedAt = performance.now();
  turn.failed = failed || turn.failed;

  const process = turn.process;
  if (!process) return;
  process.completed = true;
  process.failed = process.failed || turn.failed;

  // 末尾连续的 assistant 文本属于最终回答，整体移到过程组外面
  const tail = [];
  let node = process.body.lastElementChild;
  while (node && node.classList.contains('msg') && node.classList.contains('assistant')) {
    tail.unshift(node);
    node = node.previousElementSibling;
  }
  if (tail.length) {
    for (const el of tail) process.body.removeChild(el);
    let ref = process.el;
    for (const el of tail) {
      ref.after(el);
      ref = el;
    }
  }

  if (!process.body.childElementCount) {
    process.el.remove();
    turn.process = null;
    if (renderAutoScroll) scrollBottom();
    return;
  }

  updateProcessHeader(turn);
  process.el.classList.toggle('failed', process.failed);
  if (process.manual) {
    setProcessOpen(turn, process.open);
  } else {
    setProcessOpen(turn, process.failed || keepOpen);
  }
  if (renderAutoScroll) scrollBottom();
}

const STATUS_ICONS = {
  ok: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 4 4L19 6"/></svg>',
  err: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 6l12 12M18 6 6 18"/></svg>',
};
const CHEVRON_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 6 6 6-6 6"/></svg>';
const CHECK_ICON = '<svg class="mi-check" viewBox="0 0 24 24" aria-hidden="true"><use href="#i-check"></use></svg>';
const SPINNER = '<span class="tool-spinner"></span>';

const SHELL_TOOLS = new Set(['Bash', 'PowerShell', 'Shell']);

function toolIcon(name) {
  if (SHELL_TOOLS.has(name)) return TOOL_ICONS.Bash;
  return TOOL_ICONS[name] || TOOL_ICONS.default;
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/** 去掉终端 ANSI 颜色/光标控制码 */
function stripAnsi(text) {
  return String(text || '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

function firstLine(text) {
  const line = String(text || '').split('\n')[0].trim();
  return line.length > 80 ? line.slice(0, 80) + '…' : line;
}

function basenameOf(p) {
  return String(p || '').split(/[\\/]/).filter(Boolean).pop() || p || '';
}

function displayPath(p) {
  if (!p) return '';
  const cwd = state.cwd;
  if (cwd) {
    const norm = String(cwd).replace(/[\\/]+$/, '');
    if (p.startsWith(norm + '\\') || p.startsWith(norm + '/')) {
      return p.slice(norm.length).replace(/^[\\/]+/, '') || p;
    }
  }
  return p;
}

function toolButton(label, onClick, title) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'tool-btn';
  btn.textContent = label;
  if (title) btn.title = title;
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    onClick(btn);
  });
  return btn;
}

async function copyWithFeedback(btn, text) {
  try {
    await navigator.clipboard.writeText(text || '');
    const old = btn.textContent;
    btn.textContent = '已复制';
    setTimeout(() => { btn.textContent = old; }, 1200);
  } catch { /* ignore */ }
}

function createToolCard({ id, name, summary }) {
  removeEmpty();
  const card = document.createElement('div');
  card.className = 'tool-card';
  if (id) card.dataset.id = id;
  card.innerHTML = `
    <div class="tool-inner">
      <div class="tool-head" role="button" tabindex="0" aria-expanded="false">
        <span class="tool-icon">${toolIcon(name)}</span>
        <span class="tool-name">${escapeHtml(name)}</span>
        <span class="tool-summary">${escapeHtml(summary || '')}</span>
        <span class="tool-meta"></span>
        <span class="tool-status running" title="运行中">${SPINNER}</span>
        <span class="tool-chevron">${CHEVRON_ICON}</span>
      </div>
      <div class="tool-body" hidden></div>
    </div>`;

  const head = card.querySelector('.tool-head');
  const body = card.querySelector('.tool-body');
  const summaryEl = card.querySelector('.tool-summary');
  const metaEl = card.querySelector('.tool-meta');
  const statusEl = card.querySelector('.tool-status');
  let expanded = false;

  const view = {
    card,
    head,
    body,
    startedAt: performance.now(),
    setSummary(text) {
      summaryEl.textContent = text || '';
      summaryEl.title = text || '';
    },
    setMeta(text) {
      metaEl.textContent = text || '';
    },
    setStatus(status) {
      statusEl.className = `tool-status ${status}`;
      statusEl.innerHTML = status === 'running' ? SPINNER : (STATUS_ICONS[status] || '');
      statusEl.title = status === 'running' ? '运行中' : status === 'ok' ? '成功' : '失败';
      card.classList.toggle('ok', status === 'ok');
      card.classList.toggle('err', status === 'err');
    },
    setExpanded(open) {
      expanded = !!open;
      body.hidden = !expanded;
      card.classList.toggle('open', expanded);
      head.setAttribute('aria-expanded', String(expanded));
    },
    isExpanded() { return expanded; },
    toggle() { view.setExpanded(!expanded); },
    setResultDuration() {
      const ms = performance.now() - view.startedAt;
      if (ms >= 50) view.setMeta(formatDuration(ms));
    },
  };

  head.addEventListener('click', () => view.toggle());
  head.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      view.toggle();
    }
  });

  appendProcessNode(ensureTurn(), card);
  return view;
}

function createBashView({ id, name, input }) {
  const command = typeof input?.command === 'string' ? input.command : '';
  const description = typeof input?.description === 'string' ? input.description : '';
  const isPowerShell = name === 'PowerShell';
  const shellLang = isPowerShell ? 'powershell' : 'bash';
  const prompt = isPowerShell ? '>' : '$';
  const view = createToolCard({ id, name, summary: description || firstLine(command) || name });

  view.body.innerHTML = `
    <div class="tool-command">
      <span class="tool-prompt">${prompt}</span>
      <pre><code class="language-${shellLang}"></code></pre>
      <span class="tool-command-actions"></span>
    </div>
    <div class="tool-output-wrap">
      <div class="tool-output-head">
        <span class="tool-output-label">输出</span>
        <span class="tool-cwd"></span>
        <span class="tool-output-meta"></span>
        <span class="tool-output-actions"></span>
      </div>
      <pre class="tool-output"><code class="tool-output-code tool-output-empty">运行中…</code></pre>
    </div>`;

  const commandCode = view.body.querySelector('.tool-command code');
  commandCode.textContent = command || '(无命令)';
  if (command && window.Prism) {
    try { Prism.highlightElement(commandCode); } catch { /* ignore */ }
  }

  const cwdEl = view.body.querySelector('.tool-cwd');
  if (state.cwd) {
    cwdEl.textContent = state.cwd;
    cwdEl.title = state.cwd;
  }

  const outputPre = view.body.querySelector('.tool-output');
  const outputCode = view.body.querySelector('.tool-output-code');
  const outputMeta = view.body.querySelector('.tool-output-meta');
  const outputActions = view.body.querySelector('.tool-output-actions');
  const commandActions = view.body.querySelector('.tool-command-actions');

  commandActions.appendChild(toolButton('复制命令', (b) => copyWithFeedback(b, command)));

  let cleanOutput = '';
  let outputExpanded = false;
  const copyOut = toolButton('复制输出', (b) => copyWithFeedback(b, cleanOutput));
  copyOut.hidden = true;
  const expandOut = toolButton('显示全部', () => {
    outputExpanded = !outputExpanded;
    outputPre.classList.toggle('expanded', outputExpanded);
    expandOut.textContent = outputExpanded ? '收起' : '显示全部';
  });
  expandOut.hidden = true;
  outputActions.append(copyOut, expandOut);

  view.setResult = ({ isError, text, truncated, totalLength }) => {
    cleanOutput = stripAnsi(text || '').replace(/\r\n/g, '\n');
    outputCode.textContent = cleanOutput || '(无输出)';
    outputCode.classList.toggle('tool-output-empty', !cleanOutput);
    const lines = cleanOutput ? cleanOutput.split('\n').length : 0;
    const bits = [];
    if (lines) bits.push(`${lines} 行`);
    if (truncated) bits.push(`已截断（共 ${totalLength} 字符）`);
    outputMeta.textContent = bits.join(' · ');
    copyOut.hidden = !cleanOutput;
    expandOut.hidden = lines <= 12;
    if (lines <= 12) {
      outputPre.classList.remove('expanded');
      outputExpanded = false;
      expandOut.textContent = '显示全部';
    }
    view.setStatus(isError ? 'err' : 'ok');
    view.setResultDuration();
    if (isError) view.setExpanded(true);
  };

  return view;
}

function createGenericView({ id, name, input }) {
  const view = createToolCard({ id, name, summary: summarizeTool(name, input) });
  view.body.innerHTML = `
    <div class="tool-generic">
      <div class="tool-generic-label">参数</div>
      <pre class="tool-input"></pre>
      <div class="tool-generic-label tool-result-label" hidden>结果</div>
      <pre class="tool-output tool-generic-output" hidden></pre>
    </div>`;
  view.body.querySelector('.tool-input').textContent = JSON.stringify(input ?? {}, null, 2);

  const outputEl = view.body.querySelector('.tool-generic-output');
  const resultLabel = view.body.querySelector('.tool-result-label');

  view.setResult = ({ isError, text }) => {
    const clean = stripAnsi(text || '');
    outputEl.textContent = clean || '(无输出)';
    outputEl.hidden = false;
    resultLabel.hidden = false;
    view.setStatus(isError ? 'err' : 'ok');
    view.setResultDuration();
    if (isError) view.setExpanded(true);
  };

  return view;
}

// ---------------------------------------------------------------- 结构化工具视图

function splitLines(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').split('\n');
}

function lineCount(text) {
  if (!text) return 0;
  return splitLines(text).length;
}

function fileHeadHtml(icon) {
  return `<div class="file-head">
    <span class="file-head-icon">${icon}</span>
    <span class="file-head-path"></span>
    <span class="file-head-meta"></span>
    <span class="file-head-actions"></span>
  </div>`;
}

function createOutputSection(container, label = '结果') {
  const wrap = document.createElement('div');
  wrap.className = 'tool-output-wrap view-result';
  wrap.hidden = true;
  wrap.innerHTML = `
    <div class="tool-output-head">
      <span class="tool-output-label">${escapeHtml(label)}</span>
      <span class="tool-output-meta"></span>
      <span class="tool-output-actions"></span>
    </div>
    <pre class="tool-output"></pre>`;
  container.appendChild(wrap);
  return {
    wrap,
    pre: wrap.querySelector('.tool-output'),
    meta: wrap.querySelector('.tool-output-meta'),
    actions: wrap.querySelector('.tool-output-actions'),
    clean: '',
  };
}

function fillOutput(section, { isError, text, truncated, totalLength }, { showOnSuccess = true } = {}) {
  const clean = stripAnsi(text || '').replace(/\r\n/g, '\n');
  section.clean = clean;
  const visible = isError || (!!clean && showOnSuccess);
  section.wrap.hidden = !visible;
  section.pre.textContent = clean || '(无输出)';
  section.pre.classList.toggle('tool-output-empty', !clean);
  const bits = [];
  if (truncated) bits.push(`已截断（共 ${totalLength} 字符）`);
  section.meta.textContent = bits.join(' · ');
  return clean;
}

function bindResult(view, section, { showOnSuccess = true } = {}) {
  section.actions.appendChild(
    toolButton('复制结果', (b) => copyWithFeedback(b, section.clean || ''))
  );
  view.setResult = (res) => {
    fillOutput(section, res, { showOnSuccess });
    view.setStatus(res.isError ? 'err' : 'ok');
    view.setResultDuration();
    if (res.isError) view.setExpanded(true);
  };
}

function renderDiffHtml(oldText, newText) {
  const oldLines = oldText ? splitLines(oldText) : [];
  const newLines = newText ? splitLines(newText) : [];
  if (!oldLines.length && !newLines.length) return '<div class="diff-empty">（无内容）</div>';

  const rows = [];
  for (const line of oldLines) {
    rows.push(`<div class="diff-line del"><span class="diff-sign">−</span><span class="diff-text">${escapeHtml(line)}</span></div>`);
  }
  for (const line of newLines) {
    rows.push(`<div class="diff-line add"><span class="diff-sign">+</span><span class="diff-text">${escapeHtml(line)}</span></div>`);
  }

  const max = 400;
  if (rows.length <= max) return rows.join('');
  return rows.slice(0, max).join('') + `<div class="diff-more">还有 ${rows.length - max} 行未显示</div>`;
}

function createEditView({ id, name, input }) {
  const filePath = typeof input?.file_path === 'string' ? input.file_path : '';
  const rawEdits = Array.isArray(input?.edits) && input.edits.length
    ? input.edits
    : [{ old_string: input?.old_string, new_string: input?.new_string, replace_all: input?.replace_all }];
  const edits = rawEdits.filter((edit) => edit
    && (typeof edit.old_string === 'string' || typeof edit.new_string === 'string'));

  const view = createToolCard({
    id,
    name,
    summary: displayPath(filePath) || basenameOf(filePath) || name,
  });
  view.body.innerHTML = `
    <div class="edit-view">
      ${fileHeadHtml(TOOL_ICONS[name] || TOOL_ICONS.Edit)}
      <div class="edit-blocks"></div>
    </div>`;

  const pathEl = view.body.querySelector('.file-head-path');
  pathEl.textContent = displayPath(filePath) || filePath || '(未指定文件)';
  pathEl.title = filePath;
  view.body.querySelector('.file-head-meta').textContent =
    `${edits.length} 处修改 · ${readLanguageLabel(filePath)}`;

  const headActions = view.body.querySelector('.file-head-actions');
  if (filePath) {
    headActions.append(
      toolButton('打开', () => window.api.openPath(filePath), '用默认程序打开'),
      toolButton('定位', () => window.api.showInFolder(filePath), '在资源管理器中显示')
    );
  }

  const blocksEl = view.body.querySelector('.edit-blocks');
  if (!edits.length) {
    blocksEl.innerHTML = '<div class="view-empty">没有可显示的修改内容。</div>';
  }

  edits.forEach((edit, index) => {
    const oldText = typeof edit.old_string === 'string' ? edit.old_string : '';
    const newText = typeof edit.new_string === 'string' ? edit.new_string : '';
    const block = document.createElement('div');
    block.className = 'edit-block';
    block.innerHTML = `
      <div class="edit-block-head">
        <span class="edit-op">${edits.length > 1 ? `修改 ${index + 1}` : '修改'}</span>
        <span class="edit-stat"><span class="del">−${lineCount(oldText)}</span> <span class="add">+${lineCount(newText)}</span></span>
        ${edit.replace_all ? '<span class="edit-badge">全部替换</span>' : ''}
        <span class="edit-block-actions"></span>
      </div>
      <div class="diff">${renderDiffHtml(oldText, newText)}</div>`;
    block.querySelector('.edit-block-actions').appendChild(
      toolButton('复制新内容', (b) => copyWithFeedback(b, newText))
    );
    blocksEl.appendChild(block);
  });

  const output = createOutputSection(view.body.querySelector('.edit-view'));
  bindResult(view, output);
  return view;
}

function createFileView({ id, name, path, content, meta, icon, language }) {
  const view = createToolCard({
    id,
    name,
    summary: displayPath(path) || basenameOf(path) || name,
  });
  view.body.innerHTML = `
    <div class="file-view">
      ${fileHeadHtml(icon)}
      <pre class="file-content"><code></code></pre>
    </div>`;

  const pathEl = view.body.querySelector('.file-head-path');
  pathEl.textContent = displayPath(path) || path || '(未指定文件)';
  pathEl.title = path;
  view.body.querySelector('.file-head-meta').textContent = meta || '';

  const actions = view.body.querySelector('.file-head-actions');
  actions.appendChild(toolButton('复制', (b) => copyWithFeedback(b, content)));
  if (path) {
    actions.append(
      toolButton('打开', () => window.api.openPath(path), '用默认程序打开'),
      toolButton('定位', () => window.api.showInFolder(path), '在资源管理器中显示')
    );
  }

  const pre = view.body.querySelector('.file-content');
  const code = pre.querySelector('code');
  if (content) {
    code.textContent = content;
    if (language && language !== 'text') {
      code.className = `language-${language}`;
      if (window.Prism && content.length < 200000) {
        try { Prism.highlightElement(code); } catch { /* ignore */ }
      }
    }
    if (lineCount(content) > 20) {
      actions.appendChild(toolButton('显示全部', (b) => {
        const expanded = pre.classList.toggle('expanded');
        b.textContent = expanded ? '收起' : '显示全部';
      }));
    }
  } else {
    pre.classList.add('file-content-empty');
    code.textContent = '(空文件)';
  }

  const output = createOutputSection(view.body.querySelector('.file-view'));
  bindResult(view, output);
  return view;
}

function createWriteView({ id, name, input }) {
  const path = typeof input?.file_path === 'string' ? input.file_path : '';
  const content = typeof input?.content === 'string' ? input.content : '';
  return createFileView({
    id,
    name,
    path,
    content,
    meta: `${lineCount(content)} 行 · ${readLanguageLabel(path)}`,
    icon: TOOL_ICONS.Write,
    language: readLanguage(path),
  });
}

function createNotebookView({ id, name, input }) {
  const path = typeof input?.notebook_path === 'string' ? input.notebook_path : '';
  const content = typeof input?.new_source === 'string' ? input.new_source : '';
  const cell = input?.cell_number != null
    ? `Cell ${input.cell_number}`
    : (input?.cell_id ? `Cell ${input.cell_id}` : 'Cell');
  return createFileView({
    id,
    name,
    path,
    content,
    meta: `${cell} · ${input?.cell_type || 'code'} · ${lineCount(content)} 行`,
    icon: TOOL_ICONS.NotebookEdit,
    language: 'python',
  });
}

function createSearchView({ id, name, input }) {
  const pattern = typeof input?.pattern === 'string' ? input.pattern : '';
  const scope = [
    input?.path,
    input?.glob ? `--glob ${input.glob}` : '',
    input?.type ? `--type ${input.type}` : '',
  ].filter(Boolean).join(' · ');

  const view = createToolCard({ id, name, summary: pattern });
  view.body.innerHTML = `
    <div class="search-view">
      <div class="search-query">
        <span class="search-icon">${toolIcon(name)}</span>
        <code class="search-pattern"></code>
        <span class="search-scope"></span>
        <span class="search-actions"></span>
      </div>
      <div class="search-meta"></div>
      <div class="search-results"></div>
    </div>`;

  view.body.querySelector('.search-pattern').textContent = pattern || '(空)';
  view.body.querySelector('.search-scope').textContent = scope;
  const resultsEl = view.body.querySelector('.search-results');
  const metaEl = view.body.querySelector('.search-meta');
  let rawOutput = '';
  view.body.querySelector('.search-actions').appendChild(
    toolButton('复制结果', (b) => copyWithFeedback(b, rawOutput))
  );

  view.setResult = ({ isError, text, truncated }) => {
    rawOutput = stripAnsi(text || '').replace(/\r\n/g, '\n').trim();
    view.setStatus(isError ? 'err' : 'ok');
    view.setResultDuration();
    resultsEl.innerHTML = '';

    if (isError) {
      resultsEl.innerHTML = `<div class="search-empty">${escapeHtml(rawOutput || '搜索失败')}</div>`;
      metaEl.textContent = '失败';
      view.setExpanded(true);
      return;
    }

    if (!rawOutput || /^No (files|matches) found/i.test(rawOutput)) {
      resultsEl.innerHTML = '<div class="search-empty">没有匹配结果</div>';
      metaEl.textContent = '0 条';
      return;
    }

    const lines = rawOutput.split('\n').filter((line) => line.trim());
    const rows = [];
    for (const line of lines) {
      if (name === 'Grep') {
        let m = /^(.+?):(\d+):(.*)$/.exec(line);
        if (m) { rows.push({ file: m[1], line: m[2], text: m[3] }); continue; }
        m = /^(.+?):(\d+)$/.exec(line);
        if (m) { rows.push({ file: m[1], line: m[2], text: '' }); continue; }
      }
      rows.push({ file: line, line: '', text: '' });
    }

    const max = 300;
    for (const row of rows.slice(0, max)) {
      const el = document.createElement('div');
      el.className = `search-row${row.text ? '' : ' file'}`;
      el.title = row.text || row.file;
      const fileEl = document.createElement('span');
      fileEl.className = 'search-file';
      fileEl.textContent = row.file;
      el.appendChild(fileEl);
      if (row.line) {
        const lineEl = document.createElement('span');
        lineEl.className = 'search-line';
        lineEl.textContent = `:${row.line}`;
        el.appendChild(lineEl);
      }
      if (row.text) {
        const textEl = document.createElement('span');
        textEl.className = 'search-text';
        textEl.textContent = row.text;
        el.appendChild(textEl);
      }
      resultsEl.appendChild(el);
    }

    if (rows.length > max) {
      const more = document.createElement('div');
      more.className = 'search-empty';
      more.textContent = `还有 ${rows.length - max} 条结果未显示`;
      resultsEl.appendChild(more);
    }

    metaEl.textContent =
      `${rows.length} ${name === 'Glob' ? '个文件' : '条结果'}${truncated ? ' · 已截断' : ''}`;
  };
  return view;
}

function createTodoView({ id, name, input }) {
  const todos = Array.isArray(input?.todos) ? input.todos : [];
  const done = todos.filter((item) => item?.status === 'completed').length;
  const view = createToolCard({
    id,
    name,
    summary: todos.length ? `${done}/${todos.length} 已完成` : '没有待办',
  });
  view.body.innerHTML = '<div class="todo-view"><div class="todo-list"></div></div>';

  const list = view.body.querySelector('.todo-list');
  if (!todos.length) {
    list.innerHTML = '<div class="view-empty">没有待办事项。</div>';
  }

  for (const todo of todos) {
    if (!todo) continue;
    const status = ['completed', 'in_progress', 'pending'].includes(todo.status)
      ? todo.status
      : 'pending';
    const item = document.createElement('div');
    item.className = `todo-item ${status}`;
    const icon = status === 'completed'
      ? STATUS_ICONS.ok
      : status === 'in_progress'
        ? '<span class="todo-dot"></span>'
        : '<span class="todo-circle"></span>';
    item.innerHTML = `<span class="todo-check">${icon}</span><span class="todo-text"></span>`;
    item.querySelector('.todo-text').textContent = todo.content || todo.activeForm || '';
    list.appendChild(item);
  }

  const output = createOutputSection(view.body.querySelector('.todo-view'));
  bindResult(view, output, { showOnSuccess: false });
  return view;
}

function createWebView({ id, name, input }) {
  const url = typeof input?.url === 'string' ? input.url : '';
  const query = typeof input?.query === 'string' ? input.query : '';
  const prompt = typeof input?.prompt === 'string' ? input.prompt : '';
  const target = url || query;

  const view = createToolCard({ id, name, summary: target });
  view.body.innerHTML = `
    <div class="web-view">
      <div class="web-query">
        <span class="web-icon">${toolIcon(name)}</span>
        <span class="web-url"></span>
        <span class="web-actions"></span>
      </div>
      <div class="web-prompt" hidden></div>
      <pre class="web-result tool-output"></pre>
    </div>`;

  view.body.querySelector('.web-url').textContent = target || '(空)';
  const promptEl = view.body.querySelector('.web-prompt');
  if (prompt) {
    promptEl.hidden = false;
    promptEl.textContent = prompt;
  }

  const actions = view.body.querySelector('.web-actions');
  if (/^https?:\/\//i.test(url)) {
    actions.appendChild(toolButton('打开', () => window.api.openExternal(url), '在浏览器中打开'));
  }
  let rawOutput = '';
  actions.appendChild(toolButton('复制结果', (b) => copyWithFeedback(b, rawOutput)));

  const resultEl = view.body.querySelector('.web-result');
  view.setResult = ({ isError, text }) => {
    rawOutput = stripAnsi(text || '').replace(/\r\n/g, '\n');
    resultEl.textContent = rawOutput || '(无输出)';
    resultEl.classList.toggle('tool-output-empty', !rawOutput);
    view.setStatus(isError ? 'err' : 'ok');
    view.setResultDuration();
    if (isError) view.setExpanded(true);
  };
  return view;
}

function createTaskView({ id, name, input }) {
  const description = typeof input?.description === 'string' ? input.description : '';
  const prompt = typeof input?.prompt === 'string' ? input.prompt : '';
  const agent = typeof input?.subagent_type === 'string' ? input.subagent_type : '';

  const view = createToolCard({
    id,
    name,
    summary: description || firstLine(prompt) || name,
  });
  view.body.innerHTML = `
    <div class="task-view">
      <div class="task-meta"></div>
      <pre class="task-prompt"></pre>
    </div>`;

  view.body.querySelector('.task-meta').textContent = agent ? `子代理：${agent}` : '子任务';
  const promptEl = view.body.querySelector('.task-prompt');
  if (prompt) promptEl.textContent = prompt;
  else promptEl.hidden = true;

  const output = createOutputSection(view.body.querySelector('.task-view'));
  bindResult(view, output);
  return view;
}

function createSkillView({ id, name, input }) {
  const skill = typeof input?.skill === 'string'
    ? input.skill
    : (typeof input?.name === 'string' ? input.name : '');
  const args = typeof input?.args === 'string'
    ? input.args
    : (input?.args != null ? JSON.stringify(input.args, null, 2) : '');

  const view = createToolCard({ id, name, summary: skill || name });
  view.body.innerHTML = `
    <div class="task-view">
      <div class="task-meta"></div>
      <pre class="task-prompt"></pre>
    </div>`;

  view.body.querySelector('.task-meta').textContent = skill ? `技能：${skill}` : '技能调用';
  const promptEl = view.body.querySelector('.task-prompt');
  if (args) promptEl.textContent = args;
  else promptEl.hidden = true;

  const output = createOutputSection(view.body.querySelector('.task-view'));
  bindResult(view, output);
  return view;
}

function readLanguage(path) {
  const ext = (String(path).match(/\.([a-z0-9]+)$/i) || [])[1]?.toLowerCase();
  const map = {
    js: 'javascript', mjs: 'javascript', cjs: 'javascript',
    ts: 'typescript', tsx: 'tsx', jsx: 'jsx',
    json: 'json', md: 'markdown', markdown: 'markdown',
    py: 'python', sh: 'bash', bash: 'bash', zsh: 'bash',
    ps1: 'powershell', yml: 'yaml', yaml: 'yaml', sql: 'sql',
    css: 'css', html: 'markup', htm: 'markup', xml: 'markup', svg: 'markup',
  };
  return map[ext] || 'text';
}

function readLanguageLabel(path) {
  const lang = readLanguage(path);
  return lang === 'text' ? 'Text' : lang[0].toUpperCase() + lang.slice(1);
}

/** CLI 的 Read 结果格式是 `行号\t内容`；匹配率足够高才按行号视图渲染 */
function parseNumberedText(text) {
  const rawLines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const lines = [];
  let matched = 0;
  for (const raw of rawLines) {
    const m = /^\s*(\d+)\t(.*)$/.exec(raw);
    if (m) {
      matched++;
      lines.push({ n: m[1], text: m[2] });
    } else {
      lines.push({ n: '', text: raw });
    }
  }
  if (matched < Math.max(1, Math.ceil(rawLines.length * 0.8))) return null;
  return { lines, code: lines.map((l) => l.text).join('\n') };
}

function updateReadSummary(group) {
  const names = [...group.entries.values()].map((e) => e.name).filter(Boolean);
  let summary = '';
  if (names.length <= 3) summary = names.join(', ');
  else summary = `${names.slice(0, 2).join(', ')} +${names.length - 2}`;
  group.card.setSummary(summary);
}

function getOrCreateReadGroup() {
  if (readGroup) return readGroup;
  const card = createToolCard({ name: 'Read', summary: '' });
  card.body.innerHTML = '<div class="read-files"></div>';
  readGroup = {
    card,
    filesEl: card.body.querySelector('.read-files'),
    entries: new Map(),
    pending: 0,
    hasError: false,
  };
  return readGroup;
}

function createReadEntry({ id, input }) {
  const group = getOrCreateReadGroup();
  const path = typeof input?.file_path === 'string'
    ? input.file_path
    : (typeof input?.path === 'string' ? input.path : '');
  const name = basenameOf(path) || '文件';

  const entry = document.createElement('div');
  entry.className = 'read-file';
  entry.dataset.id = id;
  entry.innerHTML = `
    <div class="read-file-head">
      <span class="read-file-icon">${TOOL_ICONS.Read}</span>
      <span class="read-path"></span>
      <span class="read-file-meta"></span>
      <span class="read-file-status running">${SPINNER}</span>
      <span class="read-file-actions"></span>
    </div>
    <div class="read-file-body">
      <div class="read-empty">等待读取…</div>
      <div class="read-code" hidden>
        <pre class="read-gutter" aria-hidden="true"></pre>
        <pre class="read-content"><code></code></pre>
      </div>
    </div>`;

  const pathEl = entry.querySelector('.read-path');
  pathEl.textContent = displayPath(path) || name;
  pathEl.title = path || name;

  const metaEl = entry.querySelector('.read-file-meta');
  const statusEl = entry.querySelector('.read-file-status');
  const emptyEl = entry.querySelector('.read-empty');
  const codeWrap = entry.querySelector('.read-code');
  const gutterEl = entry.querySelector('.read-gutter');
  const codeEl = entry.querySelector('.read-content code');
  const actionsEl = entry.querySelector('.read-file-actions');

  let codeText = '';
  let codeExpanded = false;

  const copyBtn = toolButton('复制', (b) => copyWithFeedback(b, codeText));
  copyBtn.hidden = true;
  const openBtn = toolButton('打开', () => {
    if (path) window.api.openPath(path).catch(() => {});
  }, '用默认程序打开');
  openBtn.hidden = !path;
  const folderBtn = toolButton('定位', () => {
    if (path) window.api.showInFolder(path).catch(() => {});
  }, '在资源管理器中显示');
  folderBtn.hidden = !path;
  const expandBtn = toolButton('显示全部', () => {
    codeExpanded = !codeExpanded;
    codeWrap.classList.toggle('expanded', codeExpanded);
    expandBtn.textContent = codeExpanded ? '收起' : '显示全部';
  });
  expandBtn.hidden = true;
  actionsEl.append(copyBtn, openBtn, folderBtn, expandBtn);

  const view = {
    card: group.card,
    group,
    name,
    path,
    setResult({ isError, text, truncated, totalLength }) {
      group.pending = Math.max(0, group.pending - 1);
      if (isError) group.hasError = true;

      statusEl.className = `read-file-status ${isError ? 'err' : 'ok'}`;
      statusEl.innerHTML = isError ? STATUS_ICONS.err : STATUS_ICONS.ok;
      entry.classList.toggle('err', isError);

      const raw = stripAnsi(text || '').replace(/\r\n/g, '\n');
      const parsed = parseNumberedText(raw);
      const lines = raw ? raw.split('\n').length : 0;
      codeText = parsed ? parsed.code : raw;

      if (isError) {
        emptyEl.hidden = false;
        emptyEl.textContent = raw || '读取失败';
        codeWrap.hidden = true;
      } else if (!raw) {
        emptyEl.hidden = false;
        emptyEl.textContent = '(空文件)';
        codeWrap.hidden = true;
      } else {
        emptyEl.hidden = true;
        codeWrap.hidden = false;
        gutterEl.textContent = parsed ? parsed.lines.map((l) => l.n).join('\n') : '';
        gutterEl.hidden = !parsed;
        codeEl.textContent = codeText;
        const lang = readLanguage(path);
        codeEl.className = lang === 'text' ? '' : `language-${lang}`;
        if (lang !== 'text' && window.Prism) {
          try { Prism.highlightElement(codeEl); } catch { /* ignore */ }
        }
      }

      const meta = [];
      if (lines) meta.push(`${lines} 行`);
      if (path) meta.push(readLanguageLabel(path));
      if (truncated) meta.push(`已截断（共 ${totalLength} 字符）`);
      metaEl.textContent = meta.join(' · ');

      copyBtn.hidden = !codeText;
      expandBtn.hidden = lines <= 20;
      if (lines <= 20) {
        codeWrap.classList.remove('expanded');
        codeExpanded = false;
        expandBtn.textContent = '显示全部';
      }

      group.card.setStatus(group.pending > 0 ? 'running' : (group.hasError ? 'err' : 'ok'));
      if (group.pending === 0 && !group.hasError) group.card.setResultDuration();
      if (isError) group.card.setExpanded(true);
    },
  };

  group.entries.set(id, view);
  group.filesEl.appendChild(entry);
  group.pending++;
  group.card.setStatus('running');
  updateReadSummary(group);
  toolCards.set(id, view);
  if (renderAutoScroll) scrollBottom();
  return view;
}

/** 分页边界可能先看到 tool_result、后看到 tool_use；先存起来，等卡片出现再回填 */
function applyOrphanResult(id, view) {
  if (!view || typeof view.setResult !== 'function') return;
  const result = orphanToolResults.get(id);
  if (!result) return;
  view.setResult(result);
  orphanToolResults.delete(id);
}

function addToolUse({ id, name, input }) {
  const turn = ensureTurn();
  recordActivity(turn, activityForTool(name));

  if (name === 'Read') {
    const view = createReadEntry({ id, input });
    applyOrphanResult(id, view);
    return;
  }

  // 非 Read 工具会打断连续的 Read 分组
  readGroup = null;

  let view;
  if (SHELL_TOOLS.has(name)) view = createBashView({ id, name, input });
  else if (name === 'Edit' || name === 'MultiEdit') view = createEditView({ id, name, input });
  else if (name === 'Write') view = createWriteView({ id, name, input });
  else if (name === 'Glob' || name === 'Grep') view = createSearchView({ id, name, input });
  else if (name === 'TodoWrite') view = createTodoView({ id, name, input });
  else if (name === 'WebFetch' || name === 'WebSearch') view = createWebView({ id, name, input });
  else if (name === 'Task' || name === 'Agent') view = createTaskView({ id, name, input });
  else if (name === 'Skill') view = createSkillView({ id, name, input });
  else if (name === 'NotebookEdit') view = createNotebookView({ id, name, input });
  else view = createGenericView({ id, name, input });

  toolCards.set(id, view);
  applyOrphanResult(id, view);
}

function addToolResult({ toolUseId, isError, text, truncated, totalLength }) {
  const view = toolCards.get(toolUseId);
  const result = { isError, text, truncated, totalLength };
  if (!view || typeof view.setResult !== 'function') {
    orphanToolResults.set(toolUseId, result);
  } else {
    view.setResult(result);
  }
  // 工具结束后回到等待模型思考的状态
  const turn = currentTurn;
  if (turn?.process && !turn.process.completed) setLiveActivity(turn, 'thinking');
}

function handleStream(ev) {
  if (ev.phase === 'start') {
    resetStream();
    streamState = { id: ev.messageId || null, text: '', el: null, renderTimer: null, lastRender: 0 };
    return;
  }

  if (ev.phase === 'thinking-start') {
    beginLiveThinking();
    return;
  }

  if (ev.phase === 'thinking') {
    // 推理阶段先出内容，用户不必干等正文
    hideWorking();
    updateLiveThinking(ev.text || '');
    return;
  }

  if (ev.phase === 'delta') {
    hideWorking();
    // 测试钩子：在流式过程中刷新，验证主进程快照恢复
    if (E2E && QUERY.get('reload') === '1' && !sessionStorage.getItem('cds.e2e.reloaded')) {
      sessionStorage.setItem('cds.e2e.reloaded', '1');
      console.log('[e2e] reloading mid-turn');
      setTimeout(() => location.reload(), 50);
      return;
    }
    if (PERF && !perfFirstDeltaLogged) {
      perfFirstDeltaLogged = true;
      perfLog('ui-first-delta');
    }
    if (E2E) e2eDeltaCount++;
    if (!streamState) streamState = { id: null, text: '', el: null, raf: null };
    streamState.text += ev.text;

    if (!streamState.el) {
      readGroup = null;
      removeEmpty();
      const div = document.createElement('div');
      div.className = 'msg assistant';
      div.innerHTML = '<div class="who">Claude</div><div class="bubble"></div>';
      appendAssistantNode(ensureTurn(), div);
      streamState.el = div;
    }

    // 流式渲染节流到 ~20fps：长回复时不必每帧重新 marked + DOMPurify
    if (!streamState.renderTimer) {
      const wait = Math.max(0, 50 - (performance.now() - (streamState.lastRender || 0)));
      streamState.renderTimer = setTimeout(() => {
        if (!streamState) return;
        streamState.renderTimer = null;
        if (!streamState.el) return;
        // 用户上翻阅读时不要强行拽回底部
        const stick = nearBottom();
        streamState.el.querySelector('.bubble').innerHTML = renderMarkdown(streamState.text);
        streamState.lastRender = performance.now();
        stickProcessBody(streamState.el);
        if (stick) scrollBottom();
        else updateScrollButton();
      }, wait);
    }
    return;
  }

  if (ev.phase === 'stop' && streamState) {
    const stick = nearBottom();
    if (streamState.renderTimer) {
      clearTimeout(streamState.renderTimer);
      streamState.renderTimer = null;
    }
    if (streamState.el) {
      const bubble = streamState.el.querySelector('.bubble');
      bubble.innerHTML = renderMarkdown(streamState.text);
      enhanceMarkdown(bubble);
    }
    if (streamState.text.trim()) {
      lastStreamed = { id: streamState.id, text: streamState.text };
    }
    stickProcessBody(streamState.el);
    streamState = null;
    if (stick) scrollBottom();
    else updateScrollButton();
  }
}

/** 完整 assistant 消息是否已经由增量流渲染过 */
function isStreamedDuplicate(messageId, text) {
  const t = (text || '').trim();
  if (!t) return false;
  if (streamState && (streamState.id === messageId || streamState.text.trim() === t)) return true;
  if (lastStreamed && (lastStreamed.id === messageId || lastStreamed.text.trim() === t)) return true;
  return false;
}

function addMeta(ev) {
  const bits = [];
  if (typeof ev.durationMs === 'number') bits.push(`${(ev.durationMs / 1000).toFixed(1)}s`);
  if (typeof ev.numTurns === 'number') bits.push(`${ev.numTurns} 轮`);
  if (typeof ev.totalCostUsd === 'number' && ev.totalCostUsd > 0) {
    bits.push(`$${ev.totalCostUsd.toFixed(4)}`);
  }
  if (bits.length) addSystem(`— ${bits.join(' · ')} —`);
}

// ---------------------------------------------------------------- 附件

const attachmentsEl = $('attachments');
const slashMenuEl = $('slash-menu');

function isImagePath(p) {
  const m = /\.([a-z0-9]+)$/i.exec(p || '');
  return !!m && IMAGE_EXT.includes(m[1].toLowerCase());
}

/** 附件可能是磁盘路径字符串，也可能是 { dataUrl, name }（剪贴板/浏览器拖入） */
const attachmentCache = new Map();
function cacheAttachment(key, value) {
  attachmentCache.set(key, value);
  // 简单 LRU 上限，避免反复预览大图把内存撑爆
  if (attachmentCache.size > 12) {
    attachmentCache.delete(attachmentCache.keys().next().value);
  }
}
function clearAttachmentCache() {
  attachmentCache.clear();
}

async function attachmentSrc(item) {
  if (item && typeof item === 'object' && item.dataUrl) return item.dataUrl;
  if (attachmentCache.has(item)) return attachmentCache.get(item);
  const dataUrl = await window.api.toDataUrl(item);
  if (dataUrl) cacheAttachment(item, dataUrl);
  return dataUrl;
}

async function fileToDataUrl(file) {
  const buf = new Uint8Array(await file.arrayBuffer());
  const chunk = 0x8000;
  let binary = '';
  for (let i = 0; i < buf.length; i += chunk) {
    binary += String.fromCharCode.apply(null, buf.subarray(i, i + chunk));
  }
  return `data:${file.type || 'image/png'};base64,${btoa(binary)}`;
}

async function renderAttachments() {
  attachmentsEl.hidden = attachments.length === 0;
  attachmentsEl.innerHTML = '';

  for (let i = 0; i < attachments.length; i++) {
    const item = attachments[i];
    const el = document.createElement('div');
    el.className = 'attachment';

    const img = document.createElement('img');
    const dataUrl = await attachmentSrc(item);
    if (dataUrl) img.src = dataUrl;
    el.appendChild(img);

    const rm = document.createElement('button');
    rm.className = 'remove';
    rm.textContent = '×';
    rm.title = '移除';
    rm.addEventListener('click', () => {
      const idx = attachments.indexOf(item);
      if (idx >= 0) attachments.splice(idx, 1);
      renderAttachments();
    });
    el.appendChild(rm);
    attachmentsEl.appendChild(el);
  }
}

async function addAttachment(filePath) {
  if (!filePath || !isImagePath(filePath)) return false;
  if (attachments.includes(filePath)) return false;
  if (attachments.length >= 6) {
    addSystem('最多同时附加 6 张图片。');
    return false;
  }
  attachments.push(filePath);
  await renderAttachments();
  return true;
}

/** 剪贴板图片 / 浏览器拖入的图片：没有磁盘路径，直接保存 data URL */
async function addAttachmentDataUrl(dataUrl, name) {
  if (!dataUrl || !dataUrl.startsWith('data:image/')) return false;
  if (attachments.some((a) => a && typeof a === 'object' && a.dataUrl === dataUrl)) return false;
  if (attachments.length >= 6) {
    addSystem('最多同时附加 6 张图片。');
    return false;
  }
  attachments.push({ dataUrl, name: name || '图片' });
  await renderAttachments();
  return true;
}

async function addUserMessage(text, images) {
  readGroup = null;
  removeEmpty();
  const turn = beginTurn();
  const div = document.createElement('div');
  div.className = 'msg user';
  div.innerHTML = '<div class="who">你</div><div class="bubble"></div>';
  const bubble = div.querySelector('.bubble');

  for (const p of images || []) {
    const dataUrl = await attachmentSrc(p);
    if (!dataUrl) continue;
    const img = document.createElement('img');
    img.className = 'msg-image';
    img.src = dataUrl;
    bubble.appendChild(img);
  }

  if (text) {
    const body = document.createElement('div');
    body.innerHTML = renderMarkdown(text);
    enhanceMarkdown(body);
    bubble.appendChild(body);
  }

  turn.el.appendChild(div);
  if (renderAutoScroll) scrollBottom();
  return div;
}

function insertAtCursor(text) {
  const start = inputEl.selectionStart ?? inputEl.value.length;
  const end = inputEl.selectionEnd ?? inputEl.value.length;
  inputEl.value = inputEl.value.slice(0, start) + text + inputEl.value.slice(end);
  const pos = start + text.length;
  inputEl.setSelectionRange(pos, pos);
  inputEl.focus();
  autoResize();
  updateSlashMenu();
}

async function handleDroppedFiles(files) {
  for (const file of files) {
    const filePath = window.api.pathForFile(file);
    if (filePath) {
      if (isImagePath(filePath)) {
        await addAttachment(filePath);
      } else {
        // 非图片：作为 @ 文件引用插入文本
        insertAtCursor(`@${filePath} `);
      }
      continue;
    }
    // 浏览器拖入的图片没有本地路径：直接读成 data URL
    if ((file.type || '').startsWith('image/')) {
      if (file.size > 20 * 1024 * 1024) {
        addSystem('图片过大（单张上限 20MB）。');
        continue;
      }
      await addAttachmentDataUrl(await fileToDataUrl(file), file.name);
    }
  }
}

// ---------------------------------------------------------------- 斜杠命令

async function ensureCommands() {
  const cwd = state.cwd || '';
  if (cwd === slashCwd) return;
  slashCwd = cwd;
  try {
    const list = await window.api.listCommands(cwd);
    slashCommands = (list || []).map((c) => ({ ...c, kind: 'command' }));
  } catch {
    slashCommands = [];
  }
}

async function updateSlashMenu() {
  const m = /^\/([^\s]*)$/.exec(inputEl.value);
  if (!m) {
    hideSlash();
    return;
  }
  await ensureCommands();
  const q = m[1].toLowerCase();
  const all = [...CLIENT_COMMANDS, ...BUILTIN_COMMANDS, ...slashCommands];
  slashItems = all
    .filter((c) => c.name.toLowerCase().includes(q) || (c.description || '').toLowerCase().includes(q))
    .slice(0, 30);
  slashActive = 0;
  renderSlash();
}

function renderSlash() {
  slashMenuEl.hidden = false;
  if (!slashItems.length) {
    slashMenuEl.innerHTML =
      '<div class="slash-empty">没有匹配的命令。自定义命令放在 ' +
      '<code>.claude/commands/</code> 或 <code>~/.claude/commands/</code> 下（.md 文件）。</div>';
    return;
  }
  slashMenuEl.innerHTML = '';
  slashItems.forEach((c, i) => {
    const el = document.createElement('div');
    el.className = `slash-item${i === slashActive ? ' active' : ''}`;
    el.innerHTML =
      `<span class="sl-name">/${escapeHtml(c.name)}</span>` +
      `<span class="sl-desc">${escapeHtml(c.description || (c.scope === 'project' ? '项目命令' : '用户命令'))}</span>`;
    el.addEventListener('mousedown', (e) => {
      e.preventDefault();
      chooseSlash(i);
    });
    slashMenuEl.appendChild(el);
  });
}

function hideSlash() {
  slashMenuEl.hidden = true;
  slashItems = [];
}

function chooseSlash(i) {
  const c = slashItems[i];
  if (!c) return;

  hideSlash();

  if (c.kind === 'client') {
    // 命令文本不能留在输入框，否则再按 Enter 会被当普通消息发出去
    inputEl.value = '';
    autoResize();
    runClientCommand(c.name);
    return;
  }

  if (c.kind === 'builtin') {
    inputEl.value = c.prompt;
  } else {
    inputEl.value = `/${c.name} `;
  }

  inputEl.focus();
  inputEl.setSelectionRange(inputEl.value.length, inputEl.value.length);
  autoResize();
}

// ---------------------------------------------------------------- 客户端命令 / 模型

function modelLabel(id) {
  if (!id) return '默认模型';
  const list = state.models || [];
  const m = list.find((x) => x.id.toLowerCase() === String(id).toLowerCase());
  return m ? m.label : id;
}

function updateModelLabel() {
  const text = $('model-label-text');
  if (text) text.textContent = modelLabel(state.model);
  else $('model-label').textContent = modelLabel(state.model);
}

async function initModels() {
  try {
    const r = await window.api.listModels();
    state.models = r.models || [];
    state.model = r.current || null;
  } catch { /* ignore */ }
  updateModelLabel();
}

function renderModelMenu() {
  closeThemeMenu(); // /model 命令和按钮共用这个入口，不能和主题菜单叠在一起
  const menu = $('model-menu');
  menu.hidden = false;
  menu.innerHTML = '<div class="mm-title">切换模型</div>';

  if (!state.models || !state.models.length) {
    menu.innerHTML += '<div class="model-item"><span class="mi-label">未从 settings.json 读到模型</span></div>';
    return;
  }

  for (const m of state.models) {
    const el = document.createElement('div');
    const active = state.model && m.id.toLowerCase() === state.model.toLowerCase();
    el.className = `model-item${active ? ' active' : ''}`;
    el.innerHTML =
      `<span class="mi-label">${escapeHtml(m.label)}</span>` +
      `<span class="mi-slot">${escapeHtml(m.slot)}</span>` +
      (active ? CHECK_ICON : '');
    el.addEventListener('click', () => selectModel(m.id));
    menu.appendChild(el);
  }
}

function toggleModelMenu() {
  const menu = $('model-menu');
  if (menu.hidden) {
    closeThemeMenu(); // 两个菜单锚在同一位置，不能同时打开
    renderModelMenu();
  } else {
    menu.hidden = true;
  }
}

function closeModelMenu() {
  $('model-menu').hidden = true;
}

async function selectModel(id) {
  closeModelMenu();
  const res = await window.api.setModel(id);
  state.model = id;
  saveProjectDefaults({ model: id });
  updateModelLabel();
  if (!res || !res.ok) {
    state.pendingModel = id;
    addSystem(`会话尚未启动，模型将在下一条消息生效：${modelLabel(id)}`);
  }
}

// ---------------------------------------------------------------- 权限模式

function currentPermissionMode() {
  return PERMISSION_MODES.find((m) => m.id === state.permissionMode) || PERMISSION_MODES[0];
}

function updateModeLabel() {
  const mode = currentPermissionMode();
  const btn = $('mode-btn');
  if (!btn) return;
  btn.textContent = mode.label;
  btn.classList.toggle('danger', !!mode.danger);
}

function renderModeMenu() {
  const menu = $('mode-menu');
  menu.hidden = false;
  menu.innerHTML = '';

  for (const mode of PERMISSION_MODES) {
    const el = document.createElement('div');
    const active = mode.id === state.permissionMode;
    el.className = `slash-item${active ? ' active' : ''}`;
    el.innerHTML =
      `<span class="sl-name">${escapeHtml(mode.label)}</span>` +
      `<span class="sl-desc">${escapeHtml(mode.desc)}</span>` +
      (active ? CHECK_ICON : '');
    el.addEventListener('mousedown', (e) => {
      e.preventDefault();
      selectPermissionMode(mode.id);
    });
    menu.appendChild(el);
  }
}

function toggleModeMenu() {
  const menu = $('mode-menu');
  if (menu.hidden) renderModeMenu();
  else menu.hidden = true;
}

function closeModeMenu() {
  $('mode-menu').hidden = true;
}

async function selectPermissionMode(mode) {
  closeModeMenu();

  // YOLO 需要重启进程，回复进行中切换会中断当前请求
  if (mode === 'bypassPermissions' && state.running) {
    addSystem('当前回复进行中，请等结束后再切换到 YOLO 模式。');
    return;
  }

  state.permissionMode = mode;
  localStorage.setItem('cds.permissionMode', mode);
  saveProjectDefaults({ permissionMode: mode });
  updateModeLabel();

  if (mode === 'bypassPermissions') {
    addSystem('⚠️ YOLO 模式：工具调用将不再询问权限。');
  }

  const res = await window.api.setPermissionMode(mode);
  if (res && res.ok) {
    if (res.restarted) addSystem('已重启会话以应用权限模式。');
    return;
  }
  // 会话还没启动时不算错误，下一条消息会带上该模式
  if (res && res.error && res.error !== '会话尚未启动') {
    addSystem(`权限模式切换失败：${res.error}`, true);
  }
}

// ---------------------------------------------------------------- 主题

function renderThemeMenu() {
  closeModelMenu();
  const menu = $('theme-menu');
  menu.hidden = false;
  menu.innerHTML = '<div class="mm-title">主题</div>';

  for (const theme of THEME_MODES) {
    const el = document.createElement('div');
    const active = theme.id === state.theme;
    el.className = `model-item${active ? ' active' : ''}`;
    el.innerHTML =
      `<span class="mi-icon"><svg class="icon"><use href="#${theme.icon}"></use></svg></span>` +
      `<span class="mi-label">${escapeHtml(theme.label)}</span>` +
      (active ? CHECK_ICON : '');
    el.addEventListener('click', () => selectTheme(theme.id));
    menu.appendChild(el);
  }
}

/** 主题按钮图标跟随当前模式：跟随系统 / 太阳 / 月亮 */
function updateThemeIcon() {
  const mode = THEME_MODES.find((t) => t.id === state.theme) || THEME_MODES[0];
  const use = $('theme-icon');
  if (use) use.setAttribute('href', `#${mode.icon}`);
  const btn = $('theme-btn');
  if (btn) {
    btn.title = `主题：${mode.label}`;
    btn.setAttribute('aria-label', `主题：${mode.label}`);
  }
}

function toggleThemeMenu() {
  const menu = $('theme-menu');
  if (menu.hidden) {
    closeModelMenu(); // 两个菜单锚在同一位置，不能同时打开
    renderThemeMenu();
  } else {
    menu.hidden = true;
  }
}

function closeThemeMenu() {
  $('theme-menu').hidden = true;
}

async function selectTheme(mode) {
  closeThemeMenu();
  state.theme = mode;
  localStorage.setItem('cds.theme', mode);
  updateThemeIcon();
  await window.api.setTheme(mode);
}

async function initTheme() {
  updateThemeIcon();
  await window.api.setTheme(state.theme);
}

function clearConversation() {
  window.api.stop();
  permQueue = [];
  hidePermission();
  questionQueue = [];
  hideQuestion();
  sendQueue = [];
  renderQueue();
  setRunning(false);
  resetStream();
  clearMessages();
  showEmpty();
  state.sessionId = null;
  state.resumeId = null;
  state.pendingModel = null;
  attachments = [];
  clearAttachmentCache();
  renderAttachments();
  setActive(null);
  setSessionTitle('新会话');
  forgetLastSession();
  hideWorking();
  addSystem('已开始新对话（项目保持不变）。');
  prewarm();
}

function formatTokens(n) {
  if (!Number.isFinite(n) || n <= 0) return '0';
  return n >= 10000 ? `${(n / 1000).toFixed(1)}k` : String(Math.round(n));
}

/** 通过 CLI 的 /compact 压缩当前会话（大会话续聊首字更快、费用更低） */
async function compactSession() {
  if (state.running) {
    showToast('正在处理中，完成后再压缩。', true);
    return;
  }
  if (!state.sessionId) {
    addSystem('当前还没有可压缩的会话。');
    return;
  }
  if (!state.cwd) {
    addSystem('尚未选择项目文件夹。');
    return;
  }

  resetStream();
  setRunning(true);
  addSystem('正在压缩上下文…大上下文可能需要一会儿，期间请勿关闭窗口。');
  showWorking('正在压缩上下文…');

  let res;
  try {
    res = await window.api.start({
      cwd: state.cwd,
      resumeId: state.resumeId,
      permissionMode: state.permissionMode,
    });
  } catch (err) {
    res = { ok: false, error: String(err && err.message ? err.message : err) };
  }
  if (!res || !res.ok) {
    setRunning(false);
    hideWorking();
    addSystem(`启动 Claude 失败${res && res.error ? `：${res.error}` : ''}，无法压缩上下文。`, true);
    return;
  }

  let sent = false;
  try {
    sent = await window.api.send({ text: '/compact' });
  } catch {
    sent = false;
  }
  if (!sent) {
    setRunning(false);
    hideWorking();
    addSystem('压缩请求发送失败，请重试。', true);
  }
}

function runClientCommand(name) {
  if (name === 'model') {
    renderModelMenu();
    return;
  }
  if (name === 'compact') {
    compactSession();
    return;
  }
  if (name === 'clear') {
    clearConversation();
    return;
  }
  if (name === 'help') {
    addSystem(
      '可用命令：/model 切换模型 · /compact 压缩上下文 · /clear 新对话 · /help 帮助；' +
      '内置模板：/summary /explain /review /test；自定义命令来自 .claude/commands。'
    );
  }
}

// ---------------------------------------------------------------- 状态

const STATUS_TEXT = {
  idle: '就绪',
  starting: '启动中…',
  ready: '就绪',
  running: 'Claude 正在工作…',
  'waiting-permission': '等待授权',
};

function showWorking(text) {
  const el = $('working');
  if (!el) return;
  $('working-text').textContent = text;
  el.hidden = false;
}

function hideWorking() {
  const el = $('working');
  if (el) el.hidden = true;
}

function setSessionTitle(text) {
  state.sessionTitle = text || '新会话';
  const el = $('title');
  if (el) el.textContent = state.sessionTitle;
  updateWindowTitle();
}

function updateWindowTitle() {
  let prefix = '';
  if (state.status === 'waiting-permission') prefix = '! ';
  else if (state.running) prefix = '● ';
  document.title = `${prefix}${state.sessionTitle || 'Claude Desktop Lite'} - Claude Desktop Lite`;
}

function setStatus(s) {
  state.status = s;
  const el = $('status');
  el.textContent = STATUS_TEXT[s] || s;
  el.className = `status ${s === 'running' || s === 'starting' ? 'working' : 'idle'}`;
  updateWindowTitle();
}

function setRunning(running) {
  state.running = running;
  // 运行中不禁用发送：新消息进入队列，result 后自动发出
  $('send').disabled = false;
  $('send').title = running ? '加入发送队列' : '发送';
  $('send').setAttribute('aria-label', running ? '加入发送队列' : '发送');
  $('stop').hidden = !running;
  updateWindowTitle();
}

// ---------------------------------------------------------------- 项目默认值

function projectDefaults(cwd) {
  if (!cwd) return {};
  try {
    const raw = localStorage.getItem(`cds.project.${cwd}`);
    return raw ? JSON.parse(raw) || {} : {};
  } catch {
    return {};
  }
}

function saveProjectDefaults(patch) {
  if (!state.cwd) return;
  try {
    const cur = projectDefaults(state.cwd);
    localStorage.setItem(`cds.project.${state.cwd}`, JSON.stringify({ ...cur, ...patch }));
  } catch { /* localStorage 不可用时忽略 */ }
}

/** 新会话/打开会话时应用项目自己的模型和权限模式默认值 */
function applyProjectDefaults(cwd, { includeModel = false } = {}) {
  const d = projectDefaults(cwd);
  if (PERMISSION_MODES.some((m) => m.id === d.permissionMode)) {
    state.permissionMode = d.permissionMode;
    updateModeLabel();
  }
  if (includeModel && typeof d.model === 'string' && d.model) {
    state.model = d.model;
    state.pendingModel = d.model;
    updateModelLabel();
  }
}

// ---------------------------------------------------------------- 发送队列

function renderQueue() {
  const el = $('queue');
  if (!el) return;
  el.innerHTML = '';
  el.hidden = sendQueue.length === 0;
  if (!sendQueue.length) return;

  sendQueue.forEach((item, index) => {
    const chip = document.createElement('div');
    chip.className = 'queue-item';

    const idx = document.createElement('span');
    idx.className = 'queue-index';
    idx.textContent = String(index + 1);

    const label = document.createElement('span');
    label.className = 'queue-text';
    const text = (item.text || '').replace(/\s+/g, ' ').trim();
    label.textContent = text || `（${(item.images || []).length} 张图片）`;
    label.title = text || '图片附件';

    const rm = document.createElement('button');
    rm.className = 'queue-remove';
    rm.type = 'button';
    rm.title = '从队列移除';
    rm.textContent = '×';
    rm.addEventListener('click', () => {
      sendQueue.splice(index, 1);
      renderQueue();
    });

    chip.append(idx, label, rm);
    el.appendChild(chip);
  });

  // 发送失败/手动停止后队列会暂停，给一个显式的继续入口
  if (!state.running) {
    const resume = document.createElement('button');
    resume.className = 'queue-resume';
    resume.type = 'button';
    resume.textContent = `继续发送队列（${sendQueue.length}）`;
    resume.addEventListener('click', drainQueue);
    el.appendChild(resume);
  }
}

function enqueueDraft(text, images) {
  if (!text.trim() && !(images || []).length) return;
  sendQueue.push({ text, images: [...(images || [])] });
  renderQueue();
  showToast('已加入发送队列');
}

/** result 之后自动发送下一条排队消息 */
function drainQueue() {
  if (state.running || !sendQueue.length) return;
  const next = sendQueue.shift();
  renderQueue();
  deliver(next, { fromQueue: true }).catch((err) => {
    console.error('[queue] send failed', err);
    sendQueue.unshift(next);
    renderQueue();
    showToast('队列发送失败，已保留在队列中', true);
  });
}

// 等主进程算完本轮 Git 快照再发下一条，避免 diff 卡片插到新回合后面
let queueDrainTimer = null;
function scheduleQueueDrain() {
  if (!sendQueue.length) return;
  if (queueDrainTimer) clearTimeout(queueDrainTimer);
  queueDrainTimer = setTimeout(() => {
    queueDrainTimer = null;
    drainQueue();
  }, 3000);
}
function settleQueueDrain() {
  if (queueDrainTimer) {
    clearTimeout(queueDrainTimer);
    queueDrainTimer = null;
  }
  drainQueue();
}

function updateCwd() {
  $('cwd-label').textContent = state.cwd || '未选择项目';
  $('cwd-label').title = state.cwd || '';
}

// ---------------------------------------------------------------- 会话列表

function timeLabel(ms) {
  const d = new Date(ms);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const pad = (n) => String(n).padStart(2, '0');
  return sameDay ? `${pad(d.getHours())}:${pad(d.getMinutes())}` : `${d.getMonth() + 1}-${pad(d.getDate())}`;
}

function baseName(p) {
  if (!p) return '未知项目';
  return p.split(/[\\/]/).filter(Boolean).pop() || p;
}

async function loadSessions() {
  closeSessionMenu();
  let sessions;
  try {
    sessions = await window.api.listSessions();
  } catch (err) {
    console.error('[sessions] list failed', err);
    return [];
  }
  const groups = new Map();
  for (const s of sessions) {
    if (!groups.has(s.cwd)) groups.set(s.cwd, []);
    groups.get(s.cwd).push(s);
  }

  const container = $('sessions');
  container.innerHTML = '';
  const sorted = [...groups.entries()].sort((a, b) => b[1][0].mtime - a[1][0].mtime);

  for (const [cwd, list] of sorted) {
    const label = document.createElement('div');
    label.className = 'group-label';
    label.innerHTML =
      `<span class="group-name">${escapeHtml(baseName(cwd))}</span>` +
      `<span class="group-count">${list.length}</span>`;
    label.title = cwd;
    container.appendChild(label);

    for (const s of list.slice(0, 30)) {
      const el = document.createElement('div');
      el.className = 'session';
      if (state.sessionId === s.id) el.classList.add('active');
      el.dataset.id = s.id;
      el.innerHTML = `<div class="title-text">${escapeHtml(s.title)}</div><div class="time">${timeLabel(s.mtime)}</div>`;
      el.addEventListener('click', () => openSession(s));
      el.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        showSessionMenu(e.clientX, e.clientY, s);
      });
      container.appendChild(el);
    }
  }

  if (!sessions.length) {
    container.innerHTML = '<div class="side-empty">还没有历史会话</div>';
  }
  return sessions;
}

// ---------------------------------------------------------------- 上次会话

/**
 * 记住最近一次真正使用的会话。应用整体重启后主进程没有运行快照，
 * 靠这条记录把用户带回刚才的对话（仅渲染进程刷新时走快照恢复）。
 */
const LAST_SESSION_KEY = 'cds.lastSession';

function rememberLastSession() {
  if (!state.sessionId) return;
  try {
    localStorage.setItem(LAST_SESSION_KEY, JSON.stringify({
      id: state.sessionId,
      cwd: state.cwd || '',
      title: state.sessionTitle || '',
      mtime: Date.now(),
    }));
  } catch { /* localStorage 不可用时忽略 */ }
}

function forgetLastSession() {
  try { localStorage.removeItem(LAST_SESSION_KEY); } catch { /* ignore */ }
}

function readLastSession() {
  try {
    const raw = localStorage.getItem(LAST_SESSION_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw);
    return s && typeof s.id === 'string' && s.id ? s : null;
  } catch { return null; }
}

function setActive(id) {
  document.querySelectorAll('.session').forEach((el) => {
    el.classList.toggle('active', el.dataset.id === id);
  });
}

// 会话右键菜单

let sessionMenuEl = null;

function closeSessionMenu() {
  if (!sessionMenuEl) return;
  sessionMenuEl.remove();
  sessionMenuEl = null;
}

function showSessionMenu(x, y, s) {
  closeSessionMenu();

  const menu = document.createElement('div');
  menu.className = 'ctx-menu';
  menu.setAttribute('role', 'menu');

  const remove = document.createElement('div');
  remove.className = 'ctx-item danger';
  remove.setAttribute('role', 'menuitem');
  remove.textContent = '删除对话';
  remove.addEventListener('click', () => {
    closeSessionMenu();
    deleteSession(s);
  });
  menu.appendChild(remove);

  // 先落到鼠标位置，再按视口边界翻转，避免菜单被裁掉
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;
  document.body.appendChild(menu);

  const margin = 6;
  const rect = menu.getBoundingClientRect();
  if (x + rect.width > window.innerWidth - margin) {
    menu.style.left = `${Math.max(margin, x - rect.width)}px`;
  }
  if (y + rect.height > window.innerHeight - margin) {
    menu.style.top = `${Math.max(margin, y - rect.height)}px`;
  }
  sessionMenuEl = menu;
}

async function deleteSession(s) {
  // 主进程没重启时 preload 里没有这个方法，只刷新页面不会更新主进程代码
  if (!window.api || typeof window.api.deleteSession !== 'function') {
    showToast('当前主进程还是旧版本，请完全退出应用后重新启动（刷新页面无效）。', true);
    return;
  }

  let res;
  try {
    res = await window.api.deleteSession(s.id, s.title);
  } catch (err) {
    showToast(`删除失败：${err?.message || err}`, true);
    await loadSessions();
    return;
  }

  if (!res) {
    showToast('删除失败：主进程没有响应。', true);
    await loadSessions();
    return;
  }
  if (res.canceled) return;

  if (!res.ok) {
    showToast(`删除失败：${res.error || '未知错误'}`, true);
    await loadSessions(); // 失败也刷新，清掉可能已失效的列表项
    return;
  }

  // 删的是当前会话时，右侧内容和可能还在运行的进程一起清掉
  if (state.sessionId === s.id) clearConversation();
  // 记住的上次会话也可能已经被删掉
  const remembered = readLastSession();
  if (remembered && remembered.id === s.id) forgetLastSession();

  await loadSessions();
  if (res.trashed === false) {
    showToast('会话已永久删除（未能移入回收站）。', true);
  } else {
    showToast('已删除对话');
  }
}

/** 提前拉起 CLI，隐藏约 1.3s 的冷启动时间 */
async function prewarm() {
  if (!state.cwd) return;
  try {
    await window.api.start({
      cwd: state.cwd,
      resumeId: state.resumeId,
      permissionMode: state.permissionMode,
    });
  } catch { /* 预热失败不打扰用户，真正发送时会再试 */ }
}

async function openSession(s) {
  window.api.stop();
  setRunning(false);
  hideWorking();
  hidePermission();
  permQueue = [];
  hideQuestion();
  questionQueue = [];
  sendQueue = [];
  renderQueue();

  state = {
    ...state,
    sessionId: s.id,
    cwd: s.cwd,
    resumeId: s.id,
    running: false,
    model: null,
    pendingModel: null,
  };
  setSessionTitle(s.title || '会话');
  applyProjectDefaults(s.cwd, { includeModel: false });
  updateModelLabel();
  resetStream();
  clearMessages();
  attachments = [];
  clearAttachmentCache();
  renderAttachments();
  hideSlash();
  slashCwd = null;
  updateCwd();
  setActive(s.id);
  rememberLastSession();

  let h;
  try {
    h = await window.api.history(s.id);
  } catch (err) {
    if (state.sessionId !== s.id) return;
    console.error('[history] load failed', err);
    addSystem('读取会话历史失败。', true);
    prewarm();
    return;
  }
  if (state.sessionId !== s.id) return;
  if (!state.cwd && h.cwd) state.cwd = h.cwd;
  updateCwd();

  if (!h.items.length) {
    addSystem('这个会话没有可显示的消息。');
  } else {
    renderHistoryItems(h.items, messagesEl, { autoScroll: false });
  }
  addLoadEarlierButton(h);
  scrollBottom();

  if (h.contextTokens > 120000) {
    addSystem(
      `此会话上下文约 ${formatTokens(h.contextTokens)} tokens，继续对话首字会更慢。` +
      '输入 /compact 可压缩上下文后再继续。'
    );
  }

  prewarm();
}

function removeLoadEarlier() {
  const btn = $('load-earlier');
  if (btn) btn.remove();
}

/** 首屏历史前面插入「加载更早」按钮；没有更早内容时不显示 */
function addLoadEarlierButton(page) {
  removeLoadEarlier();
  historyState = null;
  if (!page || !page.hasMore) return;

  historyState = {
    sessionId: state.sessionId,
    before: page.nextBefore,
    hasMore: true,
    loading: false,
  };

  const btn = document.createElement('button');
  btn.id = 'load-earlier';
  btn.className = 'load-earlier';
  btn.type = 'button';
  btn.title = '加载更早的消息';
  btn.innerHTML =
    '<svg class="icon" aria-hidden="true"><use href="#i-chevron-down"></use></svg>' +
    '<span class="load-earlier-text">加载更早的消息</span>';
  btn.addEventListener('click', loadEarlier);
  messagesEl.insertBefore(btn, messagesEl.firstChild);
}

async function loadEarlier() {
  const hs = historyState;
  if (!hs || hs.loading || !hs.hasMore) return;
  if (hs.sessionId !== state.sessionId) return;

  const btn = $('load-earlier');
  const label = btn && btn.querySelector('.load-earlier-text');
  const prevBefore = hs.before;
  hs.loading = true;
  if (btn) btn.disabled = true;
  if (label) label.textContent = '正在加载…';

  try {
    const page = await window.api.history(hs.sessionId, {
      before: prevBefore,
      limit: HISTORY_PAGE_SIZE,
    });
    if (hs.sessionId !== state.sessionId) return;

    if (page.items && page.items.length) {
      const fragment = document.createDocumentFragment();
      renderHistoryItems(page.items, fragment, { autoScroll: false, openLast: false });
      const marker = $('load-earlier');
      if (marker && marker.nextSibling) messagesEl.insertBefore(fragment, marker.nextSibling);
      else messagesEl.appendChild(fragment);
    }

    const progressed = typeof page.nextBefore === 'number' && page.nextBefore < prevBefore;
    hs.before = page.nextBefore;
    hs.hasMore = !!page.hasMore && progressed;

    if (!hs.hasMore) {
      removeLoadEarlier();
    } else {
      if (btn) btn.disabled = false;
      if (label) label.textContent = '加载更早的消息';
    }
    messagesEl.scrollTop = 0;
  } catch (err) {
    console.error('[history] load earlier failed', err);
    if (btn) btn.disabled = false;
    if (label) label.textContent = '加载失败，点击重试';
  } finally {
    hs.loading = false;
  }
}

/** 清空当前对话的界面与运行状态；保留 state.cwd，用于在同一工作区开新会话 */
function resetConversationView() {
  window.api.stop();
  setRunning(false);
  hideWorking();
  hidePermission();
  permQueue = [];
  hideQuestion();
  questionQueue = [];
  sendQueue = [];
  renderQueue();
  state = {
    ...state,
    sessionId: null,
    resumeId: null,
    running: false,
    model: null,
    pendingModel: null,
  };
  setSessionTitle('新会话');
  updateModelLabel();
  resetStream();
  clearMessages();
  attachments = [];
  clearAttachmentCache();
  renderAttachments();
  hideSlash();
  slashCwd = null;
  showEmpty();
  setActive(null);
  forgetLastSession();
}

async function newChat() {
  // 已有工作区时直接在其中开始新会话，不再强制弹出文件夹选择
  resetConversationView();
  if (!state.cwd) {
    const folder = await window.api.pickFolder();
    if (folder) state.cwd = folder;
    else addSystem('尚未选择项目文件夹，发送消息时仍可选择。');
  }
  applyProjectDefaults(state.cwd, { includeModel: true });
  updateCwd();
  inputEl.focus();
  if (state.cwd) prewarm();
}

/** 切换工作区：选好目录后在其中开新会话；取消则保持当前会话不动 */
async function switchWorkspace() {
  const folder = await window.api.pickFolder();
  if (!folder || folder === state.cwd) return;
  state.cwd = folder;
  resetConversationView();
  applyProjectDefaults(state.cwd, { includeModel: true });
  updateCwd();
  inputEl.focus();
  prewarm();
}

// ---------------------------------------------------------------- 权限

function enqueuePermission(req) {
  permQueue.push(req);
  if (!currentPerm) showNextPermission();
}

function showNextPermission() {
  const req = permQueue.shift();
  if (!req) {
    overlay.hidden = true;
    currentPerm = null;
    return;
  }
  currentPerm = req;
  $('perm-tool').textContent = req.toolName;
  $('perm-reason').textContent = req.decisionReason || '';
  const agent = $('perm-agent');
  if (agent) {
    agent.hidden = !req.agentId;
    agent.textContent = req.agentId ? `来自子代理：${req.agentId}` : '';
  }
  const note = $('perm-note');
  if (note) note.value = '';
  $('perm-input').textContent = JSON.stringify(req.input, null, 2);
  $('perm-always').hidden = !(req.suggestions && req.suggestions.length);
  overlay.hidden = false;
}

function hidePermission() {
  overlay.hidden = true;
  currentPerm = null;
}

function respondPermission(approved, always) {
  const req = currentPerm;
  if (!req) return;
  const note = approved ? '' : ($('perm-note')?.value || '').trim();
  hidePermission();
  window.api.permission({
    requestId: req.requestId,
    approved,
    always,
    toolUseId: req.toolUseId,
    suggestions: req.suggestions,
    input: req.input,
    reason: note,
  });
  if (note) addSystem(`已拒绝并说明：${note}`);
  showNextPermission();
}

// ---------------------------------------------------------------- 用户提问（AskUserQuestion）

function enqueueQuestion(req) {
  questionQueue.push(req);
  if (!currentQuestion) showNextQuestion();
}

function showNextQuestion() {
  const req = questionQueue.shift();
  if (!req) {
    $('question-overlay').hidden = true;
    currentQuestion = null;
    return;
  }
  currentQuestion = req;
  renderQuestion(req);
  $('question-overlay').hidden = false;
  const first = $('q-body').querySelector('.q-option, .q-input');
  if (first) first.focus();
}

function hideQuestion() {
  $('question-overlay').hidden = true;
  currentQuestion = null;
}

function renderQuestion(req) {
  const body = $('q-body');
  body.innerHTML = '';
  const qbase = (req.input && req.input.title) || 'Claude 想问你';
  $('q-title').textContent = req.agentId ? `子代理 ${req.agentId}：${qbase}` : qbase;

  const questions = Array.isArray(req.questions) ? req.questions : [];
  req.__fields = [];

  questions.forEach((q, qi) => {
    const block = document.createElement('div');
    block.className = 'q-block';

    const head = document.createElement('div');
    head.className = 'q-head';
    if (q.header) {
      const chip = document.createElement('span');
      chip.className = 'q-chip';
      chip.textContent = String(q.header).slice(0, 20);
      head.appendChild(chip);
    }
    const text = document.createElement('div');
    text.className = 'q-text';
    text.textContent = q.question || `问题 ${qi + 1}`;
    head.appendChild(text);
    block.appendChild(head);

    const kind = q.kind || 'choice';

    // 开放式问题（text/number）直接输入；没有选项的 choice 也按文本处理
    if (kind === 'text' || kind === 'number' || !Array.isArray(q.options) || q.options.length === 0) {
      const input = document.createElement('input');
      input.className = 'q-input';
      if (kind === 'number') {
        input.type = 'number';
        if (Number.isFinite(q.min)) input.min = String(q.min);
        if (Number.isFinite(q.max)) input.max = String(q.max);
        if (Number.isFinite(q.step)) input.step = String(q.step);
        if (Number.isFinite(q.defaultValue)) input.value = String(q.defaultValue);
      } else {
        input.type = 'text';
        if (q.placeholder) input.placeholder = String(q.placeholder);
      }
      block.appendChild(input);
      req.__fields.push({ question: q.question, type: 'text', input });
    } else {
      const multi = q.multiSelect === true;
      const optionsEl = document.createElement('div');
      optionsEl.className = 'q-options';
      const buttons = [];

      for (const opt of q.options) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'q-option';
        btn.dataset.label = String(opt.label || '');

        const labelEl = document.createElement('span');
        labelEl.className = 'q-option-label';
        labelEl.textContent = String(opt.label || '');
        btn.appendChild(labelEl);

        if (opt.description) {
          const descEl = document.createElement('span');
          descEl.className = 'q-option-desc';
          descEl.textContent = String(opt.description);
          btn.appendChild(descEl);
        }

        btn.addEventListener('click', () => {
          if (multi) {
            btn.classList.toggle('selected');
          } else {
            for (const b of buttons) b.classList.remove('selected');
            btn.classList.add('selected');
          }
        });
        buttons.push(btn);
        optionsEl.appendChild(btn);
      }
      block.appendChild(optionsEl);

      const customWrap = document.createElement('div');
      customWrap.className = 'q-custom';
      const custom = document.createElement('input');
      custom.type = 'text';
      custom.className = 'q-input';
      custom.placeholder = '其他（可选，自行输入）';
      customWrap.appendChild(custom);
      block.appendChild(customWrap);

      req.__fields.push({
        question: q.question,
        type: multi ? 'multi' : 'single',
        buttons,
        input: custom,
      });
    }

    body.appendChild(block);
  });

  if (!questions.length) {
    const empty = document.createElement('div');
    empty.className = 'q-text';
    empty.textContent = '（没有可显示的问题）';
    body.appendChild(empty);
  }
}

/** 收集每道题的选择；未作答的题不写入 answers */
function collectAnswers(req) {
  const answers = {};
  for (const field of req.__fields || []) {
    if (!field.question) continue;
    if (field.type === 'text') {
      const v = field.input.value.trim();
      if (v) answers[field.question] = v;
      continue;
    }
    const labels = field.buttons
      .filter((b) => b.classList.contains('selected'))
      .map((b) => b.dataset.label)
      .filter(Boolean);
    const custom = field.input.value.trim();
    let value = '';
    if (custom) {
      value = labels.length && field.type === 'multi' ? `${labels.join(', ')}, ${custom}` : custom;
    } else if (labels.length) {
      value = labels.join(', ');
    }
    if (value) answers[field.question] = value;
  }
  return answers;
}

function respondQuestion(skip) {
  const req = currentQuestion;
  if (!req) return;
  const answers = skip ? {} : collectAnswers(req);
  hideQuestion();

  window.api.answerQuestion({
    requestId: req.requestId,
    toolUseId: req.toolUseId,
    input: req.input,
    answers,
  });

  const entries = Object.entries(answers);
  if (entries.length) {
    addSystem(`已回答：${entries.map(([q, a]) => `${q} → ${a}`).join('；')}`);
  }

  showNextQuestion();
}

// ---------------------------------------------------------------- 事件

function handleEvent(ev) {
  // 快照可能被读取两次（恢复 + 追赶），按事件序号去重
  if (ev.seq) {
    if (ev.seq <= lastEventSeq) return;
    lastEventSeq = ev.seq;
  }
  if (E2E && !(ev.type === 'stream' && ev.phase === 'delta')) {
    console.log('[e2e] event', ev.type, JSON.stringify(ev).slice(0, 300));
  }
  switch (ev.type) {
    case 'session':
      state.sessionId = ev.sessionId;
      if (!state.resumeId) state.resumeId = ev.sessionId;
      if (ev.cwd) state.cwd = ev.cwd;
      updateCwd();
      if (ev.model && !state.model) state.model = ev.model;
      updateModelLabel();
      if (state.pendingModel) {
        window.api.setModel(state.pendingModel);
        state.pendingModel = null;
      }
      if (state.sessionTitle === '新会话') {
        setSessionTitle(baseName(ev.cwd || state.cwd) || 'Claude 会话');
      }
      rememberLastSession();
      break;

    case 'compact':
      addSystem(
        `上下文已压缩：${formatTokens(ev.preTokens)} → ${formatTokens(ev.postTokens)} tokens` +
        (Number.isFinite(ev.durationMs) ? ` · ${(ev.durationMs / 1000).toFixed(1)}s` : '')
      );
      break;

    case 'control':
      if (ev.model) {
        state.model = ev.model;
        updateModelLabel();
        addSystem(`已切换模型：${modelLabel(ev.model)}`);
      }
      if (ev.mode) {
        state.permissionMode = ev.mode;
        localStorage.setItem('cds.permissionMode', ev.mode);
        updateModeLabel();
      }
      if (ev.error) addSystem(`操作失败：${ev.error}`, true);
      break;

    case 'status':
      if (PERF) perfLog(`status-${ev.state}`);
      setStatus(ev.state);
      if (ev.state === 'starting' && state.running) showWorking('正在启动 Claude…');
      if (ev.state === 'ready' && state.running) showWorking('等待模型响应…');
      if (ev.state === 'idle') {
        finalizeTurn(currentTurn, { failed: true });
        setRunning(false);
        hideWorking();
        // 进程退出时不要留下无法回答的权限/提问弹窗
        permQueue = [];
        hidePermission();
        questionQueue = [];
        hideQuestion();
      }
      break;

    case 'stall':
      if (state.running) {
        showWorking(`模型已 ${ev.seconds} 秒没有输出，可继续等待或点击停止`);
      }
      break;

    case 'stream':
      handleStream(ev);
      break;

    case 'block':
      if (ev.kind === 'assistant') {
        // 已经逐字渲染过的同一条消息，跳过完整文本，避免重复
        if (!isStreamedDuplicate(ev.messageId, ev.text)) addMessage('assistant', ev.text);
      } else if (ev.kind === 'thinking') {
        if (!finishLiveThinking(ev.text)) addThinking(ev.text);
      }
      else if (ev.kind === 'tool_use') {
        addToolUse(ev);
        if (state.running) showWorking(`正在执行 ${ev.name}…`);
      } else if (ev.kind === 'tool_result') {
        addToolResult(ev);
        if (state.running) showWorking('等待模型响应…');
      }
      break;

    case 'permission':
      enqueuePermission(ev);
      // 测试钩子：带原因拒绝，验证 reason 回写
      if (E2E && QUERY.get('deny') === '1') {
        setTimeout(() => {
          const note = $('perm-note');
          if (note) note.value = '测试拒绝原因';
          console.log('[e2e] deny permission', ev.toolName, 'agent=', ev.agentId || 'none');
          respondPermission(false, false);
        }, 400);
      }
      break;

    case 'question':
      enqueueQuestion(ev);
      if (E2E) {
        console.log('[e2e] question', JSON.stringify(ev.questions).slice(0, 300));
        setTimeout(() => {
          const first = document.querySelector('#q-body .q-option');
          if (first) first.click();
          $('q-submit').click();
          console.log('[e2e] question answered, label=', JSON.stringify($('q-title').textContent));
        }, 500);
      }
      break;

    case 'result':
      perfLog('ui-result');
      hideWorking();
      // 本轮结束：思考与工具过程折叠成一行摘要，只留最终回答
      finalizeTurn(currentTurn, { failed: !!ev.isError });
      addMeta(ev);
      if (ev.isError) {
        const detail = ev.result ? `：${ev.result}` : '';
        addSystem(`请求失败（${ev.subtype || 'error'}）${detail}`, true);
      }
      setRunning(false);
      loadSessions();
      // 等主进程的 Git 快照结束（turn-settled）后再发下一条；超时兜底
      scheduleQueueDrain();
      if (E2E) {
        const rendered = [...messagesEl.querySelectorAll('.msg')].map(
          (el) => `${el.className}: ${el.innerText.trim().slice(0, 60)}`
        );
        console.log('[e2e] rendered', JSON.stringify(rendered), 'deltas=', e2eDeltaCount);
        const firstAssistant = messagesEl.querySelector('.msg.assistant');
        if (firstAssistant) firstAssistant.scrollIntoView({ block: 'start' });
        // 仅测试模式：展开所有尚未展开的工具卡片，方便截图检查 Bash/Read 视图
        document.querySelectorAll('.tool-head').forEach((head) => {
          if (head.getAttribute('aria-expanded') === 'false') head.click();
        });

        const params = new URLSearchParams(location.search);
        if (params.get('switch') === '1' && !window.__switchTested) {
          window.__switchTested = true;
          (async () => {
            const id = state.sessionId;
            const cwd = state.cwd;
            await openSession({ id, cwd, title: '切换测试', mtime: Date.now() });
            console.log(
              '[e2e] after-switch label=', JSON.stringify($('model-label').textContent),
              'models=', (state.models || []).length,
              'visible=', $('model-label').textContent.trim().length > 0
            );
            window.api.e2eDone();
          })();
          return;
        }
        if (params.get('queue') === '1') {
          window.__queueResults = (window.__queueResults || 0) + 1;
          console.log('[e2e] queue result', window.__queueResults, 'pending=', sendQueue.length);
          if (window.__queueResults >= 2) setTimeout(() => window.api.e2eDone(), 1500);
        } else if (params.get('second') === '1' && !window.__secondSent) {
          window.__secondSent = true;
          setTimeout(async () => {
            inputEl.value = '再回复两个字：好的';
            await send();
          }, 300);
        } else {
          // 给主进程的 Git 快照留出时间（仅测试模式）
          setTimeout(() => window.api.e2eDone(), 1500);
        }
      }
      break;

    case 'error':
      finalizeTurn(currentTurn, { failed: true });
      addSystem(ev.message, true);
      setRunning(false);
      hideWorking();
      permQueue = [];
      hidePermission();
      questionQueue = [];
      hideQuestion();
      if (sendQueue.length) {
        addSystem(`发送队列已暂停（${sendQueue.length} 条未发送）。`, true);
        sendQueue = [];
        renderQueue();
      }
      break;

    case 'stderr':
      // 只展示真正的错误，忽略 CLI 的进度/警告噪声
      if (ev.text && /error|failed|fatal|exception|not found|无法|失败|超时/i.test(ev.text)) {
        addSystem(ev.text, true);
      }
      break;

    // 刷新恢复时重放当前回合的用户消息
    case 'user-local':
      addMessage('user', ev.text || (ev.imageCount ? '（图片）' : ''));
      break;

    case 'turn-diff':
      addTurnDiff(ev);
      // 测试钩子：自动撤销本轮，验证 undo 链路
      if (E2E && new URLSearchParams(location.search).get('undo') === '1') {
        setTimeout(async () => {
          const res = await window.api.undoTurn(ev.id);
          console.log('[e2e] undo', JSON.stringify(res));
        }, 300);
      }
      break;

    case 'turn-diff-undone':
      markTurnDiffUndone(ev.id);
      break;

    case 'turn-settled':
      settleQueueDrain();
      break;
  }
}

// 快照回放完成前先缓存实时事件，避免与恢复的事件重复/乱序
window.api.onEvent((ev) => {
  if (!liveEventsReady) {
    liveEventQueue.push(ev);
    return;
  }
  handleEvent(ev);
});

// ---------------------------------------------------------------- 本轮改动

function disableTurnDiffUndo() {
  document.querySelectorAll('.turn-diff .td-undo').forEach((btn) => {
    if (btn.dataset.done === '1') return;
    btn.disabled = true;
    btn.textContent = '旧回合已过期';
  });
}

const DIFF_STATUS = {
  A: { label: 'A', cls: 'add', title: '新增' },
  M: { label: 'M', cls: 'mod', title: '修改' },
  D: { label: 'D', cls: 'del', title: '删除' },
  R: { label: 'R', cls: 'ren', title: '重命名' },
  C: { label: 'C', cls: 'ren', title: '复制' },
};

function markTurnDiffUndone(id) {
  const card = document.querySelector(`.turn-diff[data-turn-diff="${CSS.escape(String(id))}"]`);
  if (!card) return;
  card.classList.add('undone');
  const btn = card.querySelector('.td-undo');
  if (btn) {
    btn.disabled = true;
    btn.dataset.done = '1';
    btn.textContent = '已撤销';
  }
  const note = card.querySelector('.td-note');
  if (note) note.textContent = '本轮的这些文件改动已经恢复（对话未回退）。';
}

function addTurnDiff(ev) {
  if (!ev || !Array.isArray(ev.files) || !ev.files.length) return;
  // 回合结束到快照完成之间可能已经切了会话，旧会话的卡片不要落到新会话里
  if (ev.sessionId && ev.sessionId !== state.sessionId) return;
  if (document.querySelector(`.turn-diff[data-turn-diff="${CSS.escape(String(ev.id))}"]`)) return;

  const adds = ev.files.reduce((n, f) => n + (f.additions || 0), 0);
  const dels = ev.files.reduce((n, f) => n + (f.deletions || 0), 0);

  const card = document.createElement('div');
  card.className = 'turn-diff';
  card.dataset.turnDiff = ev.id;

  const head = document.createElement('button');
  head.className = 'td-head';
  head.type = 'button';
  head.setAttribute('aria-expanded', 'false');
  head.innerHTML =
    '<svg class="td-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" ' +
    'stroke-linecap="round" stroke-linejoin="round"><path d="M6 3v12"/><circle cx="18" cy="6" r="2.5"/>' +
    '<circle cx="6" cy="18" r="2.5"/><path d="M18 8.5a7.5 7.5 0 0 1-7.5 7.5H8.5"/></svg>' +
    `<span class="td-title">本轮改动 · ${ev.files.length} 个文件</span>` +
    `<span class="td-stat"><span class="add">+${adds}</span> <span class="del">−${dels}</span></span>` +
    '<span class="td-chevron">' + CHEVRON_ICON + '</span>';

  const body = document.createElement('div');
  body.className = 'td-body';
  body.hidden = true;

  const list = document.createElement('div');
  list.className = 'td-files';
  for (const f of ev.files) {
    const meta = DIFF_STATUS[f.status] || { label: f.status || '?', cls: 'mod', title: '' };
    const row = document.createElement('div');
    row.className = 'td-file';

    const badge = document.createElement('span');
    badge.className = `td-status ${meta.cls}`;
    badge.textContent = meta.label;
    badge.title = meta.title;

    const p = document.createElement('span');
    p.className = 'td-path';
    p.textContent = f.path;
    p.title = f.path;

    const num = document.createElement('span');
    num.className = 'td-num';
    num.innerHTML = `<span class="add">+${f.additions || 0}</span> <span class="del">−${f.deletions || 0}</span>`;

    row.append(badge, p, num);
    list.appendChild(row);
  }
  body.appendChild(list);

  if (ev.patch) {
    const pre = document.createElement('pre');
    pre.className = 'td-patch';
    pre.textContent = ev.patch;
    body.appendChild(pre);
    if (ev.patchTruncated) {
      const note = document.createElement('div');
      note.className = 'td-note';
      note.textContent = 'diff 过长，仅显示开头部分。';
      body.appendChild(note);
    }
  }

  const note = document.createElement('div');
  note.className = 'td-note';
  note.textContent = '只回滚文件改动，不会回退 Claude 的对话。';
  body.appendChild(note);

  const undo = document.createElement('button');
  undo.className = 'td-undo';
  undo.type = 'button';
  undo.textContent = ev.canUndo === false ? '已过期' : '撤销本轮文件改动';
  undo.disabled = ev.canUndo === false;
  if (ev.canUndo === false) undo.dataset.done = '1';
  undo.addEventListener('click', async () => {
    if (undo.disabled) return;
    if (!window.confirm(`撤销本轮对 ${ev.files.length} 个文件的改动？\n\n这不会回退对话，也会覆盖你之后对这些文件的修改。`)) return;
    undo.disabled = true;
    undo.textContent = '正在撤销…';
    let res;
    try {
      res = await window.api.undoTurn(ev.id);
    } catch (err) {
      res = { ok: false, error: String(err?.message || err) };
    }
    if (res && res.ok) {
      undo.dataset.done = '1';
      undo.textContent = '已撤销';
      card.classList.add('undone');
      const n = card.querySelector('.td-note');
      if (n) n.textContent = '本轮的这些文件改动已经恢复（对话未回退）。';
      addSystem('已撤销本轮文件改动（对话未回退）。');
    } else {
      undo.disabled = false;
      undo.textContent = '撤销本轮文件改动';
      showToast(res?.error || '撤销失败', true);
    }
  });
  body.appendChild(undo);

  head.addEventListener('click', () => {
    const open = body.hidden;
    body.hidden = !open;
    head.setAttribute('aria-expanded', String(open));
    card.classList.toggle('open', open);
  });

  card.append(head, body);
  appendNode(card);
  if (renderAutoScroll) scrollBottom();
}

// ---------------------------------------------------------------- 输入

function autoResize() {
  inputEl.style.height = 'auto';
  inputEl.style.height = `${Math.min(inputEl.scrollHeight, 180)}px`;
}

/** 启动/发送失败时把用户输入和附件放回输入框，避免消息凭空消失 */
async function restoreDraft(userEl, draftText, draftImages) {
  if (userEl && userEl.parentNode) userEl.remove();
  inputEl.value = draftText;
  attachments = draftImages;
  await renderAttachments();
  autoResize();
  inputEl.focus();
}

async function send() {
  const text = inputEl.value.trim();
  if (!text && attachments.length === 0) return;

  if (!state.cwd) {
    addSystem('尚未选择项目文件夹，请选择一个目录…');
    const folder = await window.api.pickFolder();
    if (!folder) {
      addSystem('已取消选择项目，消息未发送。');
      return;
    }
    state.cwd = folder;
    applyProjectDefaults(state.cwd, { includeModel: true });
    updateCwd();
  }

  // 运行中继续回车：进入队列，不打断当前回合
  if (state.running) {
    enqueueDraft(inputEl.value, attachments);
    inputEl.value = '';
    attachments = [];
    await renderAttachments();
    hideSlash();
    autoResize();
    return;
  }

  const draftText = inputEl.value;
  const draftImages = [...attachments];
  inputEl.value = '';
  attachments = [];
  await renderAttachments();
  hideSlash();
  autoResize();

  await deliver({ text: draftText, images: draftImages });
}

/** 真正发送一条消息；队列复用同一条路径 */
async function deliver(draft, { fromQueue = false } = {}) {
  if (state.running) {
    sendQueue.push(draft);
    renderQueue();
    return;
  }

  const draftText = typeof draft?.text === 'string' ? draft.text : '';
  const text = draftText.trim();
  const images = Array.isArray(draft?.images) ? draft.images : [];
  if (!text && !images.length) return;

  if (!state.cwd) {
    if (fromQueue) {
      sendQueue.unshift(draft);
      renderQueue();
      addSystem('队列已暂停：请先选择项目文件夹。', true);
    }
    return;
  }

  perfSendAt = performance.now();
  perfFirstDeltaLogged = false;
  perfLog('ui-send');

  // 先进入 running，避免渲染附件/启动/发送的 await 期间被重复提交
  setRunning(true);
  resetStream();
  disableTurnDiffUndo();
  let userEl = null;
  try {
    userEl = await addUserMessage(text, images);
  } catch {
    setRunning(false);
    if (fromQueue) {
      sendQueue.unshift(draft);
      renderQueue();
    } else {
      await restoreDraft(null, draftText, [...images]);
    }
    addSystem('渲染附件失败，消息未发送。', true);
    return;
  }
  showWorking('正在发送…');
  setTimeout(() => {
    if (state.running) showWorking('等待模型响应…');
  }, 400);

  let res;
  try {
    res = await window.api.start({
      cwd: state.cwd,
      resumeId: state.resumeId,
      permissionMode: state.permissionMode,
    });
  } catch (err) {
    res = { ok: false, error: String(err && err.message ? err.message : err) };
  }
  if (!res || !res.ok) {
    setRunning(false);
    hideWorking();
    setStatus('idle');
    if (fromQueue) {
      sendQueue.unshift(draft);
      renderQueue();
    } else {
      await restoreDraft(userEl, draftText, [...images]);
    }
    const detail = res && res.error ? `：${res.error}` : '，请确认 claude 在 PATH 中';
    addSystem(`启动 Claude 失败${detail}。`, true);
    return;
  }

  let sent = false;
  try {
    sent = await window.api.send({ text, images });
  } catch {
    sent = false;
  }
  if (!sent) {
    setRunning(false);
    hideWorking();
    setStatus('idle');
    if (fromQueue) {
      sendQueue.unshift(draft);
      renderQueue();
    } else {
      await restoreDraft(userEl, draftText, [...images]);
    }
    addSystem('消息发送失败：Claude 进程未就绪，请重试。', true);
  }
}

// 输入法组合状态（中文输入时 Enter 用于上屏，不应触发发送）
let composing = false;
let enterHandled = false;

inputEl.addEventListener('compositionstart', () => { composing = true; });
inputEl.addEventListener('compositionend', () => { composing = false; });

function isEnterEvent(e) {
  return e.key === 'Enter' || e.keyCode === 13;
}

function isComposingEvent(e) {
  return e.isComposing || composing || e.keyCode === 229;
}

inputEl.addEventListener('keydown', (e) => {
  if (E2E) {
    console.log('[e2e] keydown', e.key, 'code=', e.keyCode, 'composing=', e.isComposing,
      'valueLen=', inputEl.value.length, 'slashHidden=', slashMenuEl.hidden, 'running=', state.running);
  }

  // 斜杠菜单打开时优先处理导航
  if (!slashMenuEl.hidden) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      slashActive = Math.min(slashActive + 1, slashItems.length - 1);
      renderSlash();
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      slashActive = Math.max(slashActive - 1, 0);
      renderSlash();
      return;
    }
    if ((isEnterEvent(e) || e.key === 'Tab') && slashItems.length) {
      e.preventDefault();
      enterHandled = true; // 避免 keyup 再触发一次发送
      chooseSlash(slashActive);
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      hideSlash();
      return;
    }
    if (isEnterEvent(e)) hideSlash(); // 无匹配项时，按 Enter 继续走发送
  }

  if (isEnterEvent(e) && !e.shiftKey && !isComposingEvent(e)) {
    e.preventDefault();
    enterHandled = true;
    send();
  }
});

// 兜底：某些输入法会把 keydown 吞掉，只在 keyup 留下 Enter
inputEl.addEventListener('keyup', (e) => {
  if (!isEnterEvent(e)) return;
  if (enterHandled) {
    enterHandled = false;
    return;
  }
  if (e.shiftKey || isComposingEvent(e)) return;
  e.preventDefault();
  send();
});

inputEl.addEventListener('input', () => {
  autoResize();
  updateSlashMenu();
});

$('send').addEventListener('click', send);
$('stop').addEventListener('click', () => {
  window.api.stop();
  // 清掉未处理的权限/提问请求，避免写入已终止的会话或残留弹窗
  permQueue = [];
  hidePermission();
  questionQueue = [];
  hideQuestion();
  sendQueue = [];
  renderQueue();
  resetStream();
  finalizeTurn(currentTurn, { failed: true });
  setRunning(false);
  setStatus('idle');
  hideWorking();
});
$('new-chat').addEventListener('click', newChat);
$('pick-folder').addEventListener('click', switchWorkspace);

$('model-label').addEventListener('click', (e) => {
  e.stopPropagation();
  toggleModelMenu();
});

$('theme-btn').addEventListener('click', (e) => {
  e.stopPropagation();
  toggleThemeMenu();
});

$('mode-btn').addEventListener('click', (e) => {
  e.stopPropagation();
  toggleModeMenu();
});

document.addEventListener('click', (e) => {
  if (!e.target.closest('.top-right')) {
    closeModelMenu();
    closeThemeMenu();
  }
  if (!e.target.closest('.composer-wrap')) closeModeMenu();
});

// Markdown 链接统一交给系统浏览器（包括流式阶段尚未 enhance 的链接）
messagesEl.addEventListener('click', (e) => {
  const a = e.target.closest && e.target.closest('a');
  if (!a) return;
  e.preventDefault();
  if (a.href) window.api.openExternal(a.href);
});

// 用户上翻时显示「回到底部」，不要在流式输出中强行拽回去
messagesEl.addEventListener('scroll', updateScrollButton, { passive: true });
$('scroll-bottom').addEventListener('click', () => scrollBottom());

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeModelMenu();
    closeThemeMenu();
    closeModeMenu();
  }
});

$('attach').addEventListener('click', async () => {
  const paths = await window.api.pickImages();
  for (const p of paths) await addAttachment(p);
});

document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', async (e) => {
  e.preventDefault();
  if (e.dataTransfer?.files?.length) await handleDroppedFiles(e.dataTransfer.files);
});

// 会话右键菜单：点击别处、滚动、失焦或 Esc 时关闭
document.addEventListener('mousedown', (e) => {
  if (sessionMenuEl && !sessionMenuEl.contains(e.target)) closeSessionMenu();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeSessionMenu();
}, true);
document.addEventListener('scroll', closeSessionMenu, true);
window.addEventListener('blur', closeSessionMenu);
window.addEventListener('resize', closeSessionMenu);

inputEl.addEventListener('paste', async (e) => {
  const items = e.clipboardData?.items;
  if (!items) return;

  const files = [];
  for (const item of items) {
    if (item.kind !== 'file') continue;
    const file = item.getAsFile();
    if (file && (file.type || '').startsWith('image/')) files.push(file);
  }
  if (!files.length) return;

  // 剪贴板截图没有磁盘路径，必须走 data URL
  e.preventDefault();
  for (const file of files) {
    if (file.size > 20 * 1024 * 1024) {
      addSystem('图片过大（单张上限 20MB）。');
      continue;
    }
    await addAttachmentDataUrl(await fileToDataUrl(file), file.name);
  }
});

$('perm-allow').addEventListener('click', () => respondPermission(true, false));
$('perm-deny').addEventListener('click', () => respondPermission(false, false));
$('perm-always').addEventListener('click', () => respondPermission(true, true));

$('q-submit').addEventListener('click', () => respondQuestion(false));
$('q-skip').addEventListener('click', () => respondQuestion(true));

// 提问弹窗内 Enter 提交（输入框里也适用）；Esc 跳过当前提问
$('question-overlay').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    respondQuestion(true);
    return;
  }
  // 只在文本输入框里用 Enter 提交；选项按钮上的 Enter 保留默认的“选中”行为
  if (e.key === 'Enter' && !e.shiftKey && e.target && e.target.classList.contains('q-input')) {
    e.preventDefault();
    respondQuestion(false);
  }
});

// ---------------------------------------------------------------- 启动 / 刷新恢复

function flushLiveEvents(afterSeq = 0) {
  liveEventsReady = true;
  const queued = liveEventQueue;
  liveEventQueue = [];
  for (const ev of queued) {
    if (!afterSeq || (ev.seq || 0) > afterSeq) handleEvent(ev);
  }
}

/**
 * 渲染进程刷新后，主进程仍持有 CLI 进程。这里恢复当前会话：
 * 先渲染已完成的历史，再回放进行中回合的事件（含权限卡片和流式文本）。
 */
async function restoreRuntimeSnapshot() {
  if (!window.api || typeof window.api.snapshot !== 'function') {
    flushLiveEvents(0);
    return false;
  }

  let snap = null;
  try {
    snap = await window.api.snapshot();
  } catch (err) {
    console.error('[restore] snapshot failed', err);
  }
  if (!snap || !snap.sessionId) {
    flushLiveEvents(0);
    return false;
  }

  state = {
    ...state,
    sessionId: snap.sessionId,
    cwd: snap.cwd || state.cwd,
    resumeId: snap.sessionId,
    running: !!snap.running,
    model: snap.model || null,
    pendingModel: null,
    permissionMode: snap.permissionMode || state.permissionMode,
  };
  setSessionTitle(baseName(snap.cwd) || '会话');
  updateCwd();
  updateModeLabel();
  updateModelLabel();
  setActive(snap.sessionId);
  setStatus(snap.status || (snap.running ? 'running' : 'idle'));
  setRunning(!!snap.running);

  let items = [];
  try {
    const h = await window.api.history(snap.sessionId);
    items = Array.isArray(h?.items) ? h.items : [];
    if (!state.cwd && h?.cwd) {
      state.cwd = h.cwd;
      updateCwd();
    }
  } catch (err) {
    console.error('[restore] history failed', err);
  }

  const events = Array.isArray(snap.events) ? snap.events : [];
  const userEv = events.find((e) => e.type === 'user-local');

  // 进行中的用户消息可能已经写进 jsonl；以回放事件为准，避免重复
  if (userEv) {
    const want = (userEv.text || '').trim();
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i].kind === 'user' && (items[i].text || '').trim() === want) {
        items = items.slice(0, i);
        break;
      }
    }
  }

  resetTurns();
  clearMessages();
  if (items.length) renderHistoryItems(items, messagesEl, { autoScroll: false });

  // 先按快照恢复状态；回放的事件（尤其是 result）可以再覆盖它
  setStatus(snap.status || (snap.running ? 'running' : 'idle'));
  setRunning(!!snap.running);

  for (const ev of events) handleEvent(ev);
  flushLiveEvents(snap.seq || 0);

  // 再读一次快照，补上"页面加载中"这一小段可能漏掉的事件
  try {
    const again = await window.api.snapshot();
    if (again) {
      for (const ev of again.events || []) handleEvent(ev);
      if ((again.seq || 0) >= lastEventSeq) {
        if (again.status) setStatus(again.status);
        setRunning(!!again.running);
      }
    }
  } catch { /* 追赶失败不影响已恢复的内容 */ }

  if (state.running) {
    showWorking(state.status === 'waiting-permission' ? '等待你的授权…' : '等待模型响应…');
  }
  loadSessions();
  scrollBottom();
  if (!items.length && !events.length) showEmpty();
  return true;
}

async function boot() {
  setStatus('idle');
  showEmpty();
  updateCwd();
  updateModeLabel();
  updateScrollButton();
  initTheme();
  initModels();

  let restored = false;
  try {
    restored = await restoreRuntimeSnapshot();
  } catch (err) {
    console.error('[restore] failed', err);
    flushLiveEvents(0);
  }
  if (!restored) {
    flushLiveEvents(0);
    const sessions = await loadSessions();
    // 应用整体重启后主进程没有运行快照：自动回到上次打开的会话
    const last = E2E ? null : readLastSession();
    const target = last ? sessions.find((s) => s.id === last.id) : null;
    if (target) {
      await openSession(target);
    } else {
      inputEl.focus();
    }
  }
}

boot();

// 端到端测试：自动发一条不需要工具的问候
if (E2E) {
  const params = new URLSearchParams(location.search);
  const cwd = params.get('cwd');
  state.cwd = cwd;
  updateCwd();
  setTimeout(() => window.api.e2eDone(), 60000);

  const reloaded = params.get('reload') === '1' && sessionStorage.getItem('cds.e2e.reloaded') === '1';
  if (reloaded) {
    setTimeout(() => {
      const msgs = [...messagesEl.querySelectorAll('.msg')]
        .map((el) => `${el.className}: ${el.innerText.trim().slice(0, 50)}`);
      console.log('[e2e] restored', JSON.stringify(msgs), 'running=', state.running, 'session=', state.sessionId);
    }, 1200);
  }

  // enter=1：由主进程模拟真实按键，此处不自动发送
  if (params.get('enter') !== '1' && !reloaded) {
    setTimeout(async () => {
      const cmds = await window.api.listCommands(cwd);
      console.log('[e2e] commands', JSON.stringify(cmds.map((c) => `${c.scope}:${c.name}`)));
      await initModels();
      const m = await window.api.listModels();
      console.log('[e2e] models', JSON.stringify(m));

      inputEl.value = '/';
      await updateSlashMenu();
      await new Promise((r) => setTimeout(r, 150));
      console.log('[e2e] slash items=', document.querySelectorAll('.slash-item').length, 'hidden=', slashMenuEl.hidden);
      inputEl.value = '';
      hideSlash();

      const prompt = params.get('prompt') || '只回复两个字：你好';
      const model = params.get('model');
      if (model) state.pendingModel = model;
      renderModelMenu();
      console.log('[e2e] model menu items=', document.querySelectorAll('.model-item').length);
      closeModelMenu();

      // 走真实的发送路径（含 UI 渲染、启动进程、写 stdin）
      if (params.get('prewarm') === '1') {
        await prewarm();
        console.log('[e2e] prewarmed');
        await new Promise((r) => setTimeout(r, 1500));
      }

      if (params.get('yolo') === '1') {
        await prewarm();
        await new Promise((r) => setTimeout(r, 1600));
        await selectPermissionMode('bypassPermissions');
        console.log('[e2e] yolo enabled, label=', $('mode-btn').textContent);
        await new Promise((r) => setTimeout(r, 1000));
      }

      inputEl.value = prompt;
      await send();
      if (params.get('queue') === '1') {
        inputEl.value = '再回复两个字：好的';
        await send();
        console.log('[e2e] queued length=', sendQueue.length, 'running=', state.running);
      }
      console.log('[e2e] working visible=', !$('working').hidden, 'text=', $('working-text').textContent);
      console.log('[e2e] mode-label', $('mode-btn').textContent, 'theme', state.theme);

      if (params.get('yolo') !== '1') {
        await selectPermissionMode('acceptEdits');
        console.log('[e2e] mode-after', $('mode-btn').textContent);
      }

      const themeBefore = await window.api.getTheme();
      await window.api.setTheme('dark');
      console.log('[e2e] theme', themeBefore, '->', await window.api.getTheme());
      await window.api.setTheme(themeBefore);
    }, 300);
  }
}
