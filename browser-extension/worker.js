importScripts('core.js', 'api.js', 'updates.js');

let serial = Promise.resolve();
const alarm = 'bmd-scan';
const midnight = 'bmd-midnight';

async function ensureAlarms() {
  if (!await chrome.alarms.get(alarm)) {
    await chrome.alarms.create(alarm, { periodInMinutes: Bmd.interval / 60_000 });
  }
  // Beijing midnight plus a short grace period for the server's daily reset.
  const dayMs = 24 * 60 * 60_000;
  const offset = 8 * 60 * 60_000 - 5000;
  const next = (Math.floor((Date.now() + offset) / dayMs) + 1) * dayMs - offset;
  const scheduled = await chrome.alarms.get(midnight);
  if (!scheduled || Math.abs(scheduled.scheduledTime - next) > 1000) {
    await chrome.alarms.create(midnight, { when: next });
  }
}

function enqueue(task) {
  const next = serial.then(task);
  serial = next.catch(error => setStatus(error.message).catch(() => {}));
  return next;
}

function tokenOf(url) {
  return url ? new URL(url).searchParams.get('bmd_task') : null;
}

function setStatus(text) {
  return chrome.storage.local.set({ status: { text, at: Date.now() } });
}

async function normalWindow() {
  const windows = await chrome.windows.getAll({ windowTypes: ['normal'] });
  return windows.find(w => !w.incognito && w.focused) ?? windows.find(w => !w.incognito);
}

async function pauseForVerification() {
  resetQueue();
  await chrome.storage.local.set({ blocked: true });
  const { job } = await chrome.storage.local.get('job');
  if (job) await closeJob(job, '已暂停观看，等待处理 B 站验证。');
  await setStatus('B 站要求验证或限制了请求。请到 B 站处理，确认恢复后点击「保存配置」重试。');
}

async function closeJob(job, reason) {
  if (reason && job) await chrome.storage.local.set({ watchStatus: '房间 ' + job.room + ' · ' + reason });
  await chrome.storage.local.remove('job');
  if (!job?.tabId) return;
  const tab = await chrome.tabs.get(job.tabId).catch(() => null);
  if (tab && [tab.url, tab.pendingUrl].some(url => tokenOf(url) === job.token)) {
    await chrome.tabs.remove(tab.id).catch(() => {});
  }
}

let timer;
let queue = [];
let generation = 0;

function resetQueue() {
  clearTimeout(timer);
  queue = [];
  generation++;
}

async function reloadPlayer(job) {
  const tab = await chrome.tabs.get(job.tabId).catch(() => null);
  if (!tab || tab.pendingUrl || tokenOf(tab.url) !== job.token) return false;
  if (Date.now() - (job.reloadedAt ?? 0) < Bmd.interval) return false;
  job.reloadedAt = Date.now();
  job.lastSeen = job.reloadedAt;
  await chrome.storage.local.set({ job });
  return chrome.tabs.reload(job.tabId).then(() => true, () => false);
}

function scheduleStep() {
  if (!queue.length) return;
  queue.sort((a, b) => a.at - b.at);
  const current = generation;
  timer = setTimeout(() => void enqueue(async () => {
    if (current !== generation) return;
    const item = queue.shift();
    try {
      await step(item, current);
    } catch (error) {
      if (Bmd.requiresVerification(error)) return pauseForVerification();
      if (error.code === -101) {
        resetQueue();
        const { job } = await chrome.storage.local.get('job');
        if (job) await closeJob(job, '登录失效，暂停观看。');
      }
      if (current === generation || error.code === -101) await setStatus('房间 ' + item.room.room + ' · ' + error.message);
    } finally {
      if (current === generation) scheduleStep();
    }
  }), Math.max(0, queue[0].at - Date.now()));
}

async function scan(force = false) {
  const { settings = Bmd.defaults, job, blocked, scanAt = 0, scanDay } =
    await chrome.storage.local.get(['settings', 'job', 'blocked', 'scanAt', 'scanDay']);
  if (!settings.enabled || blocked || !await normalWindow()) {
    resetQueue();
    if (job) await closeJob(job, '后台任务已暂停。');
    if (scanAt) await chrome.storage.local.remove('scanAt');
    return;
  }
  void checkUpdates().catch(() => {});
  const day = Bmd.day();
  if (job) {
    const tab = await chrome.tabs.get(job.tabId).catch(() => null);
    if (!tab || job.day !== day || ![tab.url, tab.pendingUrl].some(url => tokenOf(url) === job.token)) {
      await closeJob(job, job.day !== day ? '已跨天，重新检查今日任务。' : '观看页已关闭或离开直播间。');
    } else if (tab.discarded || Date.now() - job.lastSeen >= 10 * 60_000) {
      await reloadPlayer(job);
    }
  }
  if (!force && scanDay === day && Date.now() - scanAt < Bmd.interval) return;
  resetQueue();
  await chrome.storage.local.set({ scanAt: Date.now(), scanDay: day });
  await setStatus('正在后台检查今日任务…');
  queue = settings.rooms.map(room => ({ room, day, at: 0, first: true }));
  scheduleStep();
}

