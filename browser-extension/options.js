import './core.js';

const $ = id => document.getElementById(id);
const rows = $('rooms');
const form = $('settings');
const enabled = $('enabled');
const submit = form.querySelector('[type=submit]');
const installed = chrome.runtime.getManifest().version;
$('version').textContent = 'v' + installed;

function showUpdate(info, manual = false) {
  const release = info?.release;
  const visible = release && (!info.muted || manual);
  $('release').hidden = !visible;
  let status = '已是最新版本';
  if (!info || info.failed) status = visible ? '检查失败，显示上次记录' : '检查失败，请稍后重试';
  else if (visible) status = '有新版本可用';
  else if (info.muted === 'later') status = '明天再提醒';
  else if (info.muted === 'ignore') status = '已忽略 v' + release.version;
  $('update-status').textContent = status;
  if (!visible) return;
  const base = 'https://github.com/YukiSora628/BiliMedalDaily/releases/';
  const tag = encodeURIComponent(release.tag);
  $('release').dataset.tag = release.tag;
  $('release-title').textContent = '发现新版本 v' + release.version;
  $('release-page').href = base + 'tag/' + tag;
  $('download').href = release.zip ? base + 'download/' + tag + '/BiliMedalDaily.zip' : $('release-page').href;
  $('download').textContent = release.zip ? '立即下载' : '前往发布页';
  // Release notes are remote text, never insert them as HTML.
  $('release-notes').textContent = release.notes
    .replace(/^#{1,6}\s+/gm, '').replace(/^[-*] /gm, '• ').replace(/\*\*/g, '')
    .replace(/\[([^\]\n]+)\]\(https?:\/\/[^)\n]+\)/g, '$1') || '请前往发布页查看更新说明。';
}

async function requestUpdate(action) {
  const button = $('check-update');
  button.disabled = true;
  if (action === 'auto' || action === 'manual') $('update-status').textContent = '正在检查…';
  try {
    const info = await chrome.runtime.sendMessage({ type: 'updates', action, tag: $('release').dataset.tag });
    showUpdate(info, action === 'manual');
  } catch {
    $('update-status').textContent = '检查失败，请刷新页面重试';
  } finally {
    button.disabled = false;
  }
}

$('check-update').addEventListener('click', () => void requestUpdate('manual'));
for (const action of ['later', 'ignore']) {
  $(action).addEventListener('click', () => void requestUpdate(action));
}
void requestUpdate('auto');

let removed = null;
let nextId = 0;
const snapshots = new Map();
const time = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', hourCycle: 'h23', hour: '2-digit', minute: '2-digit',
});

function roomProgress(id) {
  const progress = state.progress;
  return progress?.rooms[progress.aliases?.[id] ?? id];
}

function renderProgress(row) {
  const id = row.dataset.savedRoom;
  const panel = row.querySelector('.daily');
  panel.hidden = !id || id !== row.querySelector('[name=room]').value.trim();
  if (panel.hidden) return;
  const snapshot = snapshots.get(id);
  const today = snapshot?.day === Bmd.day() ? snapshot : null;
  const refresh = panel.querySelector('.refresh');
  const entry = roomProgress(id);
  refresh.disabled = Boolean(today?.loading) || entry?.checkPausedUntil > Date.now();
  refresh.setAttribute('aria-label', '刷新房间 ' + id + ' 的今日进度');
  let updated = today?.tasks ? '今日记录' : '暂无数据';
  if (today?.at) updated = time.format(today.at) + ' 更新';
  panel.querySelector('.updated').textContent = today?.loading ? '刷新中…' : updated;
  let missing = false;
  for (const metric of panel.querySelectorAll('[data-task]')) {
    const task = today?.tasks?.[metric.dataset.task];
    const known = task?.current != null && task.limit > 0;
    let label = '—';
    if (known) label = task.current + '/' + task.limit;
    else if (task?.done) label = '已完成';
    else missing = true;
    metric.querySelector('b').textContent = label;
    const bar = metric.querySelector('progress');
    bar.max = known ? task.limit : 1;
    bar.value = known ? task.current : Number(Boolean(task?.done));
    bar.setAttribute('aria-valuetext', label === '—' ? '暂无进度' : label);
  }
  const note = panel.querySelector('.progress-note');
  let message = '';
  if (today?.error) message = today.error + (today.tasks ? '（显示上次记录）' : '');
  else if (today?.tasks && missing) message = '— 表示 B 站暂未返回该项进度。';
  const grouped = new Map();
  for (const key of Bmd.activePauses(entry)) {
    const until = entry[key + 'PausedUntil'];
    if (!grouped.has(until)) grouped.set(until, []);
    grouped.get(until).push(Bmd.pauseLabels[key]);
  }
  const notices = Array.from(grouped, ([until, labels]) =>
    '本房间' + labels.join('、') + '受限，北京时间 ' + logTime.format(until) + ' 后复查。');
  note.textContent = notices.join('') + message;
  note.hidden = !note.textContent;
}

