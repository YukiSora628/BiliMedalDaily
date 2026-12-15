// Service worker only. Reads, writes and counters run on the same serialized queue.
const reads = (() => {
  const ttl = 25_000;
  const cache = new Map();
  let scope;
  let lastRoom;
  let nextRoomAt = 0;
  let delta;

  function count(field) {
    const day = Bmd.day();
    if (delta?.day !== day) delta = { day };
    delta[field] = (delta[field] || 0) + 1;
  }

  Bmd.countRequest = (write, error) => {
    count(write ? 'writes' : 'reads');
    if (error) count('errors');
    if (error?.httpStatus === 412 || error?.code === -412) count('restricted412');
  };

  async function flush() {
    if (!delta) return;
    const { day, ...counts } = delta;
    delta = null;
    const { requestStats } = await chrome.storage.local.get('requestStats');
    const stats = requestStats?.day === day ? requestStats : { day };
    for (const [key, value] of Object.entries(counts)) stats[key] = (stats[key] || 0) + value;
    await chrome.storage.local.set({ requestStats: stats });
  }

  function cached(key, day, account, fresh) {
    const owner = day + '/' + account;
    if (scope !== owner) {
      scope = owner;
      cache.clear();
    }
    const entry = cache.get(key);
    const age = Date.now() - entry?.at;
    if (!fresh && age >= 0 && age < ttl) {
      count('reused');
      return entry;
    }
    cache.delete(key);
  }

  async function room(id, day, account, fresh = false) {
    // Pace different rooms even if cached reads will be followed by a write.
    const delay = Math.min(1500, nextRoomAt - Date.now());
    if (lastRoom !== id && delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
    if (day !== Bmd.day()) throw new Error('已跨天，等待重新检查。');
    lastRoom = id;
    nextRoomAt = Date.now() + 1500;
    const hit = cached('room/' + id, day, account, fresh);
    if (hit) return hit.info;
    const info = await Bmd.broadcast(id);
    const entry = { info, at: Date.now() };
    cache.set('room/' + id, entry);
    cache.set('room/' + info.canonical, entry);
    return info;
  }

  const taskKey = info => 'tasks/' + info.canonical + '/' + info.uid;
  async function progress(info, day, account, fresh = false) {
    const key = taskKey(info);
    const hit = cached(key, day, account, fresh);
    if (hit) return hit;
    const tasks = await Bmd.execute({ op: 'progress', info, account, day });
    const entry = { tasks, at: Date.now() };
    cache.set(key, entry);
    return entry;
  }

  function invalidate(info) {
    cache.delete(taskKey(info));
  }

  return { room, progress, invalidate, flush };
})();
