(() => {
  const interval = 5 * 60_000;
  const liveOrigin = 'https://live.bilibili.com';
  const apiOrigin = 'https://api.live.bilibili.com';
  const dayFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' });
  const defaults = { enabled: false, rooms: [] };
  const pauseLabels = { watch: '自动观看', like: '自动点赞', badge: '灯牌投喂', danmaku: '弹幕发送', check: '后台查询' };

  function activePauses(state) {
    const now = Date.now();
    return Object.keys(pauseLabels).filter(key => state?.[key + 'PausedUntil'] > now);
  }

  function day() {
    return dayFormat.format(new Date());
  }

  function integer(value, max, label) {
    if (!Number.isSafeInteger(value) || value < 0 || value > max) throw new Error(label + '超出范围。');
    return value;
  }

  function validate(rooms) {
    if (!Array.isArray(rooms)) throw new Error('配置需要包含 rooms 列表。');
    const ids = new Set();
    return rooms.map(entry => {
      let id = String(entry.room ?? '').trim();
      if (id.startsWith(liveOrigin + '/')) id = new URL(id).pathname.replace(/^\/|\/$/g, '');
      if (!/^[1-9]\d{0,14}$/.test(id) || ids.has(id)) throw new Error('请检查房号是否有效或重复。');
      ids.add(id);
      const danmaku = entry.danmaku ?? [];
      if (!Array.isArray(danmaku) || danmaku.length > 10 ||
          danmaku.some(line => typeof line !== 'string' || !line.trim() || /[\r\n]/.test(line))) {
        throw new Error('每个房间可配置最多 10 条单行弹幕。');
      }
      return {
        room: id,
        watchRounds: integer(entry.watchRounds ?? 0, 10, '观看轮次'),
        likeRounds: integer(entry.likeRounds ?? 0, 10, '点赞轮次'),
        danmaku: danmaku.map(line => line.trim()),
        fanBadgeMaxBatteries: integer(entry.fanBadgeMaxBatteries ?? 0, Number.MAX_SAFE_INTEGER, '电池上限'),
      };
    });
  }

  function parseTasks(rows) {
    if (!Array.isArray(rows)) throw new Error('B 站没有返回粉丝团任务进度。');
    const tasks = {};
    for (const key of ['feedLight', 'sendDanmu', 'watchLive', 'like']) {
      const matching = rows.filter(row => {
        if (key !== 'like') return row?.jump_type === key;
        const title = String(row?.title ?? '').normalize('NFKC').replace(/\s/g, '');
        return /点赞30次/.test(title) || (row?.jump_type === 'like' && !/\d+次/.test(title));
      });
      if (matching.length !== 1) continue;
      const row = matching[0];
      const ratio = typeof row.sub_title === 'string'
        ? row.sub_title.normalize('NFKC').trim().match(/^(?:每日(?:上限|进度)\s*:?\s*)?(\d+)\s*\/\s*(\d+)$/u)
        : null;
      const current = ratio ? Number(ratio[1]) : null;
      const limit = ratio ? Number(ratio[2]) : null;
      const valid = Number.isSafeInteger(current) && Number.isSafeInteger(limit) && current <= limit;
      const done = row.is_done === true || row.is_done === 1 || (valid && current === limit);
      if (!valid && !done) continue;
      const minutes = typeof row.title === 'string' ? Number(row.title.normalize('NFKC').match(/(\d+)\s*分钟/u)?.[1]) : NaN;
      tasks[key] = { current: valid ? current : null, limit: valid ? limit : null, done,
        minutes: Number.isSafeInteger(minutes * 60) && minutes > 0 ? minutes : null };
    }
    return tasks;
  }

  function remaining(task, target) {
    if (!target || task?.done) return 0;
    if (task?.current == null || task?.limit == null) return null;
    return Math.max(0, Math.min(target, task.limit) - task.current);
  }

  function requiresVerification(body) {
    return typeof body?.message === 'string' && /验证码|人机验证|安全验证|手动验证/.test(body.message.slice(0, 60));
  }

  async function request(path, params, credentials, form) {
    try {
      const data = await sendRequest(path, params, credentials, form);
      Bmd.countRequest?.(Boolean(form));
      return data;
    } catch (error) {
      Bmd.countRequest?.(Boolean(form), error);
      throw error;
    }
  }

  async function sendRequest(path, params, credentials, form) {
    const url = new URL(path, apiOrigin);
    url.search = new URLSearchParams(params);
    const options = { credentials, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(8000) };
    if (form) {
      options.method = 'POST';
      options.body = new URLSearchParams(form);
    }
    let body;
    try {
      const response = await fetch(url, options);
      if (!response.ok) {
        const retry = response.headers.get('Retry-After');
        const retryAt = /^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry);
        const error = Object.assign(new Error('B 站请求失败 HTTP ' + response.status + '。'),
          { httpStatus: response.status, retryAt: Number.isFinite(retryAt) && retryAt < 8.64e15 ? retryAt : 0 });
        // An explicit challenge or wider restriction takes precedence over a plain 412.
        if (response.status === 412 && response.headers.get('Content-Type')?.includes('json')) {
          const detail = await response.json().catch(() => null);
          error.verification = requiresVerification(detail);
          if ([-101, -352, -429].includes(Number(detail?.code))) error.code = Number(detail.code);
        }
        throw error;
      }
      body = await response.json();
    } catch (error) {
      if (error.httpStatus) throw error;
      if (error instanceof SyntaxError) throw new Error('B 站返回的数据格式异常。');
      const timeout = ['TimeoutError', 'AbortError'].includes(error.name);
      throw Object.assign(new Error(timeout ? '网络请求超时' : '网络连接失败'), { network: true });
    }
    if (body?.code !== 0) {
      const code = /^-?\d+$/.test(String(body?.code)) ? Number(body.code) : null;
      const error = new Error(code === -101 ? '请先在当前浏览器登录 B 站。' : 'B 站接口返回 ' + (code ?? '未知错误'));
      error.code = code;
      // Classify at the boundary without retaining raw replies or echoed request fields.
      error.verification = requiresVerification(body);
      throw error;
    }
    return body.data;
  }

  function readJson(path, params, credentials = 'include') {
    return request(path, params, credentials);
  }

  async function readTasks(info) {
    const params = { room_id: info.canonical, target_id: info.uid, platform: 'pc', web_location: '444.260' };
    const data = await readJson('/xlive/app-ucenter/v1/fansMedal/GetActivatedMedalInfo', params);
    return parseTasks(data?.task_info);
  }

  async function broadcast(id) {
    const data = await readJson('/room/v1/Room/room_init', { id }, 'omit');
    const canonical = String(data?.room_id);
    const shortId = String(data?.short_id);
    const uid = String(data?.uid);
    if (![canonical, shortId].includes(id) ||
        !/^[1-9]\d*$/.test(canonical) || !/^[1-9]\d*$/.test(uid)) throw new Error('无法核实房间信息。');
    return { canonical, shortId: /^[1-9]\d*$/.test(shortId) ? shortId : null, uid,
      status: ['offline', 'live', 'replay'][data.live_status] ?? 'unknown' };
  }

  function diagnose(error, task) {
    const { code, httpStatus } = error;
    let kind = 'error';
    let detail = error.message;
    if (error.verification) {
      kind = 'verification';
      detail = error.pagePrompt ? '检测到可见的验证窗口' : 'B 站接口要求人工验证';
    } else if (code === -101) {
      kind = 'login';
      detail = '请先在当前浏览器登录 B 站。';
    } else if ([-352, -412, -429].includes(code) || [412, 429].includes(httpStatus)) {
      kind = 'restricted';
      detail = code === -429 || httpStatus === 429 ? '请求频率受限' : 'B 站接口限制了请求';
    } else if (error.network) {
      kind = 'network';
    } else if (httpStatus) {
      detail = 'B 站请求失败';
    } else if (code != null) {
      detail = 'B 站接口返回错误';
    } else if (!/^[\u4e00-\u9fff]/.test(detail)) {
      detail = '扩展执行异常';
    }
    const number = httpStatus ? 'HTTP ' + httpStatus : code != null ? String(code) : '';
    const text = detail + (number ? '（' + number + '）' : '');
    const taskRestricted = kind === 'restricted' && (code === -412 || (httpStatus === 412 && code == null));
    return { task, kind, text, taskRestricted, retryAt: error.retryAt || 0 };
  }

  globalThis.Bmd = { interval, liveOrigin, defaults, day, validate, parseTasks, remaining, readJson, readTasks, request, broadcast, diagnose,
    pauseLabels, activePauses };
})();
