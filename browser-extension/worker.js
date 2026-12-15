importScripts('core.js', 'api.js', 'reads.js', 'updates.js');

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
  const next = serial.then(task).finally(() => reads.flush().catch(() => console.warn('保存请求统计失败。')));
  serial = next.catch(error => setStatus(error.message).catch(() => {}));
  return next;
}

function liveRoomId(url) {
  if (!url?.startsWith(Bmd.liveOrigin + '/')) return null;
  return new URL(url).pathname.match(/^\/(?:blanc\/|h5\/)?([1-9]\d*)\/?$/)?.[1] ?? null;
}

function ownsPlayer(tab, job) {
  const url = tab?.pendingUrl || tab?.url;
  return tab?.id === job.tabId && liveRoomId(url) === job.canonical &&
    new URL(url).searchParams.get('bmd_task') === job.token;
}

function sameRoom(tab, room, info) {
  if (!tab || tab.incognito) return false;
  const id = liveRoomId(tab.pendingUrl || tab.url);
  return id !== null && (id === room || id === info.canonical || id === info.shortId);
}

async function roomAlreadyOpen(room, info, exceptTabId) {
  const tabs = await chrome.tabs.query({ url: Bmd.liveOrigin + '/*' });
  return tabs.some(tab => tab.id !== exceptTabId && sameRoom(tab, room, info));
}

async function yieldToViewer(job) {
  const reason = '已在其他标签页打开该直播间，仅关闭助手的观看页。';
  await closeJob(job, reason);
  await writeLog(job.room, '观看', reason);
}

function setStatus(text) {
  return chrome.storage.local.set({ status: { text, at: Date.now() } });
}

async function normalWindow() {
  const windows = await chrome.windows.getAll({ windowTypes: ['normal'] });
  return windows.find(w => !w.incognito && w.focused) ?? windows.find(w => !w.incognito);
}

// Settings reads can finish concurrently with the scheduler. Serialize log edits separately.
let logWrites = Promise.resolve();
function writeLog(room, task, text, kind = 'info') {
  const at = Date.now();
  logWrites = logWrites.then(async () => {
    if (!task) return chrome.storage.local.remove('runLog');
    const { runLog = [] } = await chrome.storage.local.get('runLog');
    const entry = { at, room, task, text: text.slice(0, 200), kind };
    await chrome.storage.local.set({ runLog: [entry, ...runLog.slice(0, 99)] });
  }).catch(() => console.warn('无法保存本地运行日志。'));
  return logWrites;
}

function logIssue(room, issue) {
  const wait = issue.retryAt > Date.now() ? ' · 服务器要求等待至北京时间 ' + resumeTime.format(issue.retryAt) : '';
  return writeLog(room, issue.task, issue.text + wait, issue.kind);
}

const resumeTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', hourCycle: 'h23', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit',
});

function nextDay(day) {
  return Date.parse(day + 'T00:00:00+08:00') + 24 * 60 * 60_000;
}

function progressFor(progress, day, account) {
  if (progress?.day === day) return progress;
  const ledger = { day, account, rooms: {} };
  // A server Retry-After can extend beyond the daily reset.
  if (progress?.account === account) {
    for (const [id, entry] of Object.entries(progress.rooms)) {
      for (const key of Bmd.activePauses(entry)) {
        const field = key + 'PausedUntil';
        (ledger.rooms[id] ??= {})[field] = entry[field];
      }
    }
    for (const [room, canonical] of Object.entries(progress.aliases ?? {})) {
      if (ledger.rooms[canonical]) (ledger.aliases ??= {})[room] = canonical;
    }
  }
  return ledger;
}

function markPaused(state, key, day, retryAt) {
  if (key === 'like') delete state.likesPending;
  if (key === 'danmaku') delete state.danmakuPending;
  // Never clear badgeAttempted after a charge may have been submitted.
  const until = key === 'check' ? Date.now() + 15 * 60_000 : nextDay(day);
  return state[key + 'PausedUntil'] = Math.max(until, retryAt || 0);
}

async function pauseRoomTask(ledger, room, canonical, key, issue) {
  const state = ledger.rooms[canonical] ??= {};
  if (room !== canonical) (ledger.aliases ??= {})[room] = canonical;
  const until = markPaused(state, key, ledger.day, issue.retryAt);
  await chrome.storage.local.set({ progress: ledger });
  const scope = key === 'check' ? '依赖本次查询的任务等待复查，其他房间照常运行。' : '其他任务按原计划运行。';
  const text = issue.text + '。本房间' + Bmd.pauseLabels[key] + '已暂停，北京时间 ' +
    resumeTime.format(until) + ' 后复查。' + scope;
  await logIssue(room, { ...issue, text });
  return text;
}

