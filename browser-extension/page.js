(() => {
  const token = new URL(location.href).searchParams.get('bmd_task');
  if (!token || location.origin !== Bmd.liveOrigin) return;
  const account = () => document.cookie.match(/(?:^|;\s*)DedeUserID=([1-9]\d*)(?:;|$)/)?.[1];
  const send = (type, extra) => chrome.runtime.sendMessage({ type, token, ...extra });
  const ready = () => document.readyState === 'loading'
    ? new Promise(resolve => document.addEventListener('DOMContentLoaded', resolve, { once: true }))
    : Promise.resolve();

  let playback = false;
  const limitVideo = event => {
    if (!playback && event.target instanceof HTMLVideoElement && event.target.closest('.live-player-mounter')) event.target.pause();
  };
  document.addEventListener('play', limitVideo, true);
  const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
  function visible(element) {
    if (!element.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true, contentVisibilityAuto: true })) return false;
    const box = element.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && box.right > 0 && box.bottom > 0 &&
      box.left < innerWidth && box.top < innerHeight;
  }

  function verificationVisible() {
    for (const panel of document.querySelectorAll('.geetest_panel, .geetest_widget')) {
      if (!visible(panel)) continue;
      // The site can mount empty or transparent containers before a challenge exists.
      const hasPrompt = element => visible(element) && (
        element.matches('iframe, canvas, img, svg, button, input, [role="button"]') ||
        Array.from(element.childNodes).some(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim()) ||
        getComputedStyle(element).backgroundImage.includes('url(')
      );
      if (hasPrompt(panel) || Array.from(panel.querySelectorAll('*')).some(hasPrompt)) return true;
    }
    return false;
  }
  function player() {
    const videos = Array.from(document.querySelectorAll('.live-player-mounter video'))
      .filter(video => !video.ended && video.checkVisibility({ checkVisibilityCSS: true }));
    return videos.find(video => !video.paused) ?? videos[0];
  }

  async function watch(room, job) {
    let video;
    let mediaTime = 0;
    let lastAdvance = Date.now();
    let lastCheck = 0;
    let failures = 0;
    let restarted = false;
    let progress = '正在读取观看进度';

    function assertSession() {
      if (!job.account || job.account !== account()) throw new Error('请在浏览器中登录 B 站。');
      if (Bmd.day() !== job.day || location.pathname !== '/' + job.canonical) throw new Error('本次观看已结束，等待下次检查。');
      if (verificationVisible()) {
        throw Object.assign(new Error('观看页需要手动验证。'), { verification: true, pagePrompt: true });
      }
    }

    try {
      while (true) {
        assertSession();
        if (Date.now() - lastCheck >= 30_000) {
          const snapshot = await send('watchProgress');
          if (!snapshot) return null;
          const { info, tasks, tasksAt, issue } = snapshot;
          if (issue && !['network', 'error'].includes(issue.kind)) {
            await send('done', { status: issue.text, issue });
            return null;
          }
          assertSession();
          if (info && (info.canonical !== job.canonical || info.uid !== job.uid)) return '房间信息已变化，停止观看。';
          if (info?.status === 'offline' || info?.status === 'replay') return '当前未直播，停止观看。';
          const task = tasks?.watchLive;
          const left = Bmd.remaining(task, room.watchRounds);
          if (left === 0) {
            await send('checkpoint', { tasks, tasksAt });
            return '观看已达标' + (task?.current == null ? '' : ' ' + task.current + '/' + task.limit);
          }
          if (left == null) {
            failures++;
            progress = (issue?.text || '暂时无法确认开播状态或观看进度') + '，30 秒后复查';
            if (failures >= 3) {
              playback = false;
              video?.pause();
            }
          } else {
            failures = 0;
            progress = '观看进度 ' + task.current + '/' + task.limit;
            if (!playback) {
              playback = true;
              lastAdvance = Date.now();
            }
          }
          const stalled = playback && Date.now() - lastAdvance >= 120_000;
          const status = stalled && !failures ? progress + '，正在恢复播放器' : progress;
          const result = await send('checkpoint', { status, issue, reload: stalled && !failures, tasks, tasksAt });
          if (!result?.room) throw new Error('扩展观看任务已停止。');
          if (result.reloading) return null;
          lastCheck = Date.now();
        }

        if (playback) {
          const next = player();
          if (next !== video) {
            video?.pause();
            video = next;
            mediaTime = video?.currentTime ?? 0;
          }
          if (video) {
            video.muted = true;
            if (!video.paused && video.currentTime > mediaTime) {
              lastAdvance = Date.now();
              restarted = false;
            }
            mediaTime = video.currentTime;
            if (!restarted && Date.now() - lastAdvance >= 60_000) {
              video.pause();
              restarted = true;
            }
            // A stalled play() promise must not block the next room or progress check.
            if (video.paused) void video.play().catch(() => {});
          }
        }
        await wait(5000);
      }
    } finally {
      playback = false;
      video?.pause();
    }
  }

  async function run() {
    await ready();
    const claim = await send('claim');
    if (!claim?.room) {
      document.removeEventListener('play', limitVideo, true);
      return;
    }
    const status = await watch(claim.room, claim.job).catch(async error => {
      const issue = Bmd.diagnose(error, error.task || '观看页');
      await send('done', { status: issue.text, issue });
      return null;
    });
    if (status) await send('done', { status });
  }
  void run().catch(console.error);
})();
