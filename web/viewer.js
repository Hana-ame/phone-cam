/* 手机摄像头 · 观看端
 *
 *  - 固定连到 peer id = pcam-<房间码>
 *  - peer.call 发起 MediaConnection：offer 带「麦克风轨（默认 enabled=false）+ 16×16 占位视频轨」
 *  - 手机端 call.answer(摄像头流) → 这里 <video> 播放；同一条连接里双向语音
 *  - 「按住说话」= 把麦克风轨 enabled 置 true / false
 *  - 另开 DataConnection 发指令（切换镜头 / 手电筒）
 *  - 每 2 秒自检：手机端重启 / 离线时自动重拨
 */
(function () {
  'use strict';
  const P = window.PCAM;
  const $ = (id) => document.getElementById(id);

  const S = {
    room: '',
    wantConnected: false,
    connected: false,
    peer: null,
    peerCreatedAt: 0,
    call: null,
    dataConn: null,
    micTrack: null,
    silentTrack: null,
    dummyVideoTrack: null,
    offerStream: null,
    audioCtx: null,
    muted: false,
    torchOn: false,
    lastDialAt: 0,
    lastDataConnAt: 0,
    aliveTimer: 0,
    statsTimer: 0,
    lastBytes: 0,
    lastStatsAt: 0,
    lastFrames: -1,
    stallAt: 0,
    lastVideoTime: -1,
    lastFrameAt: 0,
    // 手机录像（本机 storage 轮转）列表 / 下载 / 回放
    recItems: [],
    recSupported: true,
    recEnabled: true,
    recActive: false,
    recUsed: 0,
    recCap: 0,
    dl: null,
    playerUrl: '',
    playerOpen: false,
    lastDownload: null,
  };

  function log() {
    const args = Array.prototype.slice.call(arguments);
    try { console.log('[viewer]', ...args); } catch (e) {}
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

  function setTip(text) {
    const el = $('tip'); if (el) el.textContent = text || '';
  }

  function setStatus(text, kind) {
    const st = $('statusText'); if (st) st.textContent = text;
    const dot = $('statusDot');
    if (dot) dot.className = 'dot ' + (kind === 'ok' ? 'ok' : kind === 'warn' ? 'warn' : 'off');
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

  // ---------------- 本地音频 / 占位视频轨 ----------------
  function makeSilentTrack() {
    try {
      const ac = ensureAudioCtx();
      if (ac && !S.silentTrack) {
        const dst = ac.createMediaStreamDestination();
        S.silentTrack = dst.stream.getAudioTracks()[0] || null;
      }
    } catch (e) { log('静音轨创建失败: ' + (e && e.message)); }
  }

  function makeDummyVideoTrack() {
    try {
      const c = document.createElement('canvas');
      c.width = 16; c.height = 16;
      const ctx = c.getContext('2d');
      if (ctx) { ctx.fillStyle = '#000'; ctx.fillRect(0, 0, 16, 16); }
      if (typeof c.captureStream !== 'function') return null;
      const st = c.captureStream(1);
      return st.getVideoTracks()[0] || null;
    } catch (e) {
      log('占位视频轨失败: ' + (e && e.message));
      return null;
    }
  }

  function buildOfferStream() {
    const tracks = [];
    if (S.micTrack) tracks.push(S.micTrack);
    else if (S.silentTrack) tracks.push(S.silentTrack);
    if (!S.dummyVideoTrack) S.dummyVideoTrack = makeDummyVideoTrack();
    if (S.dummyVideoTrack) tracks.push(S.dummyVideoTrack);
    S.offerStream = new MediaStream(tracks);
  }

  async function prepareLocalAudio() {
    if (S.offerStream) return;
    try {
      const st = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      const t = st.getAudioTracks()[0];
      if (!t) throw new Error('no audio track');
      S.micTrack = t;
      t.enabled = false;
      setTip('麦克风已就绪：按住「按住说话」对手机喊话，松手结束');
    } catch (e) {
      log('拿不到麦克风: ' + (e && e.name || e));
      makeSilentTrack();
      setTip('没有麦克风权限（' + (e && e.name || e) + '）：现在只能看画面；要喊话请允许麦克风后点「断开」再重连');
    }
    buildOfferStream();
  }

  async function tryRequestMic() {
    try {
      const st = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      const nt = st.getAudioTracks()[0];
      if (!nt) return;
      nt.enabled = false;
      S.micTrack = nt;
      const pc = S.call && S.call.peerConnection;
      const sender = pc && pc.getSenders().find((s) => s.track && s.track.kind === 'audio');
      if (sender) await sender.replaceTrack(nt);
      toast('麦克风已就绪，再按住说话即可');
    } catch (e) {
      toast('麦克风权限没拿到');
    }
  }

  // ---------------- PeerJS：信令 / 数据通道 / 呼叫 ----------------
  function destroyPeer() {
    const p = S.peer;
    S.peer = null;
    if (S.dataConn) { try { S.dataConn.close(); } catch (e) {} S.dataConn = null; }
    dropCall();
    if (p) { try { p.destroy(); } catch (e) {} }
  }

  function openPeer() {
    destroyPeer();
    setStatus('连接信令…', 'warn');
    let peer;
    try {
      peer = new window.Peer({ config: P.peerConfig(), debug: 1 });
    } catch (e) {
      log('创建 Peer 失败: ' + (e && e.message));
      return;
    }
    S.peer = peer;
    S.peerCreatedAt = Date.now();

    peer.on('open', () => {
      if (S.peer !== peer) return;
      log('信令已连上，目标 ' + P.peerIdFor(S.room));
      ensureDataConn();
      dial();
    });
    peer.on('disconnected', () => {
      if (S.peer !== peer) return;
      setStatus('信令断开，重连中…', 'warn');
      setTimeout(() => {
        if (S.peer === peer && !peer.destroyed && peer.disconnected) {
          try { peer.reconnect(); } catch (e) { /* alive 循环会重建 */ }
        }
      }, 800);
    });
    peer.on('error', (err) => {
      if (S.peer !== peer) return;
      const t = (err && err.type) || 'unknown';
      log('Peer 错误: ' + t + ' ' + (err && err.message || ''));
      if (t === 'peer-unavailable') {
        // 目标手机不在线（可能来自 DataConnection 或呼叫）：整体按断开处理，稍后自动重拨
        S.connected = false;
        S.lastFrameAt = 0;
        clearInterval(S.statsTimer); S.statsTimer = 0;
        dropCall();
        setStatus('手机端不在线（等它上线）…', 'warn');
      }
    });
  }

  function ensurePeerAlive() {
    if (!S.wantConnected) return;
    const p = S.peer;

    if (!p || p.destroyed) { openPeer(); return; }
    if (p.disconnected) {
      try { p.reconnect(); } catch (e) { destroyPeer(); openPeer(); }
      return;
    }
    if (!p.open) {
      if (Date.now() - S.peerCreatedAt > 20000) { destroyPeer(); openPeer(); }
      return;
    }

    const now = Date.now();
    if (!S.dataConn || !S.dataConn.open) {
      if (now - S.lastDataConnAt > 2500) ensureDataConn();
    }
    // 画面停滞检测：以 <video> 的 currentTime 是否前进为准（比 getStats 更可靠）
    if (S.connected) {
      const v = $('remoteVideo');
      if (v && v.srcObject) {
        if (v.currentTime !== S.lastVideoTime) {
          S.lastVideoTime = v.currentTime;
          S.lastFrameAt = now;
        }
        if (!S.lastFrameAt) S.lastFrameAt = now;
        if (now - S.lastFrameAt > 9000) {
          log('画面 9 秒没有前进，自动重拨');
          S.connected = false;
          S.lastFrameAt = 0;
          dropCall();
          clearInterval(S.statsTimer); S.statsTimer = 0;
          setStatus('画面停滞，重连中…', 'warn');
        }
      }
    }
    if (!S.connected) {
      const grace = S.call && S.call.open && (now - S.lastDialAt < 8000);
      if (now - S.lastDialAt > 3000 && !grace) dial();
    }
  }

  function ensureDataConn() {
    const p = S.peer;
    if (!p || !p.open) return;
    if (S.dataConn && S.dataConn.open) return;
    S.lastDataConnAt = Date.now();
    if (S.dataConn) {
      const old = S.dataConn;
      S.dataConn = null;
      try { old.close(); } catch (e) {}
    }
    let conn;
    try {
      conn = p.connect(P.peerIdFor(S.room), { reliable: true, metadata: { type: 'viewer' } });
    } catch (e) {
      log('connect 失败: ' + (e && e.message));
      return;
    }
    S.dataConn = conn;
    conn.on('open', () => {
      if (S.dataConn !== conn) return;
      log('指令通道已连上');
      requestRecList(true);
    });
    conn.on('data', onDataFromPhone);
    const dropConn = () => {
      if (S.dataConn === conn) S.dataConn = null;
      if (S.dl) {
        S.dl = null;
        renderRecMeta();
        toast('连接断开，录像下载已取消');
      }
    };
    conn.on('close', dropConn);
    conn.on('error', dropConn);
  }

  function dropCall() {
    const c = S.call;
    S.call = null;
    if (c) { try { c.close(); } catch (e) {} }
  }

  function dial() {
    const p = S.peer;
    if (!p || !p.open || !S.offerStream) return;
    dropCall();
    S.lastDialAt = Date.now();
    let call;
    try {
      call = p.call(P.peerIdFor(S.room), S.offerStream, { metadata: { type: 'viewer', room: S.room } });
    } catch (e) {
      log('呼叫失败: ' + (e && e.message));
      return;
    }
    if (!call) return;
    S.call = call;
    setStatus('呼叫手机…', 'warn');
    call.on('stream', (remote) => { if (S.call === call) onRemoteStream(remote); });
    call.on('close', () => { if (S.call === call) onCallEnded('close'); });
    call.on('error', (err) => {
      log('通话错误: ' + (err && (err.type || err.message) || err));
      if (S.call === call) onCallEnded('error');
    });
  }

  function onRemoteStream(remote) {
    if (!remote) return;
    const v = $('remoteVideo');
    if (v.srcObject !== remote) {
      v.srcObject = remote;
      v.muted = S.muted;
      const pr = v.play();
      if (pr && pr.catch) {
        pr.catch((err) => {
          log('video.play 被拒: ' + (err && err.name));
          setTip('浏览器拦了自动播放：点一下画面即可开始');
        });
      }
    }
    if (!remote.getVideoTracks().length) return;
    if (!S.connected) {
      S.connected = true;
      S.lastFrames = -1;
      S.stallAt = 0;
      S.lastFrameAt = Date.now();
      S.lastVideoTime = -1;
      log('画面已到：视频轨 ' + remote.getVideoTracks().length + ' / 音频轨 ' + remote.getAudioTracks().length);
      setStatus('已连接', 'ok');
      setTip('按住下方「按住说话」对手机喊话，松手结束');
      startStats();
    }
  }

  function onCallEnded() {
    if (!S.wantConnected) return;
    S.connected = false;
    dropCall();
    clearInterval(S.statsTimer); S.statsTimer = 0;
    setStatus('连接断开，重连中…', 'warn');
  }

  function onPeerMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'result') {
      if (msg.ok) {
        if (msg.facing) toast('镜头已切换：' + (msg.facing === 'user' ? '前置' : '后置'));
        else if (msg.torch !== undefined) toast(msg.torch ? '手电筒已开' : '手电筒已关');
        else if (msg.quality) {
          const qs = $('qualitySelViewer'); if (qs) qs.value = msg.quality;
          toast('画质已切换到 ' + msg.quality + 'p');
        }
      } else {
        toast('手机端：' + (msg.error || '指令失败'));
      }
    } else if (msg.type === 'hello-ack') {
      const st = msg.state || {};
      if (st.quality) { const qs = $('qualitySelViewer'); if (qs) qs.value = st.quality; }
      log('手机端已应答：房间 ' + msg.room + ' · ' + JSON.stringify(st));
    } else if (msg.type === 'rec-list') {
      S.recItems = Array.isArray(msg.items) ? msg.items : [];
      S.recSupported = msg.supported !== false;
      S.recEnabled = msg.enabled !== false;
      S.recActive = !!msg.active;
      S.recUsed = Number(msg.used) || 0;
      S.recCap = Number(msg.cap) || 0;
      renderRecList();
    } else if (msg.type === 'rec-start') {
      S.dl = { name: String(msg.name || ''), size: Number(msg.size) || 0, mime: String(msg.mime || ''), chunks: [], received: 0 };
      setRecMeta('下载中：' + P.fmtRecName(S.dl.name) + ' 0%');
    } else if (msg.type === 'rec-end') {
      finishRecDownload();
    } else if (msg.type === 'rec-error') {
      S.dl = null;
      toast('录像操作失败：' + (msg.error || '未知错误'));
      requestRecList(true);
    } else if (msg.type === 'rec-updated') {
      S.recUsed = Number(msg.used) || 0;
      S.recCap = Number(msg.cap) || 0;
      renderRecMeta();
      // 手机刚存了新分段：顺手刷新一下列表（下载中不打扰）
      if (S.dataConn && S.dataConn.open && !S.dl) requestRecList(true);
    }
  }

  function sendCmd(cmd, extra) {
    if (!S.dataConn || !S.dataConn.open) { toast('还没连上手机，稍候再试'); return false; }
    const id = 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
    try {
      S.dataConn.send(Object.assign({ type: 'cmd', id: id, cmd: cmd }, extra || {}));
      return true;
    } catch (e) {
      toast('发送失败');
      return false;
    }
  }

  // ---------------- 手机录像：列表 / 下载 / 回放 / 删除 ----------------
  function onDataFromPhone(data) {
    if (data instanceof ArrayBuffer) { onRecChunk(data); return; }
    if (ArrayBuffer.isView(data)) {
      onRecChunk(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
      return;
    }
    if (typeof Blob !== 'undefined' && data instanceof Blob) {
      data.arrayBuffer().then(onRecChunk).catch(() => {});
      return;
    }
    onPeerMessage(data);
  }

  function onRecChunk(buf) {
    const dl = S.dl;
    if (!dl || !buf) return;
    dl.chunks.push(buf);
    dl.received += buf.byteLength;
    const pct = dl.size > 0 ? Math.min(100, Math.round(dl.received / dl.size * 100)) : 0;
    setRecMeta('下载中：' + P.fmtRecName(dl.name) + ' ' + pct + '%（' + P.fmtBytes(dl.received) + '）');
    if (dl.size > 0 && dl.received >= dl.size) finishRecDownload();
  }

  function finishRecDownload() {
    const dl = S.dl;
    S.dl = null;
    if (!dl) return;
    const type = dl.mime || (dl.name.slice(-4) === '.mp4' ? 'video/mp4' : 'video/webm');
    const blob = new Blob(dl.chunks, { type: type });
    S.lastDownload = { name: dl.name, size: blob.size, expected: dl.size };
    if (S.playerUrl) { try { URL.revokeObjectURL(S.playerUrl); } catch (e) {} }
    S.playerUrl = URL.createObjectURL(blob);
    const pv = $('playerVideo');
    pv.src = S.playerUrl;
    const a = $('playerDownload');
    a.href = S.playerUrl;
    a.download = dl.name;
    $('playerName').textContent = P.fmtRecName(dl.name) + ' · ' + P.fmtBytes(blob.size);
    $('player').hidden = false;
    S.playerOpen = true;
    // 回放录像时先静音直播声音，避免两路声音叠在一起
    $('remoteVideo').muted = true;
    setRecMeta('已下载 ' + P.fmtBytes(blob.size) + ' · ' + dl.name);
    try { pv.play().catch(() => {}); } catch (e) {}
  }

  function closePlayer() {
    const pv = $('playerVideo');
    if (pv) {
      try { pv.pause(); } catch (e) {}
      try { pv.removeAttribute('src'); pv.load(); } catch (e) {}
    }
    if (S.playerUrl) { try { URL.revokeObjectURL(S.playerUrl); } catch (e) {} S.playerUrl = ''; }
    const box = $('player'); if (box) box.hidden = true;
    S.playerOpen = false;
    const rv = $('remoteVideo'); if (rv) rv.muted = S.muted;
  }

  function setRecMeta(text) {
    const el = $('recMeta'); if (el) el.textContent = text;
  }

  function requestRecList(silent) {
    if (!S.dataConn || !S.dataConn.open) {
      if (!silent) toast('还没连上手机，稍候再试');
      return;
    }
    try { S.dataConn.send({ type: 'rec', action: 'list' }); }
    catch (e) { if (!silent) toast('发送失败'); }
  }

  function renderRecMeta() {
    const el = $('recMeta'); if (!el) return;
    if (S.recSupported === false) { el.textContent = '手机端浏览器不支持本机录像'; return; }
    if (S.recEnabled === false) { el.textContent = '手机端已关闭录像'; return; }
    el.textContent = (S.recActive ? '录像中 · ' : '未在录像 · ') +
      S.recItems.length + ' 段 · ' + P.fmtBytes(S.recUsed) + ' / ' + P.fmtBytes(S.recCap);
  }

  function renderRecList() {
    const box = $('recList');
    if (!box) return;
    renderRecMeta();
    box.textContent = '';
    if (!S.recItems.length) {
      const d = document.createElement('div');
      d.className = 'rec-empty';
      d.textContent = S.recSupported === false ? '手机端浏览器不支持本机录像（需要 MediaRecorder + OPFS）' : '还没有录像（每段结束后会出现在这里）';
      box.appendChild(d);
      return;
    }
    for (const it of S.recItems) {
      const row = document.createElement('div');
      row.className = 'rec-item';
      const name = document.createElement('span');
      name.className = 'rec-name';
      name.textContent = P.fmtRecName(it.name);
      name.title = it.name;
      const size = document.createElement('span');
      size.className = 'rec-size';
      size.textContent = P.fmtBytes(it.size);
      const bGet = document.createElement('button');
      bGet.className = 'small';
      bGet.dataset.act = 'get';
      bGet.dataset.name = it.name;
      bGet.textContent = '播放/下载';
      const bDel = document.createElement('button');
      bDel.className = 'small';
      bDel.dataset.act = 'del';
      bDel.dataset.name = it.name;
      bDel.textContent = '删除';
      row.appendChild(name); row.appendChild(size); row.appendChild(bGet); row.appendChild(bDel);
      box.appendChild(row);
    }
  }

  // ---------------- 界面操作 ----------------
  async function connect() {
    const errEl = $('connectErr');
    errEl.hidden = true;
    const room = P.normalizeRoom($('roomInput').value);
    if (!room) {
      errEl.textContent = '房间码不对：应为 4–32 位字母数字，或直接粘贴观看链接';
      errEl.hidden = false;
      return;
    }
    S.room = room;
    try { localStorage.setItem('pcam.viewer.room', room); } catch (e) {}
    try { history.replaceState(null, '', '?room=' + encodeURIComponent(room)); } catch (e) {}
    S.wantConnected = true;
    S.connected = false;
    $('connectView').hidden = true;
    $('stageView').hidden = false;
    setStatus('连接信令…', 'warn');
    ensureAudioCtx();               // 在点击手势里解锁音频
    await prepareLocalAudio();
    openPeer();
    clearInterval(S.aliveTimer);
    S.aliveTimer = setInterval(ensurePeerAlive, 2000);
  }

  function disconnect() {
    S.wantConnected = false;
    S.connected = false;
    clearInterval(S.aliveTimer); S.aliveTimer = 0;
    clearInterval(S.statsTimer); S.statsTimer = 0;
    S.torchOn = false;
    $('torchBtn').textContent = '手电筒';
    $('torchBtn').classList.remove('active');
    destroyPeer();
    closePlayer();
    S.dl = null;
    S.recItems = [];
    renderRecList();
    $('stageView').hidden = true;
    $('connectView').hidden = false;
    setStatus('未连接', 'off');
  }

  function toggleMute() {
    S.muted = !S.muted;
    $('remoteVideo').muted = S.muted;
    $('muteBtn').textContent = S.muted ? '🔇 声音关' : '🔊 声音开';
  }

  async function toggleFullscreen() {
    const el = $('stage');
    try {
      if (document.fullscreenElement) { await document.exitFullscreen(); return; }
      if (el.requestFullscreen) { await el.requestFullscreen(); return; }
      if (el.webkitRequestFullscreen) { el.webkitRequestFullscreen(); return; }
      const v = $('remoteVideo');
      if (v.webkitEnterFullscreen) v.webkitEnterFullscreen();
    } catch (e) { toast('全屏失败'); }
  }

  function setTalking(on) {
    if (!S.wantConnected) return;
    if (!S.connected) { if (on) toast('画面还没连上'); return; }
    if (!S.micTrack) {
      if (on) { toast('没有麦克风权限：请允许麦克风'); tryRequestMic(); }
      return;
    }
    S.micTrack.enabled = !!on;
    const b = $('pttBtn');
    b.classList.toggle('active', !!on);
    b.textContent = on ? '正在喊话…（松手结束）' : '按住说话';
  }

  function bindPtt() {
    const b = $('pttBtn');
    let down = false;
    b.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      down = true;
      try { b.setPointerCapture(e.pointerId); } catch (err) {}
      setTalking(true);
    });
    const up = () => { if (down) { down = false; setTalking(false); } };
    b.addEventListener('pointerup', up);
    b.addEventListener('pointercancel', up);
    b.addEventListener('lostpointercapture', up);
    b.addEventListener('contextmenu', (e) => e.preventDefault());
    window.addEventListener('keydown', (e) => {
      if (e.code === 'Space' && !e.repeat) {
        const tag = (e.target && e.target.tagName) || '';
        if (!/INPUT|TEXTAREA|BUTTON|SELECT/i.test(tag)) { e.preventDefault(); setTalking(true); }
      }
    });
    window.addEventListener('keyup', (e) => {
      if (e.code === 'Space') {
        const tag = (e.target && e.target.tagName) || '';
        if (!/INPUT|TEXTAREA|BUTTON|SELECT/i.test(tag)) { e.preventDefault(); setTalking(false); }
      }
    });
  }

  function startStats() {
    clearInterval(S.statsTimer);
    S.lastBytes = 0;
    S.lastStatsAt = 0;
    S.statsTimer = setInterval(pollStats, 1500);
  }

  async function pollStats() {
    if (!S.connected || !S.call || !S.call.peerConnection) return;
    try {
      const stats = await S.call.peerConnection.getStats();
      let inb = null;
      let rtt = null;
      stats.forEach((r) => {
        if (r.type === 'inbound-rtp' && (r.kind === 'video' || r.mediaType === 'video')) inb = r;
        if (r.type === 'candidate-pair' && r.state === 'succeeded' && r.currentRoundTripTime !== undefined) rtt = r.currentRoundTripTime;
      });
      if (!inb) return;
      const now = Date.now();

      // 停滞检测：8 秒没有新解码帧就当作通话已死，重拨
      const frames = (inb.framesDecoded !== undefined) ? inb.framesDecoded : inb.framesReceived;
      if (frames !== undefined) {
        if (S.lastFrames === frames) {
          if (!S.stallAt) S.stallAt = now;
          else if (now - S.stallAt > 8000) {
            log('画面 8 秒没有新帧，重拨');
            S.stallAt = 0;
            S.lastFrames = -1;
            S.connected = false;
            dropCall();
            clearInterval(S.statsTimer); S.statsTimer = 0;
            setStatus('画面停滞，重连中…', 'warn');
            return;
          }
        } else {
          S.lastFrames = frames;
          S.stallAt = 0;
          S.lastFrameAt = now;
        }
      }

      const dt = S.lastStatsAt ? (now - S.lastStatsAt) / 1000 : 0;
      const kbps = dt > 0 ? Math.round((inb.bytesReceived - S.lastBytes) * 8 / 1000 / dt) : 0;
      S.lastBytes = inb.bytesReceived;
      S.lastStatsAt = now;
      const statsLine = '画面 ' + (inb.frameWidth || '?') + '×' + (inb.frameHeight || '?') +
        ' · ' + Math.round(inb.framesPerSecond || 0) + ' fps' +
        ' · 约 ' + kbps + ' kbps' +
        ' · 丢包 ' + (inb.packetsLost || 0) +
        (inb.decoderImplementation ? ' · 解码 ' + inb.decoderImplementation : '') +
        (rtt !== null ? (' · RTT ' + Math.round(rtt * 1000) + ' ms') : '');
      $('statsBox').textContent = statsLine;
    } catch (e) { /* ignore */ }
  }

  function init() {
    $('connectBtn').addEventListener('click', connect);
    $('roomInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') connect(); });
    const qSel = $('qualitySelViewer');
    if (qSel) {
      qSel.addEventListener('change', () => {
        if (sendCmd('set-quality', { value: qSel.value })) toast('正在切换画质到 ' + qSel.value + 'p…');
      });
    }
    $('muteBtn').addEventListener('click', toggleMute);
    $('switchBtn').addEventListener('click', () => sendCmd('switch-camera'));
    $('torchBtn').addEventListener('click', () => {
      const next = !S.torchOn;
      if (sendCmd('torch', { on: next })) {
        S.torchOn = next;
        $('torchBtn').textContent = next ? '手电筒：开' : '手电筒';
        $('torchBtn').classList.toggle('active', next);
      }
    });
    $('statsBtn').addEventListener('click', () => {
      const el = $('statsBox');
      el.hidden = !el.hidden;
      $('statsBtn').classList.toggle('active', !el.hidden);
    });
    $('disconnectBtn').addEventListener('click', disconnect);
    $('recRefreshBtn').addEventListener('click', () => requestRecList(false));
    $('recClearBtn').addEventListener('click', () => {
      if (!S.dataConn || !S.dataConn.open) { toast('还没连上手机，稍候再试'); return; }
      if (!window.confirm('确定清空手机上的全部录像？此操作不可恢复')) return;
      try {
        S.dataConn.send({ type: 'rec', action: 'clear' });
        setRecMeta('正在清空手机录像…');
      } catch (e) { toast('发送失败'); }
    });
    $('recList').addEventListener('click', (e) => {
      const btn = e.target && e.target.closest ? e.target.closest('button[data-act]') : null;
      if (!btn) return;
      const act = btn.dataset.act;
      const name = btn.dataset.name;
      if (!S.dataConn || !S.dataConn.open) { toast('还没连上手机，稍候再试'); return; }
      try {
        if (act === 'get') {
          if (S.dl) { toast('正在下载另一个录像，稍等'); return; }
          S.dataConn.send({ type: 'rec', action: 'get', name: name });
          setRecMeta('请求下载：' + P.fmtRecName(name) + '…');
        } else if (act === 'del') {
          S.dataConn.send({ type: 'rec', action: 'delete', name: name });
        }
      } catch (err) { toast('发送失败'); }
    });
    $('playerClose').addEventListener('click', closePlayer);
    $('fullscreenBtn').addEventListener('click', toggleFullscreen);
    $('remoteVideo').addEventListener('click', () => {
      const v = $('remoteVideo');
      if (v.srcObject && v.paused) v.play().catch(() => {});
    });
    $('remoteVideo').addEventListener('loadedmetadata', () => {
      log('视频尺寸: ' + $('remoteVideo').videoWidth + 'x' + $('remoteVideo').videoHeight);
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        if (S.audioCtx && S.audioCtx.state === 'suspended') S.audioCtx.resume().catch(() => {});
        ensurePeerAlive();
      }
    });
    bindPtt();

    const params = new URLSearchParams(location.search);
    let room = P.normalizeRoom(params.get('room') || '');
    if (!room) { try { room = P.normalizeRoom(localStorage.getItem('pcam.viewer.room') || ''); } catch (e) {} }
    if (room) $('roomInput').value = room;

    window.__pcamViewer = S;
  }

  init();
})();