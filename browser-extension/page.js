(() => {
  const token = new URL(location.href).searchParams.get('bmd_task');
  const { account } = Bmd;
  const send = (type, extra) => chrome.runtime.sendMessage({ type, token, ...extra });
  const ready = () => document.readyState === 'loading'
    ? new Promise(resolve => document.addEventListener('DOMContentLoaded', resolve, { once: true }))
    : Promise.resolve();
  if (!token || location.origin !== Bmd.liveOrigin) {
    const visit = () => send('visit').catch(() => {});
    void ready().then(visit);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && chrome.runtime?.id) void visit();
    });
    return;
  }

  let playback = false;
  const limitVideo = event => {
    if (!playback && event.target instanceof HTMLVideoElement && event.target.closest('.live-player-mounter')) event.target.pause();
  };
  document.addEventListener('play', limitVideo, true);
  const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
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
      if (document.querySelector('.geetest_panel, .geetest_widget')?.checkVisibility()) throw new Error('B 站需要手动验证。');
    }

    try {
      while (true) {
        assertSession();
        if (Date.now() - lastCheck >= 30_000) {
          let info;
          let tasks;
          try {
            info = await Bmd.broadcast(room.room);
            if (info.status === 'live') tasks = await Bmd.tasks(job);
          } catch (error) {
            if ([-101, -352, -412, -429].includes(error.code)) throw error;
          }
          assertSession();
          if (info && (info.canonical !== job.canonical || info.uid !== job.uid)) return '房间信息已变化，停止观看。';
          if (info?.status === 'offline' || info?.status === 'replay') return '当前未直播，停止观看。';
          const task = tasks?.watchLive;
          const left = Bmd.remaining(task, room.watchRounds);
          if (left === 0) {
            await send('checkpoint', { tasks, tasksAt: Date.now() });
            return '观看已达标' + (task?.current == null ? '' : ' ' + task.current + '/' + task.limit);
          }
          if (left == null) {
            failures++;
            progress = '暂时无法确认开播状态或观看进度，30 秒后复查';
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
          const result = await send('checkpoint', { status, reload: stalled && !failures, tasks, tasksAt: Date.now() });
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
    const status = await watch(claim.room, claim.job).catch(error => error.message);
    if (status) await send('done', { status });
  }
  void run().catch(console.error);
})();