// v1.5.1 stored only a display string and retained the rejected batch.
// Migrate only an exact match with a pending batch, keeping the original cooldown.
async function migrateLikeCooldown(cooldown) {
  const match = /^房间 (\d+) · 点赞 · B 站接口限制了请求（HTTP 412）。/.exec(cooldown.text);
  if (!match) return;
  const room = match[1];
  const { progress } = await chrome.storage.local.get('progress');
  const state = progress?.rooms[progress.aliases?.[room] ?? room];
  if (!state?.likesPending) return;
  markPaused(state, 'like', progress.day, cooldown.until);
  await chrome.storage.local.set({ progress });
}

async function pauseTasks(room, issue) {
  resetQueue();
  const manual = issue.kind === 'verification';
  const until = Math.max(Date.now() + 15 * 60_000, issue.retryAt || 0);
  const reason = '房间 ' + room + ' · ' + issue.task + ' · ' + issue.text;
  const text = reason + (manual ? '。请在 B 站完成验证后点击「保存配置」。'
    : '。北京时间 ' + resumeTime.format(until) + ' 后自动复查。');
  await chrome.storage.local.set({ blocked: manual, cooldown: manual ? null : { until, text } });
  await logIssue(room, issue);
  const { job } = await chrome.storage.local.get('job');
  if (job) await closeJob(job, '已暂停观看，' + (room === job.room ? '' : '房间 ' + room + ' · ') +
    issue.task + ' · ' + issue.text);
  await setStatus(text);
}

async function closeJob(job, reason) {
  if (reason && job) await chrome.storage.local.set({ watchStatus: '房间 ' + job.room + ' · ' + reason });
  await chrome.storage.local.remove('job');
  if (!job?.tabId) return;
  const tab = await chrome.tabs.get(job.tabId).catch(() => null);
  if (ownsPlayer(tab, job)) {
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
  if (!ownsPlayer(tab, job) || tab.pendingUrl) return false;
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
      const issue = Bmd.diagnose(error, error.task || '后台检查');
      if (['verification', 'restricted'].includes(issue.kind)) return pauseTasks(item.room.room, issue);
      await logIssue(item.room.room, issue);
      if (error.code === -101) {
        resetQueue();
        const { job } = await chrome.storage.local.get('job');
        if (job) await closeJob(job, '登录失效，暂停观看。');
      }
      if (current === generation || error.code === -101) {
        await setStatus('房间 ' + item.room.room + ' · ' + issue.task + ' · ' + issue.text);
      }
    } finally {
      if (current === generation) scheduleStep();
    }
  }), Math.max(0, queue[0].at - Date.now()));
}

async function scan(force = false) {
  const { settings = Bmd.defaults, job, blocked, cooldown, scanAt = 0, scanDay } =
    await chrome.storage.local.get(['settings', 'job', 'blocked', 'cooldown', 'scanAt', 'scanDay']);
  if (!settings.enabled || blocked || !await normalWindow()) {
    resetQueue();
    if (job) await closeJob(job, '后台任务已暂停。');
    if (scanAt) await chrome.storage.local.remove('scanAt');
    return;
  }
  void checkUpdates().catch(() => {});
  if (cooldown) {
    await migrateLikeCooldown(cooldown);
    if (Date.now() < cooldown.until) return setStatus(cooldown.text);
    await chrome.storage.local.remove('cooldown');
    await writeLog('', '后台检查', '等待时间已结束，重新查询今日进度。');
    force = true;
  }
  const day = Bmd.day();
  if (job) {
    const tab = await chrome.tabs.get(job.tabId).catch(() => null);
    if (job.day !== day || !ownsPlayer(tab, job)) {
      await closeJob(job, job.day !== day ? '已跨天，重新检查今日任务。' : '观看页已关闭或离开直播间。');
    } else if (await roomAlreadyOpen(job.room, job, job.tabId)) {
      await yieldToViewer(job);
    } else if (tab.discarded || Date.now() - job.lastSeen >= 10 * 60_000) {
      await reloadPlayer(job);
    }
  }
  if (!force && scanDay === day && Date.now() - scanAt < Bmd.interval) return;
  // Prioritize rooms that did not get a first turn before the next alarm.
  const pending = new Set(queue.filter(item => item.first && item.day === day).map(item => item.room.room));
  resetQueue();
  await chrome.storage.local.set({ scanAt: Date.now(), scanDay: day });
  await setStatus('正在后台检查今日任务…');
  queue = settings.rooms.map(room => ({ room, day, at: pending.has(room.room) ? 0 : 1, first: true }));
  scheduleStep();
}

