// 双端联调（headless Edge + 假摄像头/假麦克风）
// 用法：
//   1) 启动静态服务器： node tests/static-server.mjs 8123
//   2) 启动 headless Edge（带 --use-fake-ui-for-media-stream --use-fake-device-for-media-stream
//      --autoplay-policy=no-user-gesture-required --remote-debugging-port=9333 和一个临时 user-data-dir）
//   3) node tests/e2e.mjs [cdpPort=9333] [webPort=8123]
import { spawn } from 'node:child_process';

const CDP = Number(process.argv[2] || 9333);
const WEB = Number(process.argv[3] || 8123);
const ROOM = 'e2e' + Math.random().toString(36).slice(2, 10);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];

function check(name, ok, detail) {
  results.push({ name, ok: !!ok });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' — ' + detail : ''));
}

async function newTab(url) {
  const r = await fetch(`http://127.0.0.1:${CDP}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
  return await r.json();
}

class Page {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.id = 0;
    this.pending = new Map();
    this.events = [];
    this.logs = [];
  }
  async open() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((res, rej) => { this.ws.onopen = res; this.ws.onerror = rej; });
    this.ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const p = this.pending.get(m.id);
        this.pending.delete(m.id);
        if (m.error) p.rej(new Error(JSON.stringify(m.error))); else p.res(m.result);
      } else if (m.method) {
        this.events.push(m);
        if (m.method === 'Runtime.consoleAPICalled') {
          this.logs.push(m.params.type + ': ' + m.params.args.map((a) => a.value !== undefined ? a.value : (a.description || '')).join(' '));
        }
      }
    };
    await this.send('Runtime.enable');
    await this.send('Page.enable');
    await this.send('Log.enable');
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error('eval exception: ' + JSON.stringify(r.exceptionDetails).slice(0, 800));
    return r.result && r.result.value;
  }
  async waitFor(expr, timeoutMs = 20000, label = expr) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      try { const v = await this.eval(expr); if (v) return v; } catch (e) {}
      await sleep(300);
    }
    throw new Error('timeout waiting: ' + label);
  }
  errors() {
    const out = [];
    for (const e of this.events) {
      if (e.method === 'Runtime.exceptionThrown') {
        out.push('EXCEPTION ' + e.params.exceptionDetails.text + ' ' + (e.params.exceptionDetails.exception && e.params.exceptionDetails.exception.description || ''));
      } else if (e.method === 'Runtime.consoleAPICalled' && e.params.type === 'error') {
        const line = e.params.args.map((a) => a.value !== undefined ? a.value : (a.description || '')).join(' ');
        // PeerJS 在手机端短时间内离线重注册时会打一条 peer-unavailable 的 console.error，属预期内噪声
        if (/Could not connect to peer/.test(line)) continue;
        out.push('console.error ' + line);
      } else if (e.method === 'Log.entryAdded' && e.params.entry.level === 'error') {
        out.push('log ' + e.params.entry.text);
      }
    }
    return out;
  }
  close() { try { this.ws.close(); } catch (e) {} }
}

const camTab = await newTab(`http://127.0.0.1:${WEB}/cam.html?room=${ROOM}&seg=3`);
const viewerTab = await newTab(`http://127.0.0.1:${WEB}/index.html?room=${ROOM}`);
const cam = new Page(camTab.webSocketDebuggerUrl);
const viewer = new Page(viewerTab.webSocketDebuggerUrl);
await cam.open();
await viewer.open();

try {
  // 1. 摄像头端：先清掉这个 profile 里旧的 OPFS 录像，再点开启（假摄像头）
  await cam.waitFor(`!!window.__pcamCam`, 15000, 'cam page ready');
  await cam.eval(`(async () => { try { const root = await navigator.storage.getDirectory(); await root.removeEntry('recordings', { recursive: true }); } catch (e) {} return true; })()`);
  await cam.eval(`document.getElementById('startBtn').click()`);
  await cam.waitFor(`window.__pcamCam.running === true`, 15000, 'cam running');
  const camErr = await cam.eval(`document.getElementById('startErr').textContent`);
  check('cam started (getUserMedia ok)', true, camErr);
  await cam.waitFor(`window.__pcamCam.regState === 'online'`, 25000, 'cam online');
  const camStatus = await cam.eval(`document.getElementById('camStatus').textContent`);
  check('cam online status', /在线/.test(camStatus), camStatus + ' · room=' + ROOM);

  // 2. 观看端点击连接
  await viewer.eval(`document.getElementById('connectBtn').click()`);
  await viewer.waitFor(`window.__pcamViewer.connected === true`, 30000, 'viewer connected');
  await viewer.waitFor(`document.getElementById('remoteVideo').videoWidth > 0`, 12000, 'remote video frames');
  const vs = await viewer.eval(`(() => { const v = document.getElementById('remoteVideo'); return { w: v.videoWidth, h: v.videoHeight, rs: v.readyState, tracks: v.srcObject ? v.srcObject.getTracks().map(t => t.kind + ':' + t.readyState).join(',') : '' }; })()`);
  check('viewer receives video', vs.w > 0 && vs.h > 0, JSON.stringify(vs));
  const cap = await cam.eval(`(() => { const pv = document.getElementById('preview'); return { w: pv.videoWidth, h: pv.videoHeight, quality: window.__pcamCam.quality }; })()`);
  check('camera capture is 720p', cap.w >= 1280 && cap.h >= 720, JSON.stringify(cap));

  // 3. 摄像头端应已接听，且收到观看端的音频轨
  const cs = await cam.eval(`(() => { const s = window.__pcamCam; const e = [...s.calls.values()][0]; return { calls: s.calls.size, hasAudioEl: !!(e && e.audioEl), monitor: !!(e && e.monitor), status: document.getElementById('camStatus').textContent }; })()`);
  check('cam answered & got remote audio', cs.calls === 1 && cs.hasAudioEl, JSON.stringify(cs));
  await cam.waitFor(`(() => { const s = window.__pcamCam; const e = [...s.calls.values()][0]; const pc = e && e.call.peerConnection; const sender = pc && pc.getSenders().find(x => x.track && x.track.kind === 'video'); if (!sender) return false; const p = sender.getParameters(); return !!(p.encodings && p.encodings[0] && p.encodings[0].maxBitrate === 4000000 && p.degradationPreference === 'maintain-resolution'); })()`, 8000, 'sender tuned (4Mbps + maintain-resolution)');
  const tune = await cam.eval(`(() => { const s = window.__pcamCam; const e = [...s.calls.values()][0]; const pc = e && e.call.peerConnection; const sender = pc && pc.getSenders().find(x => x.track && x.track.kind === 'video'); const p = sender.getParameters(); return { maxBitrate: p.encodings[0].maxBitrate, maxFramerate: p.encodings[0].maxFramerate, deg: p.degradationPreference, hint: sender.track.contentHint }; })()`);
  check('sender tuned for quality', tune.maxBitrate === 4000000 && tune.deg === 'maintain-resolution' && tune.maxFramerate === 30, JSON.stringify(tune));

  // 4. 按住说话：按下 → micTrack.enabled = true；松开 → false
  await viewer.eval(`document.getElementById('pttBtn').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1 }))`);
  await sleep(300);
  const talkOn = await viewer.eval(`({ enabled: !!(window.__pcamViewer.micTrack && window.__pcamViewer.micTrack.enabled), btn: document.getElementById('pttBtn').textContent })`);
  check('PTT press → mic enabled', talkOn.enabled === true, JSON.stringify(talkOn));
  await viewer.eval(`document.getElementById('pttBtn').dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1 }))`);
  await sleep(300);
  const talkOff = await viewer.eval(`({ enabled: !!(window.__pcamViewer.micTrack && window.__pcamViewer.micTrack.enabled), btn: document.getElementById('pttBtn').textContent })`);
  check('PTT release → mic disabled', talkOff.enabled === false, JSON.stringify(talkOff));

  // 4b. 本地滚动录像：MediaRecorder 分段写 OPFS → 超上限删最旧
  await cam.waitFor(`window.__pcamCam.rec.supported === true`, 8000, 'local recording supported');
  const rec0 = await cam.eval(`({ mime: window.__pcamCam.rec.mime, segMs: window.__pcamCam.rec.segMs, state: window.__pcamCam.rec.recorder && window.__pcamCam.rec.recorder.state, badge: document.getElementById('recBadge').textContent })`);
  check('local recorder running', rec0.state === 'recording' && rec0.segMs === 3000, JSON.stringify(rec0));
  await cam.waitFor(`window.__pcamCam.rec.totalSaved >= 2`, 20000, '2 recording segments saved');
  const lowered = await cam.eval(`(() => { const R = window.__pcamCam.rec; R.capBytes = Math.max(8192, Math.floor(R.lastSize * 2.2)); return { lastSize: R.lastSize, cap: R.capBytes, used: R.used, count: R.count, totalSaved: R.totalSaved }; })()`);
  await cam.waitFor(`window.__pcamCam.rec.totalDeleted >= 1 && window.__pcamCam.rec.count >= 1 && window.__pcamCam.rec.used <= window.__pcamCam.rec.capBytes`, 15000, 'storage rotation after lowering cap');
  const rec1 = await cam.eval(`({ used: window.__pcamCam.rec.used, cap: window.__pcamCam.rec.capBytes, count: window.__pcamCam.rec.count, totalSaved: window.__pcamCam.rec.totalSaved, totalDeleted: window.__pcamCam.rec.totalDeleted })`);
  check('storage rotation deletes oldest over cap', rec1.used <= rec1.cap && rec1.totalDeleted >= 1 && rec1.count < rec1.totalSaved, JSON.stringify(lowered) + ' -> ' + JSON.stringify(rec1));

  // 4c. 观看端列表 → 下载 → 回放（录像每 3 秒还在滚，断言留出并发余量）
  await viewer.eval(`document.getElementById('recRefreshBtn').click()`);
  await viewer.waitFor(`window.__pcamViewer.recItems.length >= 1`, 12000, 'viewer rec list');
  const vList = await viewer.eval(`window.__pcamViewer.recItems`);
  check('viewer sees phone recordings', Array.isArray(vList) && vList.length >= 1 && vList.every((it) => /^rec-\d{8}-\d{6}-\d{3}\.(webm|mp4)$/.test(it.name) && it.size > 0), JSON.stringify(vList));
  const clicked = await viewer.eval(`(() => { const b = document.querySelector('#recList button[data-act="get"]'); if (!b) return null; const name = b.dataset.name; b.click(); return name; })()`);
  await viewer.waitFor(`window.__pcamViewer.playerOpen === true && !!window.__pcamViewer.lastDownload`, 25000, 'recording downloaded & player opened');
  const dlStats = await viewer.eval(`(() => { const s = window.__pcamViewer; const v = document.getElementById('playerVideo'); return { last: s.lastDownload, playerHidden: document.getElementById('player').hidden, mediaError: v.error ? v.error.code : 0 }; })()`);
  check('recording downloaded intact', !!clicked && dlStats.last && dlStats.last.name === clicked && dlStats.last.size === dlStats.last.expected && dlStats.last.size > 0 && dlStats.playerHidden === false, 'clicked=' + clicked + ' ' + JSON.stringify(dlStats));
  await viewer.waitFor(`document.getElementById('playerVideo').videoWidth > 0`, 10000, 'recorded video metadata loaded');
  const pw = await viewer.eval(`({ w: document.getElementById('playerVideo').videoWidth, h: document.getElementById('playerVideo').videoHeight })`);
  check('recorded video is playable', pw.w > 0 && pw.h > 0, JSON.stringify(pw));
  await viewer.eval(`document.getElementById('playerClose').click()`);

  // 5. 切换镜头指令（换轨时录像应无缝续段）
  const facing0 = await cam.eval(`window.__pcamCam.facing`);
  await viewer.eval(`document.getElementById('switchBtn').click()`);
  await sleep(2500);
  const facing1 = await cam.eval(`window.__pcamCam.facing`);
  check('switch-camera command', facing0 !== facing1, facing0 + ' -> ' + facing1);
  await cam.waitFor(`!!(window.__pcamCam.rec.recorder && window.__pcamCam.rec.recorder.state === 'recording')`, 8000, 'recording resumes after camera switch');
  check('recording resumes after camera switch', true);
  await sleep(1500);
  const vw2 = await viewer.eval(`document.getElementById('remoteVideo').videoWidth`);
  const conn2 = await viewer.eval(`window.__pcamViewer.connected`);
  check('video still flowing after camera switch', conn2 === true && vw2 > 0, 'w=' + vw2);

  // 6. 模拟摄像头端信令意外断掉 → 自动重建 → 观看端自动重连
  const oldCid = await viewer.eval(`window.__pcamViewer.call && window.__pcamViewer.call.connectionId`);
  await cam.eval(`window.__pcamCam.peer.destroy()`);
  await sleep(1000);
  await cam.waitFor(`window.__pcamCam.regState === 'online'`, 30000, 'cam re-online');
  check('cam auto re-registers after peer destroyed', true);
  await viewer.waitFor(`window.__pcamViewer.connected === true && !!window.__pcamViewer.call && window.__pcamViewer.call.open && window.__pcamViewer.call.connectionId !== ${JSON.stringify(oldCid)}`, 45000, 'viewer reconnected with a new call');
  await cam.waitFor(`window.__pcamCam.calls.size === 1`, 15000, 'cam has 1 new call');
  const cs2 = await cam.eval(`({ calls: window.__pcamCam.calls.size, status: document.getElementById('camStatus').textContent })`);
  check('viewer auto reconnects', cs2.calls === 1, JSON.stringify(cs2));
  const recEnd = await cam.eval(`({ active: !!(window.__pcamCam.rec.recorder && window.__pcamCam.rec.recorder.state === 'recording'), totalSaved: window.__pcamCam.rec.totalSaved, count: window.__pcamCam.rec.count, used: window.__pcamCam.rec.used, cap: window.__pcamCam.rec.capBytes })`);
  check('recording still active after reconnect', recEnd.active === true && recEnd.totalSaved >= 3 && recEnd.used <= recEnd.cap, JSON.stringify(recEnd));

  // 7. 观看端切画质 480p → 手机重新采集 854x480 并续录
  await viewer.eval(`(() => { const q = document.getElementById('qualitySelViewer'); q.value = '480'; q.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await cam.waitFor(`window.__pcamCam.quality === '480'`, 12000, 'quality switched to 480');
  await viewer.waitFor(`document.getElementById('remoteVideo').videoWidth === 854 && document.getElementById('remoteVideo').videoHeight === 480`, 12000, 'viewer sees 854x480');
  await cam.waitFor(`!!(window.__pcamCam.rec.recorder && window.__pcamCam.rec.recorder.state === 'recording')`, 8000, 'recording resumes after quality switch');
  const q2 = await viewer.eval(`({ w: document.getElementById('remoteVideo').videoWidth, h: document.getElementById('remoteVideo').videoHeight, q: window.__pcamCam ? '' : document.getElementById('qualitySelViewer').value })`);
  check('quality switch → 480p captured & streamed', q2.w === 854 && q2.h === 480, JSON.stringify(q2));

  // 7b. 单段超过上限：丢弃本段，不能删光历史录像
  const over0 = await cam.eval(`(async () => { const R = window.__pcamCam.rec; const names = []; for await (const e of R.dir.values()) if (/^rec-/.test(e.name)) names.push(e.name); return { saved: R.totalSaved, cap: R.capBytes, names: names.sort(), used: R.used }; })()`);
  await cam.eval(`(() => { const R = window.__pcamCam.rec; R._origCap = R.capBytes; R.capBytes = 1024; return true; })()`);
  await sleep(4800);
  const over1 = await cam.eval(`(async () => { const R = window.__pcamCam.rec; const names = []; for await (const e of R.dir.values()) if (/^rec-/.test(e.name)) names.push(e.name); return { saved: R.totalSaved, names: names.sort(), used: R.used, active: !!(R.recorder && R.recorder.state === 'recording') }; })()`);
  check('oversized segment dropped without deleting history', over0.names.length >= 1 && over1.saved === over0.saved && over1.names.join(',') === over0.names.join(',') && over1.active, JSON.stringify(over0) + ' -> ' + JSON.stringify(over1));
  await cam.eval(`(() => { const R = window.__pcamCam.rec; R.capBytes = R._origCap; delete R._origCap; return true; })()`);

  // 8. 录制中「清空」：旧分段不能复活、清空后录像继续、只出现清空后的新分段
  const beforeClear = await cam.eval(`(async () => { const R = window.__pcamCam.rec; const names = []; for await (const e of R.dir.values()) if (/^rec-/.test(e.name)) names.push(e.name); return { names: names.sort(), active: !!(R.recorder && R.recorder.state === 'recording') }; })()`);
  await viewer.eval(`(() => { window.confirm = () => true; document.getElementById('recClearBtn').click(); return true; })()`);
  await viewer.waitFor(`window.__pcamViewer.recItems.length === 0`, 10000, 'viewer rec list empty after clear-while-recording');
  await cam.waitFor(`window.__pcamCam.rec.count === 0 && window.__pcamCam.rec.used === 0`, 8000, 'cam storage cleared while recording');
  await cam.waitFor(`!!(window.__pcamCam.rec.recorder && window.__pcamCam.rec.recorder.state === 'recording')`, 8000, 'recording restarted after clear');
  const savedAfterClear = await cam.eval(`window.__pcamCam.rec.totalSaved`);
  await cam.waitFor(`window.__pcamCam.rec.totalSaved > ${savedAfterClear} && window.__pcamCam.rec.count >= 1`, 12000, 'new segment saved after clear');
  const afterClear = await cam.eval(`(async () => { const R = window.__pcamCam.rec; const names = []; for await (const e of R.dir.values()) if (/^rec-/.test(e.name)) names.push(e.name); return { names: names.sort(), count: R.count, used: R.used, cap: R.capBytes, active: !!(R.recorder && R.recorder.state === 'recording') }; })()`);
  const oldResurrected = beforeClear.names.filter((n) => afterClear.names.includes(n));
  check('clear while recording drops old segments & keeps recording', beforeClear.active && beforeClear.names.length >= 1 && afterClear.names.length >= 1 && oldResurrected.length === 0 && afterClear.active && afterClear.used <= afterClear.cap, JSON.stringify(beforeClear) + ' -> ' + JSON.stringify(afterClear));

  // 9. 观看端下载态：DataConnection 断开时清掉 S.dl，避免重连后永久卡在「正在下载另一个录像」
  await viewer.eval(`(() => { window.__pcamViewer.dl = { name: 'fake.webm', size: 100, mime: 'video/webm', chunks: [], received: 0 }; try { window.__pcamViewer.dataConn.close(); } catch (e) {} return true; })()`);
  await viewer.waitFor(`window.__pcamViewer.dl === null`, 6000, 'viewer stale download state cleared on data conn close');
  check('viewer download state resets on data conn close', true);

  const errs = [...cam.errors().map((s) => '[cam] ' + s), ...viewer.errors().map((s) => '[viewer] ' + s)];
  check('no page errors', errs.length === 0, errs.slice(0, 6).join(' | '));
} catch (e) {
  check('test aborted', false, e && e.message);
  console.log('--- cam logs ---'); console.log(cam.logs.slice(-25).join('\n'));
  console.log('--- viewer logs ---'); console.log(viewer.logs.slice(-25).join('\n'));
  console.log('--- errors ---'); console.log(cam.errors().join('\n'), viewer.errors().join('\n'));
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
cam.close(); viewer.close();
// 测试完一定关掉两端标签页（否则页面里的音视频会继续跑）
for (const t of [camTab, viewerTab]) {
  try { await fetch(`http://127.0.0.1:${CDP}/json/close/${t.id}`); } catch (e) {}
}
process.exit(failed ? 1 : 0);