(() => {
  // Authenticated requests run in an existing Bilibili tab. Session cookies stay in the tab.
  const account = () => document.cookie.match(/(?:^|;\s*)DedeUserID=([1-9]\d*)(?:;|$)/)?.[1];
  const csrf = () => document.cookie.match(/(?:^|;\s*)bili_jct=([^;]+)/)?.[1];
  const lampId = 31164;

  const tasks = info => Bmd.readTasks(info, csrf());

  async function lampPrice(info, budget) {
    const panel = await Bmd.readJson('/xlive/web-room/v1/giftPanel/roomGiftList', {
      room_id: info.canonical, ruid: info.uid, platform: 'pc', source: 'live', build: 1, web_location: '444.260',
    });
    const offers = panel?.gift_data?.room_gift_list?.gold_list;
    const base = panel?.gift_config?.base_config?.list;
    const overrides = panel?.gift_config?.room_config ?? [];
    if (!Array.isArray(offers) || !Array.isArray(base) || !Array.isArray(overrides)) return null;
    const listed = offers.filter(entry => entry.gift_id === lampId && entry.id === lampId);
    const products = [...base, ...overrides].filter(entry => entry.id === lampId);
    const price = products[0]?.price;
    if (listed.length !== 1 || !Number.isSafeInteger(price) || price <= 0 || price / 100 > budget) return null;
    if (!products.every(item => item.name === '粉丝团灯牌' && item.coin_type === 'gold'
        && item.price === price && item.bag_gift === 0)) return null;
    return price;
  }

  function checkSession(message) {
    if (message.day !== Bmd.day() || !message.account || message.account !== account()) {
      throw new Error('日期或登录账号已变化，请重新检查。');
    }
    if (document.querySelector('.geetest_panel, .geetest_widget')?.checkVisibility()) {
      throw new Error('B 站需要手动验证。');
    }
  }

  async function post(message, path, form) {
    const allowed = await chrome.runtime.sendMessage({ type: 'active', generation: message.generation });
    if (!allowed) throw new Error('任务已停止。');
    checkSession(message);
    const token = csrf();
    if (!token) throw new Error('请在当前浏览器重新登录 B 站。');
    return Bmd.request(path, {}, 'include', { ...form, csrf: token, csrf_token: token });
  }

  async function execute(message) {
    checkSession(message);
    const { op, info, account: uid } = message;
    if (op === 'progress') return tasks(info);
    if (op === 'price') return lampPrice(info, message.budget);
    if (op === 'like') {
      if (!Number.isInteger(message.count) || message.count < 1 || message.count > 10) throw new Error('点赞次数无效。');
      await post(message, '/xlive/app-ucenter/v1/like_info_v3/like/likeReportV3', {
        room_id: info.canonical, uid, anchor_id: info.uid, click_time: message.count, web_location: '444.8',
      });
      return true;
    }
    const latest = await Bmd.broadcast(info.canonical);
    if (latest.uid !== info.uid || latest.canonical !== info.canonical) throw new Error('主播或直播间发生变化。');
    if (op === 'danmaku') {
      if (latest.status !== 'offline') return false;
      await post(message, '/msg/send', {
        roomid: info.canonical, msg: message.text, fontsize: 25, color: 16777215, mode: 1, bubble: 0,
        rnd: Math.floor(Date.now() / 1000), data_extend: '{}', room_type: 0, web_location: '444.8',
      });
      return true;
    }
    if (op === 'badge') {
      const recipient = Number(info.uid);
      if (!Number.isSafeInteger(recipient) || recipient <= 0 || info.uid === uid) return false;
      const price = await lampPrice(info, message.budget);
      if (!price || price !== message.price || Bmd.remaining((await tasks(info)).feedLight, 1) !== 1) return false;
      await post(message, '/xlive/revenue/v2/gift/sendGoldMultiUser', {
        uid, ruid: info.uid, send_ruid: info.uid, receive_users: JSON.stringify([{ uid: recipient }]),
        gift_id: lampId, gift_num: 1, coin_type: 'gold', bag_id: 0, price, platform: 'pc',
        biz_code: 'Live', biz_id: info.canonical, storm_beat_id: 0, all_flag: 0, web_location: '444.8',
      });
      return true;
    }
    throw new Error('未知任务。');
  }

  Bmd.account = account;
  Bmd.tasks = tasks;
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id || sender.tab) return false;
    if (message.type === 'session') {
      respond(account() ?? null);
      return false;
    }
    if (message.type !== 'api' || new URL(location.href).searchParams.has('bmd_task')) return false;
    execute(message).then(value => respond({ value }), error => respond({ error: error.message, code: error.code }));
    return true;
  });
})();
