// Keep GitHub requests independent of the Bilibili task queue and account.
const checkUpdates = (() => {
  const installed = chrome.runtime.getManifest().version;
  const endpoint = 'https://api.github.com/repos/YukiSora628/BiliMedalDaily/releases/latest';
  let queue = Promise.resolve();

  function isNewer(version) {
    const current = installed.split('.').map(Number);
    const next = version.split('.').map(Number);
    for (let i = 0; i < 4; i++) {
      const difference = (next[i] ?? 0) - (current[i] ?? 0);
      if (difference) return difference > 0;
    }
    return false;
  }

  async function latest() {
    const response = await fetch(endpoint, {
      credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error',
      cache: 'no-store', signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error('GitHub HTTP ' + response.status);
    const data = await response.json();
    const tag = data?.tag_name;
    const match = typeof tag === 'string' && tag.match(/^v?(\d{1,5}(?:\.\d{1,5}){1,3})$/);
    if (!match || data.draft || data.prerelease) throw new Error('Invalid release');
    if (!isNewer(match[1])) return null;
    // The UI constructs links only from our fixed repository and a numeric tag.
    const zip = data.assets?.some(file => file.name === 'BiliMedalDaily.zip' && file.state === 'uploaded');
    const notes = typeof data.body === 'string' ? data.body.slice(0, 4000).trim() : '';
    return { tag, version: match[1], zip: Boolean(zip), notes };
  }

  async function badge(info) {
    const visible = info?.installed === installed && info.release && !info.muted;
    if (visible) await chrome.action.setBadgeBackgroundColor({ color: '#E63058' });
    await chrome.action.setBadgeText({ text: visible ? '!' : '' });
    await chrome.action.setTitle({ title: visible
      ? '粉丝牌助手 · 发现新版 v' + info.release.version : '粉丝牌助手设置' });
  }

  async function update(action, tag) {
    const { updateInfo } = await chrome.storage.local.get('updateInfo');
    const day = Bmd.day();
    const info = updateInfo?.installed === installed ? updateInfo : { installed };
    if (action === 'later' || action === 'ignore') {
      if (!info.release || tag !== info.release.tag) return info;
      info.muted = action;
    } else {
      if (action !== 'manual' && info.day === day) return info;
      if (info.day !== day && info.muted === 'later') delete info.muted;
      info.day = day;
      try {
        const release = await latest();
        if (release?.tag !== info.release?.tag) delete info.muted;
        info.release = release;
        info.failed = false;
      } catch {
        // Preserve the last confirmed release; never report a failed lookup as current.
        info.failed = true;
      }
    }
    await chrome.storage.local.set({ updateInfo: info });
    await badge(info);
    return info;
  }

  // The toolbar badge may be reset when the browser restarts.
  queue = chrome.storage.local.get('updateInfo').then(({ updateInfo }) => badge(updateInfo)).catch(() => {});
  return (action = 'auto', tag) => {
    const result = queue.then(() => update(action, tag));
    queue = result.catch(() => {});
    return result;
  };
})();