async function openPlayer(room, info, day, account, current) {
  const win = await normalWindow();
  if (!win || current !== generation || day !== Bmd.day() || account !== await Bmd.account()) return;
  const token = crypto.randomUUID();
  const url = Bmd.liveOrigin + '/' + info.canonical + '?bmd_task=' + token;
  const player = await chrome.tabs.create({ url: 'about:blank', active: false, windowId: win.id });
  const job = { token, tabId: player.id, room: room.room, day, account, ...info, lastSeen: Date.now() };
  try {
    await chrome.storage.local.set({ job, watchStatus: '房间 ' + room.room + ' · 正在打开播放器' });
    await chrome.tabs.update(player.id, { muted: true, autoDiscardable: false });
    await chrome.tabs.update(player.id, { url });
  } catch (error) {
    await chrome.storage.local.remove('job');
    await chrome.tabs.remove(player.id).catch(() => {});
    throw error;
  }
}

// The API accepts batches of clicks, but task progress only reports whole rounds.
function reconcileLikes(state, task) {
  if (task?.done) delete state.likesPending;
  if (task?.current == null || (state.likeRound != null && task.current < state.likeRound)) return;
  const confirmed = task.current * 30;
  if (state.likeRound === undefined) {
    // Import 1.1.0 counters without treating the last uncredited round as complete.
    state.likes = Math.max(confirmed, Math.min(confirmed + 30, state.likesPending ?? state.likes ?? 0));
  } else if (task.current > state.likeRound) {
    state.likes = confirmed;
    delete state.likeRetryAt;
  } else if (state.likesPending) {
    // A worker restart or timeout may have interrupted the response. Count this batch once.
    state.likes = state.likesPending;
  }
  state.likeRound = task.current;
  delete state.likesPending;
  if (state.likes >= confirmed + 30) state.likeRetryAt ??= Date.now() + 30_000;
}

// Settings reads must never start a scan or change the interaction ledger.
async function readRoomProgress(id) {
  const { settings } = await chrome.storage.local.get('settings');
  if (!settings?.rooms.some(room => room.room === id)) throw new Error('请先保存直播间配置。');
  const day = Bmd.day();
  const account = await Bmd.account();
  const info = await Bmd.broadcast(id);
  const tasks = await Bmd.execute({ op: 'progress', info, account, day });
  return { day, tasks, at: Date.now() };
}

function recordTasks(ledger, room, canonical, tasks, at) {
  const state = ledger.rooms[canonical] ??= {};
  if (state.tasksAt > at) return;
  state.tasks = tasks;
  state.tasksAt = at;
  if (room !== canonical) {
    ledger.aliases ??= {};
    ledger.aliases[room] = canonical;
  }
}

