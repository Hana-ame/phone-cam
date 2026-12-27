/* 手机摄像头 · 摄像头端（手机浏览器常驻推流）
 *
 * 设计：
 *  - 手机端固定 peer id = pcam-<房间码>，注册到 PeerJS 公开 broker（0.peerjs.com）
 *  - 观看端用 PeerJS MediaConnection 呼叫手机（offer 里带麦克风轨 + 占位视频轨）
 *  - 手机端 call.answer(摄像头流) 送回 视频 + 手机麦克风 → 同一条连接双向语音
 *  - 观看端的麦克风轨默认 enabled=false，「按住说话」才打开
 *  - 外加一条 DataConnection 下指令（切换镜头 / 手电筒 / 改画质）
 *  - 断线 / 摄像头轨结束 / 切后台回来：心跳自检并自动重建
 */
(function () {
  'use strict';
  const P = window.PCAM;
  const $ = (id) => document.getElementById(id);
  const LS_KEY = 'pcam.room.v1';

  // 采集分辨率 / 帧率 / 推流码率上限 / 本机录像码率
  // 之前的问题：width/height 只用 ideal 会落回低分辨率；fps 15 偏低；WebRTC 未设码率上限+默认 balanced 会为了保帧率压分辨率
  const QUALITY = {
    '1080': { w: 1920, h: 1080, fps: 30, bitrate: 6000000, recBitrate: 4500000, label: '1080p' },
    '720': { w: 1280, h: 720, fps: 30, bitrate: 4000000, recBitrate: 3000000, label: '720p' },
    '480': { w: 854, h: 480, fps: 30, bitrate: 2000000, recBitrate: 1500000, label: '480p' },
    '360': { w: 640, h: 360, fps: 24, bitrate: 1000000, recBitrate: 800000, label: '360p' },
  };

  // 本地滚动录像用的编码候选（Chrome/Edge Android 首选 webm vp8+opus）
  const REC_MIMES = [
    'video/webm;codecs=vp8,opus',
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=h264,opus',
    'video/webm',
    'video/mp4',
  ];

  function pickRecMime() {
    if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') return '';
    for (let i = 0; i < REC_MIMES.length; i++) {
      try { if (MediaRecorder.isTypeSupported(REC_MIMES[i])) return REC_MIMES[i]; } catch (e) {}
    }
    return '';
  }

  function recName(ts, ext) {
    const d = new Date(ts);
    const p = (n, l) => String(n).padStart(l || 2, '0');
    return 'rec-' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' +
      p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) + '-' + p(d.getMilliseconds(), 3) + '.' + ext;
  }

  const S = {
    room: '',
    running: false,
    starting: false,
    peer: null,
    stream: null,
    audioTrack: null,
    facing: 'environment',
    quality: '720',
    wantMic: true,
    wakeLock: null,
    calls: new Map(),      // connectionId -> { id, call, viewer, audioEl, monitor }
    dataConns: new Set(),
    rebuildTimer: 0,
    hbTimer: 0,
    regState: 'idle',      // idle | connecting | online | reconnecting
    createdAt: 0,
    onlineAt: 0,
    audioCtx: null,
    switching: false,
    restartingVideo: false,
    lastLogs: [],
    lastStatsLogAt: 0,
    lastOutStats: null,
    // 本地滚动录像状态（OPFS /recordings 下分段 webm，超过 capBytes 自动删最旧）
    rec: {
      enabled: true,
      supported: false,
      dir: null,
      capBytes: 2048 * 1024 * 1024,
      segMs: 60000,
      mime: '',
      ext: 'webm',
      recorder: null,
      chunks: [],
      segStart: 0,
      segTimer: 0,
      currentName: '',
      used: 0,
      count: 0,
      totalSaved: 0,
      totalDeleted: 0,
      lastSize: 0,
      opQueue: Promise.resolve(), // 串行化录像写/删/清空，避免 clear 与分段落盘竞态
      clearEpoch: 0,               // 每次清空递增；旧分段发现 epoch 变了就丢弃
    },
  };

  // ---------------- 日志 / UI ----------------
  function log() {
    const args = Array.prototype.slice.call(arguments);
    const line = new Date().toLocaleTimeString('zh-CN', { hour12: false }) + ' ' +
      args.map((a) => (a && a.stack) ? a.stack : String(a)).join(' ');
    S.lastLogs.push(line);
    if (S.lastLogs.length > 120) S.lastLogs.shift();
    const el = $('camLog');
    if (el) el.textContent = S.lastLogs.join('\n');
    try { console.log('[cam]', ...args); } catch (e) {}
  }

  let toastTimer = 0;
  function toast(text) {
    const el = $('toast');
    if (!el) return;
    el.textContent = text;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 2200);
  }

  function setRegState(state) {
    S.regState = state;
    renderStatus();
  }

  function renderStatus() {
    const el = $('camStatus');
    if (!el) return;
    const n = S.calls.size;
    let text = '未开启';
    let cls = 'pill';
    if (S.running) {
      if (S.regState === 'online') {
        text = n > 0 ? '在线 · ' + n + ' 人观看' : '在线 · 等待连接';
        cls = 'pill ok';
      } else if (S.regState === 'connecting') {
        text = '连接信令中…';
        cls = 'pill warn';
      } else if (S.regState === 'reconnecting') {
        text = '信令断开，重连中…';
        cls = 'pill warn';
      } else {
        text = '未连接';
        cls = 'pill bad';
      }
    }
    el.textContent = text;
    el.className = cls;
  }

  function renderRoom() {
    const a = $('roomCode'); if (a) a.textContent = S.room;
    const b = $('liveRoom'); if (b) b.textContent = S.room;
  }

  // ---------------- 屏幕常亮 / 音频解锁 ----------------
  async function acquireWakeLock() {
    try {
      if (!('wakeLock' in navigator)) return;
      if (S.wakeLock && !S.wakeLock.released) return;
      S.wakeLock = await navigator.wakeLock.request('screen');
      S.wakeLock.addEventListener('release', () => {
        S.wakeLock = null;
        const b = $('wakeBadge'); if (b) b.hidden = true;
      });
      const b = $('wakeBadge'); if (b) b.hidden = false;
    } catch (e) {
      log('wakeLock 请求失败: ' + (e && e.name || e));
    }
  }

  function ensureAudioCtx() {
    if (!S.audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      try { S.audioCtx = new AC(); } catch (e) { return null; }
    }
    if (S.audioCtx.state === 'suspended') S.audioCtx.resume().catch(() => {});
    return S.audioCtx;
  }

  // ---------------- 媒体 ----------------
  function trackDims(track) {
    let s = {};
    try { s = track.getSettings ? track.getSettings() : {}; } catch (e) {}
    return { w: s.width || 0, h: s.height || 0, fps: s.frameRate || 0 };
  }

  function logVideoTrack(track, q, how) {
    const d = trackDims(track);
    let text = '摄像头 ' + d.w + 'x' + d.h + ' @ ' + (d.fps ? Math.round(d.fps) : '?') + 'fps';
    if (d.w && d.h && d.w * d.h < q.w * q.h * 0.85) {
      text += '（请求 ' + q.label + '，设备只给到这一档' + (how ? '，' + how : '') + '）';
    }
    log(text);
  }

  // 尽量拿到真实请求的分辨率：先 exact（手机竖屏时轨道宽高可能互换，两个方向都试），再退回 ideal。
  // 只用 ideal 时 Chrome/Android 经常落回 640×360 / 640×480，这是「画质好烂」的主因之一。
  async function acquireVideo(facing, q) {
    const fm = { ideal: facing };
    const attempts = [
      { how: 'exact', c: { facingMode: fm, width: { exact: q.w }, height: { exact: q.h }, frameRate: { ideal: q.fps } } },
      { how: 'exact-rot', c: { facingMode: fm, width: { exact: q.h }, height: { exact: q.w }, frameRate: { ideal: q.fps } } },
      { how: 'ideal', c: { facingMode: fm, width: { ideal: q.w }, height: { ideal: q.h }, aspectRatio: { ideal: q.w / q.h }, frameRate: { ideal: q.fps } } },
    ];
    let lastErr = null;
    for (const a of attempts) {
      try {
        const st = await navigator.mediaDevices.getUserMedia({ video: a.c, audio: false });
        const vt = st.getVideoTracks()[0];
        if (!vt) { st.getTracks().forEach((t) => { try { t.stop(); } catch (e) {} }); continue; }
        try { vt.contentHint = 'detail'; } catch (e) {}
        logVideoTrack(vt, q, a.how);
        return vt;
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr || new Error('无法打开摄像头');
  }

  // 给正在通话的视频 sender 设码率上限 + 保持分辨率（默认 balanced 在带宽/CPU 吃紧时会先砍分辨率）
  async function tuneVideoSender(pc) {
    if (!pc) return;
    const q = QUALITY[S.quality] || QUALITY['720'];
    for (const sender of pc.getSenders()) {
      if (!sender.track || sender.track.kind !== 'video') continue;
      try {
        const params = sender.getParameters();
        if (!params.encodings || !params.encodings.length) params.encodings = [{}];
        params.encodings[0].maxBitrate = q.bitrate;
        params.encodings[0].maxFramerate = q.fps;
        try { params.degradationPreference = 'maintain-resolution'; } catch (e) {}
        try {
          await sender.setParameters(params);
        } catch (e) {
          try { delete params.degradationPreference; await sender.setParameters(params); }
          catch (e2) { log('设置视频码率失败: ' + (e2 && e2.message || e2)); }
        }
      } catch (e) { /* 某些浏览器不支持 getParameters/setParameters，忽略 */ }
    }
  }

  function stopStream() {
    if (!S.stream) return;
    S.stream.getTracks().forEach((t) => {
      try { t.onended = null; t.stop(); } catch (e) {}
    });
    S.stream = null;
    S.audioTrack = null;
  }

  async function startMedia() {
    const q = QUALITY[S.quality];
    const vt = await acquireVideo(S.facing, q);
    vt.onended = onVideoEnded;
    S.stream = new MediaStream([vt]);
    S.audioTrack = null;
    if (S.wantMic) {
      try {
        const ast = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
        const at = ast.getAudioTracks()[0];
        if (at) {
          S.audioTrack = at;
          S.stream.addTrack(at);
          at.onended = () => log('麦克风轨结束');
        }
      } catch (e) {
        log('麦克风不可用/未授权，只传视频: ' + (e && e.name || e));
      }
    }
    const pv = $('preview');
    pv.srcObject = S.stream;
    try { await pv.play(); } catch (e) {}
  }

  // 把新的视频轨换进 S.stream，并替换所有进行中通话的 sender
  async function applyVideoTrack(newTrack) {
    stopSegment(); // 换轨前先收尾当前录像分段；onstop 里会用新轨续录
    const old = S.stream ? S.stream.getVideoTracks()[0] : null;
    newTrack.onended = onVideoEnded;
    if (!S.stream) S.stream = new MediaStream();
    if (old && old !== newTrack) S.stream.removeTrack(old);
    S.stream.addTrack(newTrack);
    if (old && old !== newTrack) {
      try { old.onended = null; old.stop(); } catch (e) {}
    }
    for (const entry of S.calls.values()) {
      const pc = entry.call && entry.call.peerConnection;
      if (!pc) continue;
      for (const sender of pc.getSenders()) {
        if (sender.track && sender.track.kind === 'video') {
          try { await sender.replaceTrack(newTrack); } catch (err) { log('replaceTrack 失败: ' + (err && err.message)); }
        }
      }
      await tuneVideoSender(pc);
    }
    const pv = $('preview');
    if (pv) {
      if (pv.srcObject !== S.stream) pv.srcObject = S.stream;
      try { await pv.play(); } catch (e) {}
    }
  }

  async function switchCamera() {
    if (!S.running) throw new Error('还没开启摄像头');
    if (S.switching) throw new Error('正在切换中');
    S.switching = true;
    try {
      const next = S.facing === 'environment' ? 'user' : 'environment';
      const q = QUALITY[S.quality];
      const nt = await acquireVideo(next, q);
      await applyVideoTrack(nt);
      S.facing = next;
      const sel = $('facingSel'); if (sel) sel.value = next;
      log('已切换镜头: ' + next);
    } finally {
      S.switching = false;
    }
  }

  function onVideoEnded() {
    if (!S.running) return;
    log('视频轨结束，准备重启摄像头');
    restartVideo();
  }

  async function restartVideo() {
    if (!S.running || S.restartingVideo) return;
    S.restartingVideo = true;
    try {
      const q = QUALITY[S.quality];
      const vt = await acquireVideo(S.facing, q);
      await applyVideoTrack(vt);
      log('摄像头已重启');
      S.restartingVideo = false;
    } catch (e) {
      log('重启摄像头失败(' + (e && e.name || e) + ')，3 秒后再试');
      setTimeout(() => { S.restartingVideo = false; restartVideo(); }, 3000);
    }
  }

  async function setTorch(on) {
    const vt = S.stream && S.stream.getVideoTracks()[0];
    if (!vt) throw new Error('没有视频轨');
    const caps = vt.getCapabilities ? vt.getCapabilities() : {};
    if (!caps || !caps.torch) throw new Error('此摄像头不支持手电筒');
    await vt.applyConstraints({ advanced: [{ torch: !!on }] });
    return true;
  }

  async function setQuality(value) {
    const q = QUALITY[value];
    if (!q) throw new Error('无效画质: ' + value);
    if (S.switching) throw new Error('正在切换中');
    S.switching = true;
    try {
      // 重新拿一路对应分辨率的流（applyConstraints 在部分安卓机上不生效 / 不保证分辨率）
      const vt = await acquireVideo(S.facing, q);
      S.quality = value;
      const sel = $('qualitySel'); if (sel) sel.value = value;
      const sel2 = $('qualitySelLive'); if (sel2) sel2.value = value;
      await applyVideoTrack(vt);
      log('画质切换: ' + q.label + ' · 推流上限 ' + Math.round(q.bitrate / 1000) + ' kbps');
    } finally {
      S.switching = false;
    }
  }

  // ---------------- 本地录像：分段写 OPFS + storage 轮转（超上限删最旧） ----------------
  function updateRecBadge() {
    const el = $('recBadge');
    if (!el) return;
    const R = S.rec;
    el.hidden = false;
    if (!R.enabled) {
      el.textContent = '录像已关闭';
      el.className = 'pill ghost';
      return;
    }
    if (!R.supported) {
      el.textContent = '本机录像不可用';
      el.className = 'pill warn';
      return;
    }
    const active = !!(R.recorder && R.recorder.state === 'recording');
    el.textContent = (active ? '● 录像中 · ' : '录像暂停 · ') +
      R.count + ' 段 · ' + P.fmtBytes(R.used) + ' / ' + P.fmtBytes(R.capBytes);
    el.className = 'pill ' + (active ? 'rec' : 'ghost');
  }

  // 所有修改 OPFS 录像目录的操作都进这条串行队列
  function enqueueRecOp(fn) {
    const R = S.rec;
    const next = R.opQueue.then(fn, fn);
    R.opQueue = next.catch(() => {});
    return next;
  }

  // 清理不属于 rec-*.webm/mp4 命名的残留（如 createWritable 失败留下的 .crswap）
  async function cleanupStaleRecordings() {
    const R = S.rec;
    if (!R.dir) return 0;
    let removed = 0;
    try {
      for await (const entry of R.dir.values()) {
        if (P.REC_NAME_RE.test(entry.name)) continue;
        try {
          if (entry.kind === 'directory') await R.dir.removeEntry(entry.name, { recursive: true });
          else await R.dir.removeEntry(entry.name);
          removed += 1;
          log('清理录像残留文件: ' + entry.name);
        } catch (e) { /* 忽略单个失败 */ }
      }
    } catch (e) {
      log('扫描录像残留失败: ' + (e && e.message || e));
    }
    return removed;
  }

  async function listRecFiles() {
    const R = S.rec;
    const items = [];
    if (!R.dir) return items;
    try {
      for await (const entry of R.dir.values()) {
        if (!entry || entry.kind !== 'file' || !P.REC_NAME_RE.test(entry.name)) continue;
        try {
          const f = await entry.getFile();
          items.push({ name: entry.name, size: f.size, mtime: f.lastModified });
        } catch (e) { /* 文件可能刚被轮转删掉 */ }
      }
    } catch (e) {
      log('枚举录像失败: ' + (e && e.message || e));
    }
    items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return items;
  }

  async function refreshRecStats() {
    const items = await listRecFiles();
    const R = S.rec;
    R.used = items.reduce((s, x) => s + x.size, 0);
    R.count = items.length;
    updateRecBadge();
    return items;
  }

  // reserveBytes：还要再写进来的大小；keepName：不能删的文件名（刚写的当前段）
  async function rotateStorage(reserveBytes, keepName) {
    const R = S.rec;
    if (!R.dir) return;
    const reserve = Math.max(0, Number(reserveBytes) || 0);
    const items = await listRecFiles();
    let total = items.reduce((s, x) => s + x.size, 0);
    let changed = false;
    for (let i = 0; i < items.length && total + reserve > R.capBytes; i++) {
      const it = items[i];
      if (keepName && it.name === keepName) continue;
      try {
        await R.dir.removeEntry(it.name);
        total -= it.size;
        R.totalDeleted += 1;
        changed = true;
        log('录像轮转：删除最旧 ' + it.name + ' (' + P.fmtBytes(it.size) + ')');
      } catch (e) {
        log('删除旧录像失败: ' + (e && e.message || e));
      }
    }
    if (changed) {
      R.used = total;
      updateRecBadge();
    }
  }

  async function deleteOldestRecording(keepName) {
    const R = S.rec;
    if (!R.dir) return 0;
    const items = await listRecFiles();
    for (const it of items) {
      if (keepName && it.name === keepName) continue;
      try {
        await R.dir.removeEntry(it.name);
        R.totalDeleted += 1;
        log('录像轮转：删除最旧 ' + it.name + ' (' + P.fmtBytes(it.size) + ')');
        return it.size;
      } catch (e) {
        log('删除旧录像失败: ' + (e && e.message || e));
      }
    }
    return 0;
  }

  async function saveSegment(name, blob) {
    const R = S.rec;
    if (!R.dir) return;
    // 单段本身就超过上限：直接丢弃，不能为了存它把历史录像全删光
    if (blob.size > R.capBytes) {
      log('录像分段超过上限，丢弃本段 ' + name + '（' + P.fmtBytes(blob.size) + ' > ' + P.fmtBytes(R.capBytes) + '）');
      return;
    }
    // 先腾空间再写：以前是先写后删，浏览器存储配额满时写入失败、轮转永远跑不到
    await rotateStorage(blob.size, name);
    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      let w = null;
      try {
        const fh = await R.dir.getFileHandle(name, { create: true });
        w = await fh.createWritable();
        await w.write(blob);
        await w.close();
        w = null;
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        if (w) {
          try { if (typeof w.abort === 'function') await w.abort(); } catch (abortErr) {}
          w = null;
        }
        try { await R.dir.removeEntry(name); } catch (removeErr) {}
        const quota = e && (e.name === 'QuotaExceededError' || e.code === 22 || /quota/i.test(e.message || ''));
        log('写入录像失败(' + attempt + '/3): ' + (e && e.message || e));
        if (!quota || attempt >= 3) break;
        // 配额错误：循环删最旧录像，直到累计释放够本段大小或没得删
        let freed = 0;
        while (freed < blob.size) {
          const size = await deleteOldestRecording(name);
          if (!size) break;
          freed += size;
        }
        if (!freed) break;
      }
    }
    if (lastErr) {
      try { await R.dir.removeEntry(name); } catch (e) {}
      await cleanupStaleRecordings();
      throw lastErr;
    }
    R.totalSaved += 1;
    R.lastSize = blob.size;
    await rotateStorage(0, name);
    await refreshRecStats();
    log('录像已保存 ' + name + ' ' + P.fmtBytes(blob.size));
    for (const c of S.dataConns) {
      sendJson(c, { type: 'rec-updated', used: R.used, cap: R.capBytes, count: R.count });
    }
  }

  function startSegment() {
    const R = S.rec;
    if (!S.running || !R.enabled || !R.supported || !R.dir || !S.stream) return;
    if (R.recorder) return;
    const vt = S.stream.getVideoTracks()[0];
    if (!vt || vt.readyState !== 'live') return;
    const q = QUALITY[S.quality] || QUALITY['720'];
    const vbps = Math.round(q.recBitrate || 2500000);
    let rec;
    try {
      rec = new MediaRecorder(S.stream, {
        mimeType: R.mime,
        videoBitsPerSecond: vbps,
        audioBitsPerSecond: 96000,
      });
    } catch (e) {
      log('启动录像失败: ' + (e && e.message || e));
      return;
    }
    R.recorder = rec;
    R.chunks = [];
    R.segStart = Date.now();
    R.currentName = recName(R.segStart, R.ext);
    rec.ondataavailable = (ev) => {
      if (ev.data && ev.data.size) R.chunks.push(ev.data);
    };
    rec.onerror = (ev) => {
      const err = ev && ev.error;
      log('MediaRecorder 错误: ' + (err && ((err.name || '') + ' ' + (err.message || '')) || String(err)));
    };
    rec.onstop = () => { onSegmentStop(rec); };
    try {
      rec.start();
    } catch (e) {
      log('录像 start 失败: ' + (e && e.message || e));
      R.recorder = null;
      return;
    }
    clearTimeout(R.segTimer);
    R.segTimer = setTimeout(stopSegment, R.segMs);
    updateRecBadge();
  }

  function stopSegment() {
    const R = S.rec;
    clearTimeout(R.segTimer);
    R.segTimer = 0;
    const rec = R.recorder;
    if (!rec) return;
    try {
      if (rec.state !== 'inactive') rec.stop();
    } catch (e) {
      log('停止录像分段失败: ' + (e && e.message || e));
    }
  }

  async function onSegmentStop(rec) {
    const R = S.rec;
    if (R.recorder !== rec) return;
    R.recorder = null;
    const chunks = R.chunks;
    R.chunks = [];
    const name = R.currentName;
    const epoch = R.clearEpoch;
    if (chunks.length) {
      const type = R.mime.split(';')[0] || 'video/webm';
      const blob = new Blob(chunks, { type: type });
      if (blob.size > 256) {
        try {
          await enqueueRecOp(async () => {
            if (epoch !== R.clearEpoch) {
              log('录像分段因清空被丢弃: ' + name);
              return;
            }
            await saveSegment(name, blob);
          });
        } catch (e) {
          log('保存录像失败: ' + (e && e.message || e));
        }
      }
    }
    updateRecBadge();
    if (S.running && R.enabled && R.supported) startSegment();
  }

  function ensureRecorderAlive() {
    const R = S.rec;
    if (!S.running || !R.enabled || !R.supported || !R.dir) return;
    if (R.recorder) return;
    const vt = S.stream && S.stream.getVideoTracks()[0];
    if (!vt || vt.readyState !== 'live') return;
    startSegment();
  }

  async function initRecording() {
    const R = S.rec;
    R.enabled = !$('recChk') || $('recChk').checked;
    const capSel = $('capSel');
    if (capSel && Number(capSel.value) > 0) R.capBytes = Math.round(Number(capSel.value) * 1024 * 1024);
    const segSel = $('segSel');
    let segSec = (segSel && Number(segSel.value) > 0) ? Number(segSel.value) : 60;
    const qs = new URLSearchParams(location.search);
    const segParam = Number(qs.get('seg'));
    if (segParam > 0) segSec = segParam;
    const capMbParam = Number(qs.get('capmb'));
    if (capMbParam > 0) R.capBytes = Math.round(capMbParam * 1024 * 1024);
    if (qs.get('rec') === '0') R.enabled = false;
    R.segMs = Math.max(1000, Math.round(segSec * 1000));

    R.mime = pickRecMime();
    if (typeof navigator === 'undefined' || !navigator.storage ||
        typeof navigator.storage.getDirectory !== 'function' || !R.mime) {
      R.supported = false;
      log('此浏览器不支持本地录像（需要 MediaRecorder + OPFS，建议 Android Chrome/Edge）');
      updateRecBadge();
      return;
    }
    try {
      if (navigator.storage.persist) {
        const persisted = await navigator.storage.persist();
        log('持久化存储: ' + (persisted ? '已授予' : '未授予（空间紧张时可能被系统回收）'));
      }
      const root = await navigator.storage.getDirectory();
      R.dir = await root.getDirectoryHandle('recordings', { create: true });
      R.ext = R.mime.indexOf('mp4') >= 0 ? 'mp4' : 'webm';
      R.supported = true;
      await enqueueRecOp(async () => {
        await cleanupStaleRecordings();
        // 按浏览器实际配额收紧上限（留 30% 给页面/缓存），避免写满后被浏览器直接拒绝
        try {
          if (navigator.storage && navigator.storage.estimate) {
            const est = await navigator.storage.estimate();
            const quota = Number(est.quota) || 0;
            if (quota > 0) {
              const quotaCap = Math.floor(quota * 0.7);
              if (quotaCap > 0 && quotaCap < R.capBytes) {
                log('录像上限按浏览器配额收紧: ' + P.fmtBytes(R.capBytes) + ' → ' + P.fmtBytes(quotaCap) +
                  '（配额 ' + P.fmtBytes(quota) + '）');
                R.capBytes = quotaCap;
              }
            }
            await refreshRecStats();
            log('站点存储: 已用 ' + P.fmtBytes(est.usage || 0) + ' / 配额 ' + P.fmtBytes(quota) +
              '（录像 ' + P.fmtBytes(R.used) + ' / 上限 ' + P.fmtBytes(R.capBytes) + '）');
          } else {
            await refreshRecStats();
          }
        } catch (e) { await refreshRecStats(); }
        // 启动时先按上限清一次（比如上次改小了上限 / 上次写入失败留下超量旧文件）
        if (R.used > R.capBytes) {
          await rotateStorage(0);
          await refreshRecStats();
        }
      });
      const rq = QUALITY[S.quality] || QUALITY['720'];
      log('本地录像就绪: ' + R.mime + ' · 分段 ' + (R.segMs / 1000) + 's · 上限 ' +
        P.fmtBytes(R.capBytes) + ' · 录像码率 ' + Math.round((rq.recBitrate || 0) / 1000) + ' kbps · 已有 ' + R.count + ' 段 ' + P.fmtBytes(R.used));
      updateRecBadge();
      if (R.enabled) startSegment();
    } catch (e) {
      R.supported = false;
      log('初始化本地录像失败: ' + (e && e.message || e));
      updateRecBadge();
    }
  }

  // ---------------- PeerJS ----------------
  function destroyPeer() {
    clearTimeout(S.rebuildTimer);
    S.rebuildTimer = 0;
    const p = S.peer;
    S.peer = null;
    if (p) { try { p.destroy(); } catch (e) {} }
    Array.from(S.calls.keys()).forEach((id) => cleanupCall(id));
    Array.from(S.dataConns).forEach((c) => { try { c.close(); } catch (e) {} });
    S.dataConns.clear();
    renderStatus();
  }

  function createPeer() {
    if (!S.running) return;
    destroyPeer();
    setRegState('connecting');
    S.createdAt = Date.now();
    S.onlineAt = 0;
    const id = P.peerIdFor(S.room);
    log('注册 PeerJS: ' + id);
    let peer;
    try {
      peer = new window.Peer(id, { config: P.peerConfig(), debug: 1 });
    } catch (e) {
      log('创建 Peer 失败: ' + (e && e.message || e));
      scheduleRebuild(3000);
      return;
    }
    S.peer = peer;

    peer.on('open', (pid) => {
      if (S.peer !== peer) return;
      S.onlineAt = Date.now();
      setRegState('online');
      log('信令已连上: ' + pid);
    });
    peer.on('disconnected', () => {
      if (S.peer !== peer) return;
      setRegState('reconnecting');
      log('信令断开，尝试重连');
      setTimeout(() => {
        if (S.peer === peer && !peer.destroyed && peer.disconnected) {
          try { peer.reconnect(); } catch (e) { scheduleRebuild(1500); }
        }
      }, 800);
    });
    peer.on('error', (err) => {
      if (S.peer !== peer) return;
      const type = (err && err.type) || 'unknown';
      log('Peer 错误: ' + type + ' ' + (err && err.message || ''));
      if (type === 'unavailable-id') {
        // 上一轮连接还占着同一个房间号（云端释放有延迟）——销毁后过会儿重来
        scheduleRebuild(2500 + Math.floor(Math.random() * 2500));
      } else if (type === 'network' || type === 'socket-error' || type === 'socket-closed' ||
                 type === 'server-error' || type === 'webrtc') {
        scheduleRebuild(3000);
      }
      // peer-unavailable（某个观看端不在了）等忽略即可
    });
    peer.on('close', () => {
      if (S.peer === peer) {
        setRegState('reconnecting');
        scheduleRebuild(1000);
      }
    });
    peer.on('connection', onDataConn);
    peer.on('call', onIncomingCall);
  }

  function scheduleRebuild(ms) {
    if (!S.running) return;
    clearTimeout(S.rebuildTimer);
    S.rebuildTimer = setTimeout(() => {
      S.rebuildTimer = 0;
      if (!S.running) return;
      log('重建 Peer 连接');
      createPeer();
    }, ms);
  }

  // ---------------- 数据通道（观看端报 id / 下指令） ----------------
  function onDataConn(conn) {
    log('数据通道接入: ' + conn.peer);
    S.dataConns.add(conn);
    conn.on('data', (msg) => onData(conn, msg));
    conn.on('close', () => { S.dataConns.delete(conn); });
    conn.on('error', () => { S.dataConns.delete(conn); });
  }

  function sendJson(conn, obj) {
    if (!conn || !conn.open) return false;
    try { conn.send(obj); return true; } catch (e) { log('send 失败: ' + (e && e.message || e)); }
    return false;
  }

  function waitForDrain(dc, threshold, timeoutMs) {
    return new Promise((resolve) => {
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        try { dc.removeEventListener('bufferedamountlow', done); } catch (e) {}
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      try {
        dc.bufferedAmountLowThreshold = Math.floor(threshold / 2);
        dc.addEventListener('bufferedamountlow', done);
      } catch (e) {}
      if (!dc || dc.bufferedAmount <= threshold) done();
    });
  }

  // 把一段录像按 48KB 分块走 DataConnection 发给观看端（PeerJS 内部会再按 16.3KB 切）
  async function sendRecording(conn, name) {
    const R = S.rec;
    if (!R.dir) throw new Error('本机录像不可用');
    if (!P.REC_NAME_RE.test(name)) throw new Error('非法文件名');
    if (conn._sendingRec) throw new Error('这条连接正在发送另一个录像，请稍等');
    conn._sendingRec = true;
    try {
      const fh = await R.dir.getFileHandle(name);
      const file = await fh.getFile();
      sendJson(conn, { type: 'rec-start', name: name, size: file.size, mime: file.type || '' });
      const CHUNK = 48 * 1024;
      const dc = conn.dataChannel;
      let off = 0;
      while (off < file.size) {
        if (!conn.open) throw new Error('连接已断开');
        if (dc && dc.bufferedAmount > 2 * 1024 * 1024) {
          await waitForDrain(dc, 1024 * 1024, 3000);
        }
        const buf = await file.slice(off, off + CHUNK).arrayBuffer();
        off += buf.byteLength;
        conn.send(buf);
      }
      sendJson(conn, { type: 'rec-end', name: name, size: file.size });
    } finally {
      conn._sendingRec = false;
    }
  }

  async function sendRecList(conn) {
    const items = await refreshRecStats();
    const R = S.rec;
    sendJson(conn, {
      type: 'rec-list',
      items: items.slice().reverse().slice(0, 200), // 最新的在前
      used: R.used,
      cap: R.capBytes,
      count: R.count,
      supported: R.supported,
      enabled: R.enabled,
      active: !!(R.recorder && R.recorder.state === 'recording'),
    });
  }

  function snapshot() {
    const pv = $('preview');
    return {
      running: S.running,
      online: S.regState === 'online',
      viewers: S.calls.size,
      facing: S.facing,
      quality: S.quality,
      resolution: (pv && pv.videoWidth) ? (pv.videoWidth + 'x' + pv.videoHeight) : '',
    };
  }

  async function onData(conn, msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'hello') {
      const vid = String(msg.viewerId || conn.peer || '');
      if (!vid) return;
      conn._viewerId = vid;
      sendJson(conn, { type: 'hello-ack', room: S.room, state: snapshot() });
      return;
    }
    if (msg.type === 'cmd') {
      const id = msg.id;
      try {
        let result;
        if (msg.cmd === 'switch-camera') { await switchCamera(); result = { ok: true, facing: S.facing }; }
        else if (msg.cmd === 'torch') { await setTorch(!!msg.on); result = { ok: true, torch: !!msg.on }; }
        else if (msg.cmd === 'set-quality') { await setQuality(String(msg.value)); result = { ok: true, quality: S.quality }; }
        else if (msg.cmd === 'get-state') { result = { ok: true, state: snapshot() }; }
        else { result = { ok: false, error: '未知指令' }; }
        sendJson(conn, Object.assign({ type: 'result', id: id }, result));
      } catch (e) {
        sendJson(conn, { type: 'result', id: id, ok: false, error: (e && e.message) || String(e) });
      }
      return;
    }
    if (msg.type === 'rec') {
      const action = String(msg.action || '');
      try {
        if (action === 'list') {
          await enqueueRecOp(() => sendRecList(conn));
        } else if (action === 'get') {
          await sendRecording(conn, String(msg.name || ''));
        } else if (action === 'delete') {
          const name = String(msg.name || '');
          if (!P.REC_NAME_RE.test(name)) throw new Error('非法文件名');
          await enqueueRecOp(async () => {
            const R = S.rec;
            if (!R.dir) throw new Error('本机录像不可用');
            await R.dir.removeEntry(name);
            R.totalDeleted += 1;
            await refreshRecStats();
            for (const c of S.dataConns) {
              sendJson(c, { type: 'rec-updated', used: R.used, cap: R.capBytes, count: R.count });
            }
            await sendRecList(conn);
          });
        } else if (action === 'clear') {
          const R = S.rec;
          if (!R.dir) throw new Error('本机录像不可用');
          // 立即作废正在录的这一段，并递增 epoch：已经停下、正在排队落盘的旧分段也会被丢弃
          R.clearEpoch += 1;
          clearTimeout(R.segTimer);
          R.segTimer = 0;
          const cur = R.recorder;
          R.recorder = null;
          R.chunks = [];
          R.currentName = '';
          if (cur) {
            try { if (cur.state !== 'inactive') cur.stop(); } catch (e) {}
          }
          await enqueueRecOp(async () => {
            let removed = 0;
            try {
              for await (const entry of R.dir.values()) {
                try {
                  if (entry.kind === 'directory') await R.dir.removeEntry(entry.name, { recursive: true });
                  else await R.dir.removeEntry(entry.name);
                  removed += 1;
                  if (P.REC_NAME_RE.test(entry.name)) R.totalDeleted += 1;
                } catch (e) { /* 可能刚被轮转删掉 */ }
              }
            } catch (e) { log('清空录像扫描失败: ' + (e && e.message || e)); }
            await refreshRecStats();
            log('已清空本机录像: 删除 ' + removed + ' 项，当前 ' + R.count + ' 段 ' + P.fmtBytes(R.used));
            for (const c of S.dataConns) {
              sendJson(c, { type: 'rec-updated', used: R.used, cap: R.capBytes, count: R.count });
            }
            await sendRecList(conn);
          });
          if (S.running && R.enabled && R.supported) startSegment();
        } else {
          throw new Error('未知录像操作');
        }
      } catch (e) {
        sendJson(conn, { type: 'rec-error', action: action, name: msg.name || '', error: (e && e.message) || String(e) });
      }
    }
  }

  // ---------------- 通话（观看端 → 手机，手机 answer 回摄像头流） ----------------
  function onIncomingCall(call) {
    if (!S.running || !S.stream) {
      try { call.close(); } catch (e) {}
      return;
    }
    const cid = call.connectionId;
    const entry = { id: cid, call: call, viewer: call.peer, audioEl: null, monitor: null };
    S.calls.set(cid, entry);
    call.on('stream', (remote) => {
      if (!remote) return;
      if (remote.getAudioTracks().length) attachRemoteAudio(entry, remote);
    });
    call.on('close', () => cleanupCall(cid));
    call.on('error', (err) => {
      log('通话错误(' + call.peer + '): ' + (err && (err.type || err.message) || err));
      cleanupCall(cid);
    });
    try {
      call.answer(S.stream);
      const pc0 = call.peerConnection;
      log('接听观看端: ' + call.peer + (pc0 ? '（转接器 ' + pc0.getTransceivers().length + '）' : ''));
    } catch (e) {
      log('answer 失败: ' + (e && e.message || e));
      cleanupCall(cid);
      return;
    }
    tuneVideoSender(call.peerConnection);
    renderStatus();
  }

  function cleanupCall(cid) {
    const e = S.calls.get(cid);
    if (!e) return;
    S.calls.delete(cid);
    try { e.call.close(); } catch (err) {}
    if (e.audioEl) {
      try { e.audioEl.pause(); e.audioEl.srcObject = null; e.audioEl.remove(); } catch (err) {}
    }
    if (e.monitor) {
      try { e.monitor.src.disconnect(); } catch (err) {}
    }
    renderStatus();
  }

  // 观看端传来的声音（喊话）：<audio> 播放；另外挂一个 analyser 只用来点亮“远程正在喊话”
  function attachRemoteAudio(entry, stream) {
    if (entry.audioEl) return;
    const el = document.createElement('audio');
    el.autoplay = true;
    el.playsInline = true;
    el.srcObject = stream;
    el.style.cssText = 'position:fixed;width:0;height:0;opacity:0;pointer-events:none';
    document.body.appendChild(el);
    entry.audioEl = el;
    el.play().then(() => {
      log('远程声音播放中');
    }).catch((err) => {
      log('远程声音自动播放被拒(' + (err && err.name || err) + ')，等触摸屏幕后重试');
      el.dataset.needResume = '1';
    });
    try {
      const ac = ensureAudioCtx();
      if (ac) {
        const src = ac.createMediaStreamSource(stream);
        const an = ac.createAnalyser();
        an.fftSize = 256;
        src.connect(an);
        entry.monitor = { src: src, an: an, buf: new Uint8Array(an.fftSize) };
      }
    } catch (e) {
      log('电平监测不可用: ' + (e && e.message || e));
    }
  }

  let indicatorTimer = 0;
  function startIndicatorLoop() {
    clearInterval(indicatorTimer);
    indicatorTimer = setInterval(() => {
      if (!S.running) return;
      let active = false;
      for (const e of S.calls.values()) {
        const m = e.monitor;
        if (!m) continue;
        m.an.getByteTimeDomainData(m.buf);
        for (let i = 0; i < m.buf.length; i++) {
          if (Math.abs(m.buf[i] - 128) > 8) { active = true; break; }
        }
        if (active) break;
      }
      const ti = $('talkIndicator');
      if (ti) ti.hidden = !active;
    }, 200);
  }

  // ---------------- 心跳自检 ----------------
  // 把手机端实际推流参数打进日志，用来判断画质受限于采集分辨率 / 码率 / 带宽 / CPU
  async function logSenderStats() {
    const entry = S.calls.values().next().value;
    if (!entry) return;
    const pc = entry.call && entry.call.peerConnection;
    if (!pc) return;
    try {
      const stats = await pc.getStats();
      let out = null;
      let pair = null;
      const codecs = {};
      stats.forEach((r) => {
        if (r.type === 'codec') codecs[r.id] = r;
        if (r.type === 'outbound-rtp' && (r.kind === 'video' || r.mediaType === 'video')) out = r;
        if (r.type === 'candidate-pair' && r.state === 'succeeded') pair = r;
      });
      if (!out) return;
      const now = Date.now();
      let kbps = 0;
      const prev = S.lastOutStats;
      if (prev && out.bytesSent >= prev.bytes) {
        const dt = (now - prev.at) / 1000;
        if (dt > 0) kbps = Math.round((out.bytesSent - prev.bytes) * 8 / 1000 / dt);
      }
      S.lastOutStats = { at: now, bytes: out.bytesSent || 0 };
      const c = out.codecId && codecs[out.codecId];
      const codec = c ? String(c.mimeType || '').replace(/^video\//i, '') : '?';
      const bwe = pair && pair.availableOutgoingBitrate ? ' · 上行可用 ' + Math.round(pair.availableOutgoingBitrate / 1000) + ' kbps' : '';
      log('推流: ' + (out.frameWidth || '?') + 'x' + (out.frameHeight || '?') + ' @ ' + Math.round(out.framesPerSecond || 0) +
        'fps · ' + kbps + ' kbps · ' + codec +
        (out.encoderImplementation ? ' (' + out.encoderImplementation + ')' : '') +
        ' · 限速=' + (out.qualityLimitationReason || 'none') + bwe);
    } catch (e) {}
  }

  function startHeartbeat() {
    clearInterval(S.hbTimer);
    S.hbTimer = setInterval(tick, 5000);
  }

  function tick() {
    if (!S.running) return;
    if ('wakeLock' in navigator && (!S.wakeLock || S.wakeLock.released)) acquireWakeLock();
    if (S.audioCtx && S.audioCtx.state === 'suspended') S.audioCtx.resume().catch(() => {});

    const p = S.peer;
    if (!p || p.destroyed) { scheduleRebuild(1000); return; }
    if (p.disconnected) {
      log('心跳: 信令断开，尝试 reconnect()');
      try { p.reconnect(); } catch (e) { scheduleRebuild(1500); }
    } else if (!p.open) {
      const base = S.onlineAt || S.createdAt;
      if (base && Date.now() - base > 25000) {
        log('心跳: 信令 25 秒未连上，重建');
        scheduleRebuild(500);
      }
    }

    const vt = S.stream && S.stream.getVideoTracks()[0];
    if (!vt || vt.readyState === 'ended') restartVideo();
    ensureRecorderAlive();

    if (S.calls.size) {
      if (Date.now() - (S.lastStatsLogAt || 0) > 15000) {
        S.lastStatsLogAt = Date.now();
        logSenderStats();
      }
    } else {
      S.lastOutStats = null;
    }
  }

  // ---------------- 启动 / 页面 ----------------
  async function start() {
    if (S.running || S.starting) return;
    S.starting = true;
    const errEl = $('startErr'); errEl.hidden = true;

    S.facing = $('facingSel').value === 'user' ? 'user' : 'environment';
    S.quality = QUALITY[$('qualitySel').value] ? $('qualitySel').value : '720';
    S.wantMic = $('micChk').checked;

    ensureAudioCtx();       // 必须在点击手势里解锁
    acquireWakeLock();      // 同上

    try {
      await startMedia();
    } catch (err) {
      S.starting = false;
      const name = (err && err.name) || String(err);
      let zh = name;
      if (name === 'NotAllowedError') zh = '没有摄像头权限（NotAllowedError）';
      else if (name === 'NotFoundError') zh = '找不到摄像头设备（NotFoundError）';
      else if (name === 'NotReadableError') zh = '摄像头被其他应用占用（NotReadableError）';
      const msg = '打开摄像头失败：' + zh + (err && err.message ? ' — ' + err.message : '');
      errEl.textContent = msg;
      errEl.hidden = false;
      log(msg);
      return;
    }

    S.running = true;
    S.starting = false;
    $('setupView').hidden = true;
    $('liveView').hidden = false;
    renderRoom();
    renderStatus();
    await initRecording();
    createPeer();
    startHeartbeat();
    log('摄像头已开启 · 房间 ' + S.room);
  }

  async function copyViewerLink(e) {
    if (e && e.preventDefault) e.preventDefault();
    const link = P.viewerLink(S.room);
    const ok = await P.copyText(link);
    toast(ok ? '已复制观看链接' : ('复制失败，请手动复制：' + link));
  }

  function init() {
    const params = new URLSearchParams(location.search);
    let stored = '';
    try { stored = localStorage.getItem(LS_KEY) || ''; } catch (e) {}
    S.room = P.normalizeRoom(params.get('room') || '') || P.normalizeRoom(stored) || P.randomRoom();
    try { localStorage.setItem(LS_KEY, S.room); } catch (e) {}
    if (params.get('facing') === 'user') S.facing = 'user';
    if (QUALITY[params.get('q')]) S.quality = params.get('q');

    $('facingSel').value = S.facing;
    $('qualitySel').value = S.quality;
    const qLive = $('qualitySelLive');
    if (qLive) {
      qLive.value = S.quality;
      qLive.addEventListener('change', () => {
        setQuality(qLive.value).catch((e) => { qLive.value = S.quality; toast(e.message || String(e)); });
      });
    }
    renderRoom();

    $('startBtn').addEventListener('click', start);
    $('copyLinkBtn').addEventListener('click', copyViewerLink);
    $('copyLinkBtn2').addEventListener('click', copyViewerLink);
    $('newRoomBtn').addEventListener('click', () => {
      if (S.running) { toast('运行中不能换房间码，先重启页面'); return; }
      S.room = P.randomRoom();
      try { localStorage.setItem(LS_KEY, S.room); } catch (e) {}
      renderRoom();
    });
    $('switchLocalBtn').addEventListener('click', () => {
      switchCamera().catch((e) => toast(e.message || String(e)));
    });
    $('restartBtn').addEventListener('click', () => {
      // 整页重载最干净；保留 room/seg/capmb/q/facing 等参数，只加 autostart=1
      const next = new URLSearchParams(location.search);
      next.set('autostart', '1');
      location.href = location.pathname + '?' + next.toString();
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        acquireWakeLock();
        if (S.audioCtx && S.audioCtx.state === 'suspended') S.audioCtx.resume().catch(() => {});
        if (S.running) {
          const vt = S.stream && S.stream.getVideoTracks()[0];
          if (!vt || vt.readyState === 'ended') restartVideo();
        }
      } else if (S.running) {
        log('页面进入后台（手机相机可能被系统暂停）');
      }
    });

    document.addEventListener('pointerdown', () => {
      if (S.audioCtx && S.audioCtx.state === 'suspended') S.audioCtx.resume().catch(() => {});
      for (const e of S.calls.values()) {
        if (e.audioEl && e.audioEl.dataset.needResume) {
          e.audioEl.play().then(() => { delete e.audioEl.dataset.needResume; }).catch(() => {});
        }
      }
      acquireWakeLock();
    }, { passive: true });

    startIndicatorLoop();

    // 调试/自动化测试可读
    window.__pcamCam = S;

    if (params.get('autostart') === '1') start();
  }

  init();
})();