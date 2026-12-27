/* 手机摄像头 · 公共工具（房间码 / PeerJS 配置） */
(function () {
  'use strict';

  // 房间码字母表：去掉容易看混的 0 o 1 i l
  const ROOM_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
  const ROOM_LEN = 12;
  const PEER_PREFIX = 'pcam-';

  // STUN：国内可直连的优先，外加 Google 的作备用（WebRTC 先试直连，不经服务器转发）
  const ICE_SERVERS = [
    { urls: 'stun:stun.miwifi.com:3478' },
    { urls: 'stun:stun.l.google.com:19302' },
  ];

  function randomRoom() {
    const buf = new Uint8Array(ROOM_LEN);
    crypto.getRandomValues(buf);
    let s = '';
    for (let i = 0; i < buf.length; i++) s += ROOM_ALPHABET[buf[i] % ROOM_ALPHABET.length];
    return s;
  }

  // 接受：裸房间码 / 带空格横线的码 / 完整观看链接（?room=xxx）
  function normalizeRoom(raw) {
    if (raw == null) return '';
    let s = String(raw).trim();
    if (!s) return '';
    if (/^https?:\/\//i.test(s) || s.indexOf('room=') >= 0) {
      try {
        const u = new URL(s, location.href);
        s = u.searchParams.get('room') || '';
      } catch (e) {
        return '';
      }
    }
    s = s.replace(/^#/, '').toLowerCase().replace(/[^a-z0-9]/g, '');
    if (s.length < 4 || s.length > 32) return '';
    return s;
  }

  function peerIdFor(room) {
    return PEER_PREFIX + room;
  }

  function viewerLink(room) {
    // APK 内置页面走本地虚拟源，观看端链接仍指向公开 GitHub Pages 观看端
    const localAssetOrigin = location.hostname === 'appassets.androidplatform.net';
    const u = new URL(localAssetOrigin ? 'https://hana-ame.github.io/phone-cam/index.html' : new URL('index.html', location.href).href);
    u.search = '?room=' + encodeURIComponent(room);
    return u.href;
  }

  function peerConfig() {
    return { iceServers: ICE_SERVERS, iceCandidatePoolSize: 2 };
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (e) { /* fall through */ }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch (e) {
      return false;
    }
  }

  function fmtBytes(n) {
    n = Number(n) || 0;
    if (n >= 1024 * 1024 * 1024) return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
    if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
    if (n >= 1024) return Math.round(n / 1024) + ' KB';
    return n + ' B';
  }

  // rec-20261227-234500-123.webm → "12-27 23:45:00.123 · webm"
  function fmtRecName(name) {
    const m = /^rec-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-(\d{3})\.(webm|mp4)$/.exec(String(name || ''));
    if (!m) return String(name || '');
    return m[2] + '-' + m[3] + ' ' + m[4] + ':' + m[5] + ':' + m[6] + '.' + m[7] + ' · ' + m[8];
  }

  const REC_NAME_RE = /^rec-\d{8}-\d{6}-\d{3}\.(webm|mp4)$/;

  window.PCAM = {
    ROOM_LEN, PEER_PREFIX, ICE_SERVERS, REC_NAME_RE,
    randomRoom, normalizeRoom, peerIdFor, viewerLink, peerConfig, copyText, fmtBytes, fmtRecName,
  };

  // PWA：缓存页面外壳（仅在 https 或 localhost 生效；APK 本地内置资源由 APK 自己更新，不注册 SW）
  if ('serviceWorker' in navigator && window.isSecureContext &&
      location.hostname !== 'appassets.androidplatform.net') {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    });
  }
})();