function renderAll() {
  for (const row of rows.children) renderProgress(row);
}

function receiveProgress(progress) {
  state.progress = progress;
  if (progress?.day !== Bmd.day()) return;
  for (const { room } of saved.rooms) {
    const entry = progress.rooms[progress.aliases?.[room] ?? room];
    const previous = snapshots.get(room);
    if (!entry?.tasks || (previous?.day === progress.day && (entry.tasksAt ?? 0) <= (previous.at ?? previous.clearedAt ?? 0))) continue;
    snapshots.set(room, { day: progress.day, at: entry.tasksAt, tasks: entry.tasks });
  }
  renderAll();
}

async function refreshRoom(room, fresh = false) {
  if (roomProgress(room)?.checkPausedUntil > Date.now()) return;
  const day = Bmd.day();
  const old = snapshots.get(room);
  if (old?.day === day && old.loading) return;
  const pending = { ...(old?.day === day ? old : {}), day, loading: true, error: '' };
  snapshots.set(room, pending);
  renderAll();
  try {
    const result = await chrome.runtime.sendMessage({ type: 'roomProgress', room, fresh });
    if (result?.code === -101) {
      delete pending.tasks;
      delete pending.at;
      pending.clearedAt = Date.now();
    }
    if (!result?.tasks) throw new Error(result?.error || '查询失败，请稍后刷新。');
    if (result.day === Bmd.day() && snapshots.get(room) === pending) snapshots.set(room, result);
  } catch (error) {
    pending.error = /[\u4e00-\u9fff]/.test(error.message) ? error.message : '查询失败，请稍后刷新。';
  } finally {
    pending.loading = false;
    pending.checkedAt = Date.now();
    renderAll();
  }
}

async function refreshRooms(force = false) {
  renderAll();
  for (const { room } of saved.rooms) {
    if (cooldownUntil > Date.now()) return;
    const latest = snapshots.get(room);
    if (!force && latest?.day === Bmd.day() && Date.now() - (latest.checkedAt || latest.at) < Bmd.interval) continue;
    await refreshRoom(room);
  }
}

function setWatchStatus(text) {
  $('watch-line').hidden = !text;
  $('watch-status').textContent = text || '';
}

function setStatus(status) {
  const checked = status?.at ? time.format(status.at) + ' · ' : '';
  $('status').textContent = checked + (status?.text || '等待配置。');
}

function showRequestStats(stats) {
  const { reads = 0, writes = 0, errors = 0, restricted412 = 0, reused = 0 } =
    stats?.day === Bmd.day() ? stats : {};
  const values = [['今日请求', reads + writes], ['查询', reads], ['提交', writes],
    ['复用查询', reused], ['失败', errors], ['其中 412', restricted412]];
  $('request-stats').replaceChildren(...values.map(([label, value], index) => {
    const el = document.createElement(index ? 'span' : 'b');
    el.textContent = label + ' ' + value;
    if (index >= 4 && value) el.className = 'warning';
    return el;
  }));
}

const logTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', hourCycle: 'h23', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit',
});
const logKinds = { info: '记录', verification: '人工验证', restricted: '接口受限',
  network: '网络异常', login: '登录失效', error: '异常' };

function showLogs(entries = []) {
  $('log-count').textContent = entries.length ? entries.length + ' 条' : '暂无记录';
  $('clear-log').disabled = !entries.length;
  const items = entries.map(entry => {
    const item = document.createElement('li');
    const fields = [logTime.format(entry.at), logKinds[entry.kind] || '记录',
      (entry.room ? '房间 ' + entry.room + ' · ' : '') + entry.task, entry.text];
    item.dataset.kind = entry.kind;
    for (const text of fields) {
      const field = document.createElement('span');
      field.textContent = text;
      item.append(field);
    }
    return item;
  });
  $('log-list').replaceChildren(...items);
}

$('clear-log').addEventListener('click', async () => {
  if (confirm('清空本机运行日志？任务进度和设置将保留。')) {
    await chrome.runtime.sendMessage({ type: 'clearLog' });
  }
});

function feedback(text = '', type = '') {
  $('tip').hidden = Boolean(text);
  $('feedback').textContent = text;
  $('feedback').className = type;
  $('undo').hidden = !removed;
  $('empty').hidden = rows.childElementCount > 0;
}

function edited() {
  removed = null;
  feedback('修改尚未保存');
}

function setupStepper(input) {
  const buttons = [];
  function update() {
    buttons[0].disabled = input.valueAsNumber <= Number(input.min);
    buttons[1].disabled = Boolean(input.max) && input.valueAsNumber >= Number(input.max);
  }
  for (const direction of ['minus', 'plus']) {
    const button = $('step-button').content.firstElementChild.cloneNode(true);
    const increase = direction === 'plus';
    button.setAttribute('aria-label', (increase ? '增加' : '减少') + input.getAttribute('aria-label'));
    button.querySelector('use').setAttribute('href', '#' + direction);
    button.addEventListener('click', () => {
      if (increase) input.stepUp();
      else input.stepDown();
      update();
      edited();
    });
    buttons.push(button);
  }
  input.before(buttons[0]);
  input.after(buttons[1]);
  input.addEventListener('input', update);
  update();
}

function messages(text) {
  return text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}

function addRoom(room = {}) {
  const row = $('room').content.firstElementChild.cloneNode(true);
  const roomInput = row.querySelector('[name=room]');
  roomInput.value = room.room ?? '';
  row.dataset.savedRoom = roomInput.value;
  roomInput.addEventListener('input', () => renderProgress(row));
  row.querySelector('.refresh').addEventListener('click', () => void refreshRoom(row.dataset.savedRoom, true));
  for (const input of row.querySelectorAll('input[type=number]')) {
    input.value = room[input.name] ?? 0;
    setupStepper(input);
  }

  const textarea = row.querySelector('textarea');
  textarea.id = 'messages-' + nextId++;
  row.querySelector('.message-head label').htmlFor = textarea.id;
  textarea.value = (room.danmaku ?? []).join('\n');
  const counter = row.querySelector('.counter');
  function updateCount() {
    const count = messages(textarea.value).length;
    counter.textContent = count + ' / 10 条';
    counter.classList.toggle('error', count > 10);
    textarea.setCustomValidity(count > 10 ? '每个直播间最多设置 10 条弹幕。' : '');
  }
  textarea.addEventListener('input', updateCount);
  updateCount();
  row.querySelector('.remove').addEventListener('click', () => {
    removed = { row, next: row.nextElementSibling };
    row.remove();
    feedback('已移除直播间，保存后生效');
    $('undo').focus({ preventScroll: true });
  });
  rows.append(row);
  return roomInput;
}