async function step(item, current) {
  const { room, day } = item;
  if (day !== Bmd.day()) return;
  const { progress, job } = await chrome.storage.local.get(['progress', 'job']);
  const account = await Bmd.account();
  if (progress?.day === day && progress.account && progress.account !== account) {
    throw new Error('登录账号已切换，今日任务暂停。');
  }
  const info = await Bmd.broadcast(room.room);
  if (!['live', 'offline', 'replay'].includes(info.status)) throw new Error('无法确认开播状态。');
  const mayWatch = item.first && !job && info.status === 'live' && room.watchRounds;
  const ledger = progress?.day === day ? progress : { day, rooms: {} };
  ledger.account = account;
  const state = ledger.rooms[info.canonical] ??= ledger.rooms[room.room] ?? {};
  const save = () => chrome.storage.local.set({ progress: ledger });
  const notes = [...(item.failures ?? [])];
  const report = () => setStatus('房间 ' + room.room + ' · ' + (notes.join('，') || '等待下一次检查。'));
  async function api(op, fields = {}) {
    const request = { op, info, account, day, active: () => current === generation, ...fields };
    try {
      return await Bmd.execute(request);
    } catch (error) {
      // Keep reservations after an ambiguous POST, never for a failed preflight.
      if (!request.postStarted || error.code === -101) {
        const key = { danmaku: 'danmakuPending', badge: 'badgeAttempted', like: 'likesPending' }[op];
        if (key) {
          delete state[key];
          await save();
        }
      }
      throw error;
    }
  }

  const maySend = info.status === 'offline' && room.danmaku.length && !item.skipDanmaku;
  const mayFeed = item.first && room.fanBadgeMaxBatteries && !state.badgeAttempted;
  const likeTarget = room.likeRounds * 30;
  const mayLike = likeTarget > 0 && !item.skipLikes;
  if (!mayWatch && !maySend && !mayFeed && !mayLike && !item.verify) {
    if (item.first) await report();
    return;
  }

  const tasks = await api('progress');
  if (day !== Bmd.day() || current !== generation) return;
  recordTasks(ledger, room.room, info.canonical, tasks, Date.now());
  if (tasks.sendDanmu?.done || tasks.sendDanmu?.current > state.danmakuPending) delete state.danmakuPending;
  if (mayLike) reconcileLikes(state, tasks.like);
  await save();

  if (mayWatch && tasks.watchLive?.minutes && Bmd.remaining(tasks.watchLive, room.watchRounds) > 0) {
    await openPlayer(room, info, day, account, current);
  }
  let verify = false;
  let repeat = false;
  async function badge() {
    if (!mayFeed || Bmd.remaining(tasks.feedLight, 1) !== 1) {
      if (state.badgeAttempted && room.fanBadgeMaxBatteries) {
        notes.push(tasks.feedLight?.done ? '灯牌已完成' : '灯牌已尝试，尚未确认入账');
      }
      return;
    }
    const budget = room.fanBadgeMaxBatteries;
    const price = await api('price', { budget });
    if (!price) return notes.push('灯牌信息不符或超出预算，已跳过');
    // Reserve before a potentially irreversible request, including across worker restarts.
    state.badgeAttempted = true;
    await save();
    const submitted = await api('badge', { budget, price });
    if (submitted) {
      verify = true;
      notes.push('灯牌已提交，等待入账');
    } else {
      delete state.badgeAttempted;
      await save();
      notes.push('灯牌复核未通过，已跳过');
    }
  }

  async function danmaku() {
    if (!maySend) return;
    if (!Bmd.remaining(tasks.sendDanmu, room.danmaku.length)) {
      return notes.push(tasks.sendDanmu ? '弹幕已完成' : '弹幕进度未知，已跳过');
    }
    const index = tasks.sendDanmu.current;
    if (Number.isInteger(state.danmakuPending)) {
      return notes.push('上次弹幕尚未入账，暂停发送');
    }
    state.danmakuPending = index;
    await save();
    if (await api('danmaku', { text: room.danmaku[index] })) {
      verify = true;
      notes.push('弹幕 ' + index + '/' + room.danmaku.length + '，等待入账');
    } else {
      delete state.danmakuPending;
      await save();
      notes.push('直播状态变化，暂停发送');
    }
  }

  async function likes() {
    if (!mayLike) return;
    const task = tasks.like;
    const left = Bmd.remaining(task, room.likeRounds);
    if (left === 0) return notes.push('点赞已达标' + (task.current == null ? '' : ' ' + task.current + '/' + task.limit));
    let limit = likeTarget;
    if (left != null) {
      if (task.current < state.likeRound) return notes.push('点赞进度回退，等待复查');
      const progress = '点赞 ' + task.current + '/' + task.limit;
      limit = task.current * 30 + 60;
      if (state.likes >= limit) return notes.push(progress + '，补赞后仍未入账，等待进度更新');
      if (Date.now() < state.likeRetryAt) {
        repeat = true;
        return notes.push(progress + '，等待入账');
      }
      notes.push(progress);
    } else if (state.likeRound != null || (state.likes ?? 0) >= limit) {
      return notes.push('点赞进度暂时无法确认，等待复查');
    }
    if (state.likesPending) return notes.push('上次点赞结果未知，暂停点赞');
    const count = Math.min(10, limit - (state.likes ?? 0));
    state.likesPending = (state.likes ?? 0) + count;
    await save();
    await api('like', { count });
    state.likes = state.likesPending;
    delete state.likesPending;
    if (left != null && state.likes === task.current * 30 + 30) state.likeRetryAt = Date.now() + 30_000;
    await save();
    repeat = true;
    notes.push('已提交 ' + count + ' 次点赞，等待复查');
  }

  for (const [label, action] of [['弹幕', danmaku], ['灯牌', badge], ['点赞', likes]]) {
    try {
      await action();
    } catch (error) {
      if (Bmd.requiresVerification(error) || error.code === -101) throw error;
      const failure = label + '失败，' + error.message;
      notes.push(failure);
      // A timeout may follow a successful write.
      if (!Number.isInteger(error.code)) return report();
      item.failures = [...(item.failures ?? []), failure];
      if (action === danmaku) {
        delete state.danmakuPending;
        item.skipDanmaku = true;
      }
      if (action === likes) {
        delete state.likesPending;
        item.skipLikes = true;
      }
      await save();
    }
  }
  await report();
  if ((verify || repeat) && current === generation) {
    queue.push({ ...item, first: false, at: Date.now() + (verify ? 15_000 : 10_000), verify });
  }
}