async function openPlayer(room, info, day, account, current) {
  // Let simultaneous viewer navigation and window teardown settle before choosing a window.
  await new Promise(resolve => setTimeout(resolve, 750));
  const win = await normalWindow();
  if (!win || current !== generation || day !== Bmd.day() || account !== await Bmd.account()) return;
  if (await roomAlreadyOpen(room.room, info)) {
    const reason = '该直播间已打开，跳过后台观看。';
    const watchStatus = '房间 ' + room.room + ' · ' + reason;
    const previous = await chrome.storage.local.get('watchStatus');
    if (previous.watchStatus !== watchStatus) {
      await chrome.storage.local.set({ watchStatus });
      await writeLog(room.room, '观看', reason);
    }
    return;
  }
  if (current !== generation) return;
  const token = crypto.randomUUID();
  const url = Bmd.liveOrigin + '/' + info.canonical + '?bmd_task=' + token;
  const player = await chrome.tabs.create({ url: 'about:blank', active: false, windowId: win.id });
  const job = { token, tabId: player.id, room: room.room, day, account, ...info, lastSeen: Date.now() };
  try {
    await chrome.storage.local.set({ job, watchStatus: '房间 ' + room.room + ' · 正在打开播放器' });
    await chrome.tabs.update(player.id, { muted: true, autoDiscardable: false });
    await chrome.tabs.update(player.id, { url });
    await writeLog(room.room, '观看', '已打开静音直播间。');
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

function targetsMet(room, state, day, watching = false, paused = []) {
  // During the first five minutes the server may still show yesterday's completed panel.
  const tasks = state?.tasksAt >= Date.parse(day + 'T00:05:00+08:00') ? state.tasks : null;
  return (watching || paused.includes('watch') || Bmd.remaining(tasks?.watchLive, room.watchRounds) === 0) &&
    (paused.includes('like') || Bmd.remaining(tasks?.like, room.likeRounds) === 0) &&
    (paused.includes('danmaku') || Bmd.remaining(tasks?.sendDanmu, room.danmaku.length) === 0) &&
    (paused.includes('badge') || Bmd.remaining(tasks?.feedLight, room.fanBadgeMaxBatteries ? 1 : 0) === 0);
}

function showPauses(id, state, paused) {
  const summary = paused.map(key => Bmd.pauseLabels[key] + '暂停至北京时间 ' + resumeTime.format(state[key + 'PausedUntil']));
  return setStatus('房间 ' + id + ' · ' + summary.join('，'));
}

// Settings reads share observations, never start a scan or change submission counters.
async function readRoomProgress(id, fresh) {
  const { settings, progress, cooldown } = await chrome.storage.local.get(['settings', 'progress', 'cooldown']);
  const room = settings?.rooms.find(room => room.room === id);
  if (!room) throw new Error('请先保存直播间配置。');
  const day = Bmd.day();
  const account = await Bmd.account();
  const same = progress?.account === account && progress.day === day;
  const state = same && progress.rooms[progress.aliases?.[id] ?? id];
  if (cooldown?.until > Date.now() || state?.checkPausedUntil > Date.now()) throw new Error('接口受限，等待复查。');
  if (!fresh && settings.enabled && state?.tasks && targetsMet(room, state, day) &&
      (room.watchRounds || room.likeRounds || room.danmaku.length || room.fanBadgeMaxBatteries)) {
    return { day, tasks: state.tasks, at: state.tasksAt };
  }
  const info = await reads.room(id, day, account, fresh);
  const result = await reads.progress(info, day, account, fresh);
  if (same && state && result.at > (state.tasksAt ?? 0)) {
    recordTasks(progress, id, info.canonical, result.tasks, result.at);
    await chrome.storage.local.set({ progress });
  }
  return { day, ...result };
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
  const ledger = progressFor(progress, day, account);
  ledger.account = account;
  const knownId = ledger.aliases?.[room.room] ?? room.room;
  const checkUntil = ledger.rooms[knownId]?.checkPausedUntil;
  const waiting = until => setStatus('房间 ' + room.room + ' · 后台查询暂停至北京时间 ' + resumeTime.format(until));
  if (checkUntil > Date.now()) return waiting(checkUntil);
  const watching = job?.canonical === knownId && job.day === day && job.account === account;
  const known = ledger.rooms[knownId];
  const held = Bmd.activePauses(known);
  if (!item.verify && targetsMet(room, known, day, watching, held)) {
    if (!item.first) return;
    if (held.length) return showPauses(room.room, known, held);
    const enabled = room.watchRounds || room.likeRounds || room.danmaku.length || room.fanBadgeMaxBatteries;
    return setStatus('房间 ' + room.room + ' · ' + (!enabled ? '未启用任务。' :
      watching ? '观看页正在独立检查进度。' : '今日目标已完成，等待次日检查。'));
  }
  async function checkFailure(error, task, id) {
    error.task = task;
    const issue = Bmd.diagnose(error, task);
    if (!issue.taskRestricted) throw error;
    const text = await pauseRoomTask(ledger, room.room, id, 'check', issue);
    await setStatus('房间 ' + room.room + ' · ' + text);
  }
  let info;
  try {
    info = await reads.room(room.room, day, account);
  } catch (error) {
    return checkFailure(error, '后台检查开播', knownId);
  }
  if (!['live', 'offline', 'replay'].includes(info.status)) throw new Error('无法确认开播状态。');
  const state = ledger.rooms[info.canonical] ??= ledger.rooms[room.room] ?? {};
  const save = () => chrome.storage.local.set({ progress: ledger });
  const paused = Bmd.activePauses(state);
  if (paused.length && room.room !== info.canonical && ledger.aliases?.[room.room] !== info.canonical) {
    (ledger.aliases ??= {})[room.room] = info.canonical;
    await save();
  }
  if (paused.includes('check')) return waiting(state.checkPausedUntil);
  const notes = [...(item.failures ?? [])];
  const report = async () => {
    const summary = notes.join('，') || '等待下一次检查。';
    if (notes.length) await writeLog(room.room, '后台任务', summary);
    await setStatus('房间 ' + room.room + ' · ' + summary);
  };
  async function api(op, fields = {}) {
    const request = { op, info, account, day, active: () => current === generation, ...fields };
    try {
      const result = await Bmd.execute(request);
      if (request.postStarted && op !== 'like') reads.invalidate(info);
      return result;
    } catch (error) {
      if (request.postStarted) reads.invalidate(info);
      error.task = { danmaku: '发送弹幕', badge: '投喂灯牌',
        price: '核对灯牌价格', like: '点赞' }[op];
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

  const mayWatch = item.first && !job && info.status === 'live' && room.watchRounds && !paused.includes('watch');
  const maySend = info.status === 'offline' && room.danmaku.length && !item.skipDanmaku && !paused.includes('danmaku');
  const mayFeed = item.first && room.fanBadgeMaxBatteries && !state.badgeAttempted && !paused.includes('badge');
  const likeTarget = room.likeRounds * 30;
  const mayLike = likeTarget > 0 && !item.skipLikes && !paused.includes('like');
  if (!mayWatch && !maySend && !mayFeed && !mayLike && !item.verify) {
    if (item.first && paused.length) return showPauses(room.room, state, paused);
    if (item.first) await report();
    return;
  }

  let snapshot;
  try {
    // Recheck the server after the credit grace period before considering any extra batch.
    const retryDue = mayLike && Date.now() >= state.likeRetryAt;
    snapshot = await reads.progress(info, day, account, item.verify || retryDue);
  } catch (error) {
    return checkFailure(error, '后台查询进度', info.canonical);
  }
  if (day !== Bmd.day() || current !== generation) return;
  const { tasks } = snapshot;
  recordTasks(ledger, room.room, info.canonical, tasks, snapshot.at);
  if (tasks.sendDanmu?.done || tasks.sendDanmu?.current > state.danmakuPending) delete state.danmakuPending;
  // Don't initialize counters from a completed panel. It may still be yesterday's
  // result, and a subsequent reset to zero would look like a progress rollback.
  if (mayLike && (state.likeRound != null || Bmd.remaining(tasks.like, room.likeRounds) !== 0)) {
    reconcileLikes(state, tasks.like);
  }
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
    if (left == null || state.likes % 30 === 0) reads.invalidate(info);
    if (left != null && state.likes === task.current * 30 + 30) state.likeRetryAt = Date.now() + 30_000;
    await save();
    repeat = true;
    notes.push('已提交 ' + count + ' 次点赞，等待复查');
  }

  for (const [key, action] of [['danmaku', danmaku], ['badge', badge], ['like', likes]]) {
    const label = Bmd.pauseLabels[key];
    try {
      await action();
    } catch (error) {
      const issue = Bmd.diagnose(error, error.task || label);
      if (issue.taskRestricted) {
        await pauseRoomTask(ledger, room.room, info.canonical, key, issue);
        notes.push('本房间' + label + '已暂停');
        continue;
      }
      // Do not count a rejected batch. Timeouts and 5xx responses remain uncertain.
      if (action === likes && state.likesPending && (Number.isInteger(error.code) ||
          (error.httpStatus >= 400 && error.httpStatus < 500 && error.httpStatus !== 408))) {
        delete state.likesPending;
        await save();
      }
      if (['verification', 'restricted', 'login'].includes(issue.kind)) throw error;
      await logIssue(room.room, issue);
      const failure = label + '失败，' + issue.text;
      notes.push(failure);
      // A timeout may follow a successful write.
      if (!Number.isInteger(error.code)) return report();
      item.failures = [...(item.failures ?? []), failure];
      if (action === danmaku) {
        delete state.danmakuPending;
        item.skipDanmaku = true;
      }
      if (action === likes) {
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
  if (message.type === 'watchProgress') {
    let info;
    try {
      if (job.account !== await Bmd.account()) throw new Error('登录账号已变化，停止观看。');
      info = await reads.room(job.room, job.day, job.account);
      if (info.status !== 'live' || info.canonical !== job.canonical || info.uid !== job.uid) return { info };
      const result = await reads.progress(info, job.day, job.account);
      return { info, tasks: result.tasks, tasksAt: result.at };
    } catch (error) {
      return { issue: Bmd.diagnose(error, info ? '观看页查询进度' : '观看页检查开播') };
    }
  }
  const watchStatus = '房间 ' + room.room + ' · ' + String(message.status ?? '').slice(0, 160);
  if (message.tasks && Number.isFinite(message.tasksAt)) {
    const stored = await chrome.storage.local.get('progress');
    const progress = progressFor(stored.progress, job.day, job.account);
    if (progress.account === job.account) {
      recordTasks(progress, job.room, job.canonical, message.tasks, message.tasksAt);
      await chrome.storage.local.set({ progress });
    }
  }
  if (message.type === 'done') {
    if (message.blocked && !message.issue) {
      // An already-open v1.5.0 tab cannot distinguish a rate limit from a prompt.
      return pauseTasks(job.room, { task: '旧版观看页', kind: 'verification', text: '无法确认暂停原因' });
    }
    if (message.issue?.taskRestricted && message.issue.kind === 'restricted') {
      const { progress } = await chrome.storage.local.get('progress');
      const ledger = progressFor(progress, job.day, job.account);
      if (ledger.account !== job.account) return closeJob(job, '账号已变化，停止观看。');
      const text = await pauseRoomTask(ledger, job.room, job.canonical, 'watch', message.issue);
      await closeJob(job, text);
      return true;
    }
    if (['verification', 'restricted'].includes(message.issue?.kind)) return pauseTasks(job.room, message.issue);
    if (message.issue) await logIssue(job.room, message.issue);
    else await writeLog(job.room, '观看', message.status);
    await chrome.storage.local.set({ watchStatus });
    await closeJob(job);
    return true;
  }
  if (!['checkpoint', 'claim'].includes(message.type)) return null;
  if (message.issue) await logIssue(job.room, message.issue);
  else if (message.type === 'checkpoint' && message.status && message.status !== job.lastStatus) {
    await writeLog(job.room, '观看', message.status);
  }
  if (message.status) job.lastStatus = message.status;
  job.lastSeen = Date.now();
  await chrome.storage.local.set(message.status ? { job, watchStatus } : { job });
  const reloading = message.reload === true && await reloadPlayer(job);
  return { room, job, reloading };
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || !message?.type) return false;
  if (message.type === 'clearLog' && sender.url === chrome.runtime.getURL('options.html')) {
    writeLog().then(() => respond(true));
    return true;
  }
  if (message.type === 'updates' && sender.url === chrome.runtime.getURL('options.html')) {
    checkUpdates(message.action, message.tag).then(respond, () => respond(null));
    return true;
  }
  if (message.type === 'roomProgress' && sender.url === chrome.runtime.getURL('options.html')) {
    enqueue(async () => {
      try {
        return await readRoomProgress(message.room, message.fresh === true);
      } catch (error) {
        const issue = Bmd.diagnose(error, '配置页查询进度');
        await logIssue(message.room, issue);
        return { error: issue.text, code: error.code };
      }
    }).then(respond);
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
// A viewer may open a room after our background tab has already started.
chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  const url = change.url ?? (change.status === 'complete' ? tab.url : null);
  if (tab.incognito || !liveRoomId(url)) return;
  void enqueue(async () => {
    const { job } = await chrome.storage.local.get('job');
    if (!job || tabId === job.tabId) return;
    const viewer = await chrome.tabs.get(tabId).catch(() => null);
    if (sameRoom(viewer, job.room, job)) await yieldToViewer(job);
  });
});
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