function readRooms() {
  return Bmd.validate(Array.from(rows.children, row => ({
    room: row.querySelector('[name=room]').value.trim(),
    watchRounds: row.querySelector('[name=watchRounds]').valueAsNumber,
    likeRounds: row.querySelector('[name=likeRounds]').valueAsNumber,
    fanBadgeMaxBatteries: row.querySelector('[name=fanBadgeMaxBatteries]').valueAsNumber,
    danmaku: messages(row.querySelector('textarea').value),
  })));
}

async function save(keepRooms = false) {
  if (submit.disabled) return;
  if (!keepRooms && !form.reportValidity()) {
    enabled.checked = saved.enabled;
    return;
  }
  enabled.disabled = true;
  submit.disabled = true;
  rows.inert = true;
  $('add').disabled = true;
  $('undo').disabled = true;
  try {
    const rooms = keepRooms ? (await chrome.storage.local.get('settings')).settings?.rooms ?? [] : readRooms();
    const settings = { rooms, enabled: enabled.checked };
    const reply = await chrome.runtime.sendMessage({ type: 'settings', ...settings });
    if (reply !== true) throw new Error(reply?.error || '配置保存失败，请重试。');
    saved = settings;
    if (!keepRooms) {
      removed = null;
      rooms.forEach((room, index) => {
        const row = rows.children[index];
        row.querySelector('[name=room]').value = room.room;
        row.dataset.savedRoom = room.room;
      });
      void refreshRooms();
      feedback('配置已保存', 'success');
    }
  } catch (error) {
    enabled.checked = saved.enabled;
    feedback(error.message, 'error');
    $('feedback').scrollIntoView({ block: 'nearest' });
  } finally {
    enabled.disabled = false;
    submit.disabled = false;
    rows.inert = false;
    $('add').disabled = false;
    $('undo').disabled = false;
  }
}

const state = await chrome.storage.local.get(['settings', 'status', 'watchStatus', 'progress', 'runLog', 'cooldown', 'requestStats']);
showRequestStats(state.requestStats);
let cooldownUntil = state.cooldown?.until || 0;
showLogs(state.runLog);
let saved = state.settings ?? Bmd.defaults;
enabled.checked = saved.enabled;
enabled.disabled = false;
saved.rooms.forEach(addRoom);
if (!saved.rooms.length) addRoom();
setStatus(state.status);
setWatchStatus(state.watchStatus);
receiveProgress(state.progress);
void refreshRooms(true);

function refreshVisible() {
  if (!document.hidden) {
    showRequestStats(state.requestStats);
    void refreshRooms();
  }
}
document.addEventListener('visibilitychange', refreshVisible);
setInterval(refreshVisible, 30_000);

$('add').addEventListener('click', () => {
  const input = addRoom();
  edited();
  input.focus({ preventScroll: true });
  input.closest('.room').scrollIntoView({ block: 'nearest' });
});
$('undo').addEventListener('click', () => {
  if (!removed) return;
  rows.insertBefore(removed.row, removed.next);
  renderProgress(removed.row);
  removed.row.querySelector('[name=room]').focus();
  removed = null;
  feedback('已恢复直播间');
});
form.addEventListener('input', edited);
form.addEventListener('submit', event => {
  event.preventDefault();
  void save();
});
enabled.addEventListener('change', () => void save(!enabled.checked));
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.requestStats) {
    state.requestStats = changes.requestStats.newValue;
    showRequestStats(state.requestStats);
  }
  if (area === 'local' && changes.cooldown) cooldownUntil = changes.cooldown.newValue?.until || 0;
  if (area === 'local' && changes.runLog) showLogs(changes.runLog.newValue);
  if (area === 'local' && changes.updateInfo) showUpdate(changes.updateInfo.newValue);
  if (area === 'local' && changes.progress) receiveProgress(changes.progress.newValue);
  if (area === 'local' && changes.status) setStatus(changes.status.newValue);
  if (area === 'local' && changes.watchStatus) setWatchStatus(changes.watchStatus.newValue);
});