async function handle(message, sender) {
  if (message.type === 'settings' && sender.url === chrome.runtime.getURL('options.html')) {
    const rooms = Bmd.validate(message.rooms);
    const enabled = message.enabled === true;
    if (enabled && !rooms.length) throw new Error('请先配置至少一个直播间。');
    const { job } = await chrome.storage.local.get('job');
    await chrome.storage.local.set({ settings: { enabled, rooms }, blocked: false });
    if (job) await closeJob(job, enabled ? '配置已更新，重新检查任务。' : '自动任务已关闭。');
    await setStatus(enabled ? '自动任务已开启。' : '自动任务已关闭。');
    await scan(true);
    return true;
  }
  const { settings = Bmd.defaults, job } = await chrome.storage.local.get(['settings', 'job']);
  if (!job || !settings.enabled || job.tabId !== sender.tab?.id || job.token !== message.token ||
      sender.url !== Bmd.liveOrigin + '/' + job.canonical + '?bmd_task=' + job.token) return null;
  if (job.day !== Bmd.day()) {
    await closeJob(job, '已跨天，重新检查今日任务。');
    await scan();
    return null;
  }
  const room = settings.rooms.find(entry => entry.room === job.room);
  if (!room) return null;
  if (message.type === 'claim') {
    if (job.claimed && job.documentId === sender.documentId) return null;
    job.documentId = sender.documentId;
    job.claimed = true;
  } else if (!job.claimed || job.documentId !== sender.documentId) {
    return null;
  }
  const watchStatus = '房间 ' + room.room + ' · ' + String(message.status ?? '').slice(0, 160);
  if (message.tasks && Number.isFinite(message.tasksAt)) {
    const stored = await chrome.storage.local.get('progress');
    const progress = stored.progress?.day === job.day ? stored.progress : { day: job.day, account: job.account, rooms: {} };
    if (progress.account === job.account) {
      recordTasks(progress, job.room, job.canonical, message.tasks, message.tasksAt);
      await chrome.storage.local.set({ progress });
    }
  }
  if (message.type === 'done') {
    if (message.blocked) return pauseForVerification();
    await chrome.storage.local.set({ watchStatus });
    await closeJob(job);
    return true;
  }
  if (!['checkpoint', 'claim'].includes(message.type)) return null;
  job.lastSeen = Date.now();
  await chrome.storage.local.set(message.status ? { job, watchStatus } : { job });
  const reloading = message.reload === true && await reloadPlayer(job);
  return { room, job, reloading };
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || !message?.type) return false;
  if (message.type === 'updates' && sender.url === chrome.runtime.getURL('options.html')) {
    checkUpdates(message.action, message.tag).then(respond, () => respond(null));
    return true;
  }
  if (message.type === 'roomProgress' && sender.url === chrome.runtime.getURL('options.html')) {
    readRoomProgress(message.room).then(respond, error => respond({ error: error.message, code: error.code }));
    return true;
  }
  if (message.type === 'settings' && sender.url === chrome.runtime.getURL('options.html')) resetQueue();
  enqueue(() => handle(message, sender)).then(respond, error => respond({ error: error.message }));
  return true;
});
chrome.action.onClicked.addListener(() => { void chrome.runtime.openOptionsPage(); });
chrome.alarms.onAlarm.addListener(event => {
  if (event.name !== alarm && event.name !== midnight) return;
  void ensureAlarms();
  void enqueue(() => scan(event.name === alarm));
});
chrome.tabs.onRemoved.addListener(tabId => void enqueue(async () => {
  const { job } = await chrome.storage.local.get('job');
  if (job?.tabId === tabId) await closeJob(job, '观看页已关闭，等待下次检查。');
}));
chrome.windows.onCreated.addListener(win => {
  if (win.type === 'normal' && !win.incognito) void enqueue(() => scan());
});
chrome.windows.onRemoved.addListener(() => void enqueue(async () => {
  if (!await normalWindow()) await scan();
}));

function startBackground() {
  void ensureAlarms();
  void enqueue(async () => {
    const { job } = await chrome.storage.local.get('job');
    if (job) await closeJob(job, '扩展已启动，重新检查任务。');
    await scan(true);
  });
}
chrome.runtime.onStartup.addListener(startBackground);
chrome.runtime.onInstalled.addListener(startBackground);
void ensureAlarms();
