'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
let clipboard = null;
if (process.versions && process.versions.electron) {
  try {
    clipboard = require('electron').clipboard;
  } catch {}
}
const { generateQrSvg } = require('./qrcode');
const logger = require('./logger');

let server = null;
let currentPort = 47749;
let currentIp = '127.0.0.1';
let isRunning = false;
let servicesRef = null;
let broadcastCallback = null;
let broadcastThrottledCallback = null;
let notifyCallback = null;
let askIncomingCallback = null;
let showIncomingTextCallback = null;
let transferProgressCallback = null;

const sharedFilesToPhone = new Map();
let sharedTextToPhone = null;
const sharedTextsList = [];
const activeClients = new Map();
const uploadBatches = new Map(); // batchId -> { accepted, canceled, txId, peerLabel, totalCount, receivedCount, totalSize, receivedBytes, savedPaths, startedAt, displayName, deviceName, target, targetName, createdAt }
const activeUploads = new Map(); // txId -> { req, writeStream, savePath, batchId }
const activeDownloads = new Map(); // dlId -> { dlId, name, sent, total, speed, status, startedAt, updatedAt }

function notifyProgress(tx) {
  if (broadcastThrottledCallback) {
    try { broadcastThrottledCallback(); } catch {}
  } else if (broadcastCallback) {
    try { broadcastCallback(); } catch {}
  }
  if (transferProgressCallback && tx) {
    try { transferProgressCallback(tx); } catch {}
  }
}

function cleanupExpiredDownloads() {
  const now = Date.now();
  for (const [k, d] of activeDownloads.entries()) {
    if (now - (d.updatedAt || d.startedAt || 0) > 5 * 60 * 1000) {
      activeDownloads.delete(k);
    }
  }
}

function cancelTransfer(txId) {
  if (!txId) return false;
  const active = activeUploads.get(txId);
  let found = false;
  if (active) {
    found = true;
    active.canceled = true;
    if (active.batchId && uploadBatches.has(active.batchId)) {
      const b = uploadBatches.get(active.batchId);
      b.canceled = true;
      b.accepted = false;
    }
    try { if (active.req) active.req.destroy(); } catch {}
    try { if (active.writeStream) active.writeStream.destroy(); } catch {}
    try { if (active.savePath && fs.existsSync(active.savePath)) fs.unlinkSync(active.savePath); } catch {}
    activeUploads.delete(txId);
  }
  for (const [bid, b] of uploadBatches.entries()) {
    if (b.txId === txId) {
      found = true;
      b.canceled = true;
      b.accepted = false;
      uploadBatches.delete(bid);
    }
  }
  if (found && servicesRef && servicesRef.addWebShareTransfer) {
    const existing = servicesRef.getState && (servicesRef.getState().files.transfers || []).find(t => t.id === txId);
    const canceledTx = Object.assign({}, existing || { id: txId, dir: 'in', name: '文件', size: 0, done: 0 }, {
      status: 'canceled',
      speed: 0,
      at: Date.now()
    });
    servicesRef.addWebShareTransfer(canceledTx);
    if (broadcastCallback) broadcastCallback();
    if (transferProgressCallback) {
      try { transferProgressCallback(canceledTx); } catch {}
    }
  }
  return found;
}

// CRC32 查表（用于纯 Node.js 零依赖流式 ZIP 打包下载）
const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32Update(crc, buf) {
  let c = crc ^ 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(date) {
  const d = date || new Date();
  const year = Math.max(1980, d.getFullYear());
  const dosTime = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((d.getSeconds() >> 1) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f);
  return { dosTime, dosDate };
}

function cleanupExpiredBatches() {
  const now = Date.now();
  for (const [bid, b] of uploadBatches.entries()) {
    if (now - (b.createdAt || 0) > 30 * 60 * 1000) {
      uploadBatches.delete(bid);
    }
  }
}

async function streamZipFiles(res, items, zipFilename, onBytes) {
  const usedNames = new Set();
  const dedupeName = (name) => {
    let clean = sanitizeFilename(name);
    if (!usedNames.has(clean)) {
      usedNames.add(clean);
      return clean;
    }
    const ext = path.extname(clean);
    const base = path.basename(clean, ext);
    let idx = 1;
    while (usedNames.has(`${base} (${idx})${ext}`)) idx++;
    const finalName = `${base} (${idx})${ext}`;
    usedNames.add(finalName);
    return finalName;
  };

  res.writeHead(200, {
    'Content-Type': 'application/zip',
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(zipFilename)}`
  });

  const writeChunk = (buf) => new Promise((resolve, reject) => {
    if (res.destroyed) return reject(new Error('client disconnected'));
    const ok = res.write(buf);
    if (ok) resolve();
    else res.once('drain', resolve);
  });

  const entries = [];
  let offset = 0;

  for (const item of items) {
    if (!item.originalPath || !fs.existsSync(item.originalPath)) continue;
    let st;
    try { st = fs.statSync(item.originalPath); } catch { continue; }
    if (!st.isFile()) continue;

    const entryName = dedupeName(item.name || path.basename(item.originalPath));
    const nameBuf = Buffer.from(entryName, 'utf8');
    const { dosTime, dosDate } = dosDateTime(st.mtime);
    const localHeaderOffset = offset;

    // Local File Header (flags = 0x0808: bit 3 Data Descriptor + bit 11 UTF-8)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0808, 6);
    lfh.writeUInt16LE(0, 8); // STORE
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(0, 14); // crc32 in descriptor
    lfh.writeUInt32LE(0, 18); // compSize in descriptor
    lfh.writeUInt32LE(0, 22); // uncompSize in descriptor
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    await writeChunk(lfh);
    await writeChunk(nameBuf);
    offset += lfh.length + nameBuf.length;

    let crc = 0;
    let size = 0;
    await new Promise((resolve, reject) => {
      const rs = fs.createReadStream(item.originalPath);
      rs.on('data', (chunk) => {
        crc = crc32Update(crc, chunk);
        size += chunk.length;
        if (typeof onBytes === 'function') onBytes(chunk.length);
        if (!res.write(chunk)) {
          rs.pause();
          res.once('drain', () => rs.resume());
        }
      });
      rs.on('end', resolve);
      rs.on('error', reject);
    });
    offset += size;

    // Data Descriptor (16 bytes)
    const dd = Buffer.alloc(16);
    dd.writeUInt32LE(0x08074b50, 0);
    dd.writeUInt32LE(crc >>> 0, 4);
    dd.writeUInt32LE(size >>> 0, 8);
    dd.writeUInt32LE(size >>> 0, 12);
    await writeChunk(dd);
    offset += dd.length;

    entries.push({ nameBuf, dosTime, dosDate, crc: crc >>> 0, size: size >>> 0, localHeaderOffset });
  }

  const cdStart = offset;
  for (const e of entries) {
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4); // version made by
    cdh.writeUInt16LE(20, 6); // version needed
    cdh.writeUInt16LE(0x0808, 8);
    cdh.writeUInt16LE(0, 10); // STORE
    cdh.writeUInt16LE(e.dosTime, 12);
    cdh.writeUInt16LE(e.dosDate, 14);
    cdh.writeUInt32LE(e.crc, 16);
    cdh.writeUInt32LE(e.size, 20);
    cdh.writeUInt32LE(e.size, 24);
    cdh.writeUInt16LE(e.nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(e.localHeaderOffset >>> 0, 42);
    await writeChunk(cdh);
    await writeChunk(e.nameBuf);
    offset += cdh.length + e.nameBuf.length;
  }
  const cdSize = offset - cdStart;

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize >>> 0, 12);
  eocd.writeUInt32LE(cdStart >>> 0, 16);
  eocd.writeUInt16LE(0, 20);
  await writeChunk(eocd);
  res.end();
}

function recordClientActive(id, name, ip, ua) {
  if (!id) return;
  const now = Date.now();
  const existing = activeClients.get(id);
  const isNew = !existing || (now - existing.lastSeen > 12000);
  activeClients.set(id, {
    id,
    name: name || (existing ? existing.name : '手机'),
    ip: ip || (existing ? existing.ip : ''),
    ua: ua || (existing ? existing.ua : ''),
    lastSeen: now
  });
  if (isNew && broadcastCallback) {
    try { broadcastCallback(); } catch {}
  }
}

function getOnlineClients() {
  const now = Date.now();
  const list = [];
  for (const [id, c] of activeClients.entries()) {
    if (now - c.lastSeen < 10000) {
      list.push({
        id: c.id,
        name: c.name,
        ip: c.ip,
        label: `${c.name} (${c.ip})`
      });
    } else if (now - c.lastSeen > 60000) {
      activeClients.delete(id);
    }
  }
  return list;
}

function addSharedFiles(filePaths, target = 'all') {
  const online = getOnlineClients();
  let targetName = '所有已连手机';
  if (target && target !== 'all') {
    const found = online.find(c => c.id === target);
    if (found) targetName = found.name;
  }
  const added = [];
  for (const fp of filePaths || []) {
    try {
      if (fs.existsSync(fp)) {
        const st = fs.statSync(fp);
        if (st.isFile()) {
          const id = 'ws_out_f_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
          const name = path.basename(fp);
          const item = {
            id,
            fromId: 'pc',
            fromName: '电脑',
            target: target || 'all',
            targetName,
            name,
            originalPath: fp,
            size: st.size,
            sizeStr: formatBytes(st.size),
            at: Date.now()
          };
          sharedFilesToPhone.set(id, item);
          added.push(item);

          if (servicesRef && servicesRef.addWebShareTransfer) {
            servicesRef.addWebShareTransfer({
              id,
              dir: 'out',
              name,
              size: st.size,
              done: st.size,
              status: 'done',
              peer: (target === 'all' || !target) ? (online.length > 1 ? `全部手机(${online.length}台)` : '手机网页端') : targetName,
              path: fp,
              at: Date.now()
            });
          }
        }
      }
    } catch {}
  }
  if (broadcastCallback) broadcastCallback();
  return added;
}

function addSharedText(text, target = 'all') {
  const clean = String(text || '').trim();
  if (!clean) return null;
  const online = getOnlineClients();
  let targetName = '所有已连手机';
  if (target && target !== 'all') {
    const found = online.find(c => c.id === target);
    if (found) targetName = found.name;
  }
  const id = 'ws_out_t_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
  sharedTextToPhone = {
    id,
    fromId: 'pc',
    fromName: '电脑',
    target: target || 'all',
    targetName,
    text: clean,
    at: Date.now()
  };
  sharedTextsList.unshift(sharedTextToPhone);
  if (sharedTextsList.length > 30) sharedTextsList.pop();
  if (servicesRef && servicesRef.addWebShareTransfer) {
    servicesRef.addWebShareTransfer({
      id,
      dir: 'out',
      name: `文本 · ${clean.slice(0, 24)}${clean.length > 24 ? '…' : ''}`,
      size: Buffer.byteLength(clean, 'utf8'),
      done: Buffer.byteLength(clean, 'utf8'),
      status: 'done',
      peer: (target === 'all' || !target) ? (online.length > 1 ? `全部手机(${online.length}台)` : '手机网页端') : targetName,
      text: clean,
      at: Date.now()
    });
  }
  if (broadcastCallback) broadcastCallback();
  return sharedTextToPhone;
}

function isVirtualOrProxy(name, ip) {
  const lowerName = String(name || '').toLowerCase();
  // 1. 过滤 Clash / 代理软件特有的 Fake-IP 网段 (198.18.0.0/15)
  if (/^198\.(18|19)\./.test(ip)) return true;
  // 2. 过滤回环与无效地址
  if (/^127\.|^169\.254\./.test(ip)) return true;
  // 3. 过滤常见的虚拟网卡与代理软件网卡名称
  if (/meta|mihomo|clash|sing-?box|neko|surge|shadowrocket|vethernet|wsl|docker|vmware|virtualbox|tailscale|zerotier|loopback|tap|tun|wireguard/i.test(lowerName)) {
    return true;
  }
  return false;
}

function getAvailableInterfaces() {
  const interfaces = os.networkInterfaces();
  const list = [];
  for (const name of Object.keys(interfaces)) {
    for (const net of interfaces[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        const isVirt = isVirtualOrProxy(name, net.address);
        let score = 0;
        if (!isVirt) {
          const isWifi = /wlan|wi-?fi|wireless|无线/i.test(name);
          const isEth = /eth|以太网|ethernet|en\d/i.test(name);
          const typeBonus = isWifi ? 30 : (isEth ? 20 : 10);

          if (net.address.startsWith('192.168.')) score = 100 + typeBonus;
          else if (/^172\.20\.10\./.test(net.address)) score = 95 + typeBonus; // iPhone 热点网段
          else if (net.address.startsWith('10.')) score = 80 + typeBonus;
          else if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(net.address)) score = 60 + typeBonus;
          else score = 40 + typeBonus;
        }
        list.push({
          name,
          ip: net.address,
          isVirtual: isVirt,
          score,
          label: `${name} (${net.address})${isVirt ? ' (虚拟网卡)' : ''}`
        });
      }
    }
  }
  list.sort((a, b) => b.score - a.score);
  if (list.length > 0 && list[0].score > 0) {
    list[0].label += ' [推荐]';
    list[0].isRecommended = true;
  }
  return list;
}

function getLocalIp() {
  const list = getAvailableInterfaces();
  const valid = list.find(i => !i.isVirtual && i.score > 0);
  if (valid) return valid.ip;
  if (list.length > 0) return list[0].ip;
  return '127.0.0.1';
}

function getReceiveDir() {
  if (servicesRef && servicesRef.cfg && servicesRef.cfg.ui && servicesRef.cfg.ui.receiveDir) {
    return servicesRef.cfg.ui.receiveDir;
  }
  const base = path.join(os.homedir(), 'Desktop');
  return path.join(base, 'SwitchScreen', 'clipboard', 'received');
}

function sanitizeFilename(name) {
  let clean = path.basename(String(name || 'file')).replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').trim();
  return clean || 'file_' + Date.now();
}

function uniquePath(dir, filename) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  let target = path.join(dir, filename);
  if (!fs.existsSync(target)) return target;
  const ext = path.extname(filename);
  const base = path.basename(filename, ext);
  let i = 1;
  while (fs.existsSync(path.join(dir, `${base} (${i})${ext}`))) {
    i++;
  }
  return path.join(dir, `${base} (${i})${ext}`);
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let val = bytes;
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024;
    i++;
  }
  return `${val.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

let cachedWebHtmlTemplate = '';

function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildWebHtml(pcName) {
  if (!cachedWebHtmlTemplate) {
    const templatePath = path.join(__dirname, 'web-share-template.html');
    try {
      cachedWebHtmlTemplate = fs.readFileSync(templatePath, 'utf8');
    } catch (e) {
      console.error('[WEB-SHARE] Failed to read web-share-template.html:', e.message);
    }
  }
  const cleanName = escapeHtml(pcName || '我的电脑');
  return (cachedWebHtmlTemplate || '').replace(/\{\{PC_NAME\}\}/g, cleanName);
}

function handleRequest(req, res) {
  const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = urlObj.pathname;

  // CORS 支持
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // 赞赏码静态图片
  if (req.method === 'GET' && (pathname === '/assets/sponsor_qr.jpg' || pathname === '/sponsor_qr.jpg')) {
    const qrPath = path.join(__dirname, 'renderer', 'assets', 'sponsor_qr.jpg');
    if (fs.existsSync(qrPath)) {
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400' });
      fs.createReadStream(qrPath).pipe(res);
      return;
    }
  }

  // 1. Web 页面
  if (req.method === 'GET' && pathname === '/') {
    const pcName = (servicesRef && servicesRef.cfg && servicesRef.cfg.ui && servicesRef.cfg.ui.displayName) || os.hostname();
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(buildWebHtml(pcName));
    return;
  }

  // 2. 手机轮询电脑发来的内容（文字 + 文件）
  if (req.method === 'GET' && pathname === '/api/poll') {
    const rawIp = req.socket.remoteAddress || '';
    const ip = rawIp.replace(/^.*:/, '') || '127.0.0.1';
    const cid = urlObj.searchParams.get('cid') || ('ip_' + ip);
    const name = urlObj.searchParams.get('name') || '手机';
    const ua = req.headers['user-agent'] || '';

    recordClientActive(cid, name, ip, ua);
    const onlineClients = getOnlineClients();

    let textForClient = null;
    if (sharedTextToPhone) {
      const isNotFromSelf = sharedTextToPhone.fromId !== cid;
      const isTargeted = !sharedTextToPhone.target || sharedTextToPhone.target === 'all' || sharedTextToPhone.target === cid;
      if (isNotFromSelf && isTargeted) {
        textForClient = sharedTextToPhone;
      }
    }

    const textsForClient = sharedTextsList.filter(t => {
      const isNotFromSelf = t.fromId !== cid;
      const isTargeted = !t.target || t.target === 'all' || t.target === cid;
      return isNotFromSelf && isTargeted;
    });

    const filesForClient = Array.from(sharedFilesToPhone.values()).filter(f => {
      const isNotFromSelf = f.fromId !== cid;
      const isTargeted = !f.target || f.target === 'all' || f.target === cid;
      return isNotFromSelf && isTargeted;
    });

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      text: textForClient,
      texts: textsForClient,
      files: filesForClient,
      clients: onlineClients
    }));
    return;
  }

  // 3a. 批量上传预确认（选择多个文件时只弹一次确认框，点击一次「全部接收」后整批直接接收）
  if (req.method === 'POST' && pathname === '/api/upload-offer') {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', async () => {
      try {
        cleanupExpiredBatches();
        const data = JSON.parse(body || '{}');
        const rawIp = req.socket.remoteAddress || '';
        const ip = rawIp.replace(/^.*:/, '') || '127.0.0.1';
        const cid = data.cid || ('ip_' + ip);
        const deviceName = data.deviceName || '手机';
        const target = data.target || 'all';
        const targetName = data.targetName || '';
        const files = Array.isArray(data.files) ? data.files : [];
        const batchId = String(data.batchId || ('b_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6)));

        recordClientActive(cid, deviceName, ip);

        if (!files.length) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, accepted: false, error: '未选择文件' }));
          return;
        }

        const count = files.length;
        const totalSize = Number(data.totalSize) || files.reduce((sum, f) => sum + (Number(f && f.size) || 0), 0);
        const firstName = sanitizeFilename((files[0] && files[0].name) || '文件');
        const displayName = count === 1 ? firstName : `${firstName} 等 ${count} 项`;
        const autoAccept = !!(servicesRef && servicesRef.cfg && servicesRef.cfg.ui && servicesRef.cfg.ui.autoAccept);

        let accepted = true;
        if (autoAccept) {
          if (askIncomingCallback) {
            askIncomingCallback({ name: displayName, from: deviceName, total: totalSize, count }, true);
          } else if (notifyCallback) {
            notifyCallback(`收到来自 ${deviceName} 的文件`, `${displayName} (${formatBytes(totalSize)})`);
          }
        } else if (askIncomingCallback) {
          accepted = await askIncomingCallback({ name: displayName, from: deviceName, total: totalSize, count }, false);
        }

        let peerLabel = `${deviceName} (${ip})`;
        if (target === 'all') {
          peerLabel = `${deviceName} (互传全部)`;
        } else if (target !== 'pc' && targetName) {
          peerLabel = `${deviceName} ➔ ${targetName.replace(/^📱\s*/, '')}`;
        }

        const txId = 'ws_in_b_' + batchId;
        const startedAt = Date.now();
        uploadBatches.set(batchId, {
          accepted: !!accepted,
          canceled: false,
          txId,
          peerLabel,
          totalCount: count,
          receivedCount: 0,
          totalSize,
          receivedBytes: 0,
          savedPaths: [],
          startedAt,
          displayName,
          deviceName,
          target,
          targetName,
          createdAt: startedAt
        });

        if (accepted) {
          const initTx = {
            id: txId,
            dir: 'in',
            name: displayName,
            size: totalSize,
            done: 0,
            speed: 0,
            status: 'receiving',
            peer: peerLabel,
            count,
            path: '',
            at: startedAt
          };
          if (servicesRef && servicesRef.addWebShareTransfer) {
            servicesRef.addWebShareTransfer(initTx);
          }
          if (broadcastCallback) broadcastCallback();
          if (transferProgressCallback) {
            try { transferProgressCallback(initTx); } catch {}
          }
        } else {
          if (servicesRef && servicesRef.addWebShareTransfer) {
            servicesRef.addWebShareTransfer({
              id: 'ws_in_f_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
              dir: 'in',
              name: displayName,
              size: totalSize,
              done: 0,
              status: 'rejected',
              peer: peerLabel,
              count,
              path: '',
              at: Date.now()
            });
          }
          if (servicesRef && servicesRef.pushStatus) {
            servicesRef.pushStatus(`已取消来自【${deviceName}】的 ${displayName}`, 'info');
          }
          if (broadcastCallback) broadcastCallback();
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, accepted: !!accepted, batchId }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, accepted: false, error: err.message }));
      }
    });
    return;
  }

  // 3. 文件上传（手机发送到电脑 / 手机间互传）
  if (req.method === 'POST' && pathname === '/api/upload') {
    const rawName = urlObj.searchParams.get('name') || 'upload_' + Date.now();
    const filename = sanitizeFilename(rawName);
    const rawIp = req.socket.remoteAddress || '';
    const ip = rawIp.replace(/^.*:/, '') || '127.0.0.1';
    const cid = urlObj.searchParams.get('cid') || ('ip_' + ip);
    const deviceName = urlObj.searchParams.get('deviceName') || '手机';
    const target = urlObj.searchParams.get('target') || 'all';
    const targetName = urlObj.searchParams.get('targetName') || '';
    const batchId = urlObj.searchParams.get('batchId') || '';
    const batch = batchId ? uploadBatches.get(batchId) : null;

    recordClientActive(cid, deviceName, ip);

    // 如果所属批次已被电脑端拒绝或取消，直接丢弃请求体并告知拒绝
    if (batch && (batch.accepted === false || batch.canceled)) {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: '电脑端已取消/拒绝接收' }));
      });
      return;
    }

    let peerLabel = `${deviceName} (${ip})`;
    if (target === 'all') {
      peerLabel = `${deviceName} (互传全部)`;
    } else if (target !== 'pc' && targetName) {
      peerLabel = `${deviceName} ➔ ${targetName.replace(/^📱\s*/, '')}`;
    }

    const preApproved = !!(batch && batch.accepted === true);
    const autoAccept = !!(servicesRef && servicesRef.cfg && servicesRef.cfg.ui && servicesRef.cfg.ui.autoAccept);
    const recvDir = getReceiveDir();
    // 未开启免确认且未经批次预确认时，先保存为 .pending 临时文件，避免未同意接收就直接出现在目录中
    const tempName = (autoAccept || preApproved) ? filename : (filename + '.' + Date.now() + '.pending');
    const savePath = uniquePath(recvDir, tempName);
    const expectedFileSize = Number(req.headers['content-length']) || 0;
    const txId = preApproved ? batch.txId : ('ws_in_f_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6));
    const uploadStartedAt = preApproved ? (batch.startedAt || Date.now()) : Date.now();
    const totalExpected = preApproved ? Math.max(batch.totalSize || 0, expectedFileSize) : expectedFileSize;

    const writeStream = fs.createWriteStream(savePath);
    const uploadCtx = { req, writeStream, savePath, batchId, txId, canceled: false };
    activeUploads.set(txId, uploadCtx);

    let fileReceived = 0;
    let lastProgressAt = 0;
    const txDisplayName = preApproved ? batch.displayName : filename;
    const txCount = preApproved ? batch.totalCount : 1;

    // 实时接收进度：收到数据流后每 120ms 刷新一次电脑端进度条与速率
    if (preApproved || autoAccept) {
      const emitUploadProgress = (force) => {
        if (uploadCtx.canceled) return;
        const now = Date.now();
        if (!force && now - lastProgressAt < 120) return;
        lastProgressAt = now;
        const doneBytes = preApproved ? (batch.receivedBytes || 0) : fileReceived;
        const elapsedSec = Math.max(0.05, (now - uploadStartedAt) / 1000);
        const speed = Math.round(doneBytes / elapsedSec);
        const sizeVal = Math.max(totalExpected, doneBytes);
        const tx = {
          id: txId,
          dir: 'in',
          name: txDisplayName,
          size: sizeVal,
          done: doneBytes,
          speed,
          status: 'receiving',
          peer: peerLabel,
          count: txCount,
          path: '',
          at: uploadStartedAt
        };
        if (servicesRef && servicesRef.addWebShareTransfer) {
          servicesRef.addWebShareTransfer(tx);
        }
        notifyProgress(tx);
      };

      emitUploadProgress(true);
      req.on('data', (chunk) => {
        fileReceived += chunk.length;
        if (preApproved) {
          batch.receivedBytes = (batch.receivedBytes || 0) + chunk.length;
        }
        emitUploadProgress(false);
      });
    }

    req.pipe(writeStream);

    writeStream.on('finish', async () => {
      activeUploads.delete(txId);
      if (uploadCtx.canceled || (batch && batch.canceled)) {
        try { if (fs.existsSync(savePath)) fs.unlinkSync(savePath); } catch {}
        if (!res.headersSent) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: '电脑端已取消接收' }));
        }
        return;
      }

      let fileSize = 0;
      try { fileSize = fs.statSync(savePath).size; } catch {}
      logger.info('WEB-SHARE', `Received file stream from ${deviceName}: ${filename} (${fileSize} bytes, target: ${target}${batchId ? `, batch: ${batchId}` : ''})`);

      let finalPath = savePath;
      let finalName = filename;
      let accepted = true;

      if (preApproved) {
        finalName = path.basename(savePath);
        batch.receivedCount = (batch.receivedCount || 0) + 1;
        batch.savedPaths = batch.savedPaths || [];
        batch.savedPaths.push(finalPath);
      } else if (autoAccept) {
        finalName = path.basename(savePath);
        if (askIncomingCallback) {
          askIncomingCallback({ name: finalName, from: deviceName, total: fileSize, count: 1 }, true);
        } else if (notifyCallback) {
          notifyCallback(`收到来自 ${deviceName} 的文件`, `${finalName} (${formatBytes(fileSize)})`);
        }
      } else {
        if (askIncomingCallback) {
          accepted = await askIncomingCallback({ name: filename, from: deviceName, total: fileSize, count: 1 }, false);
        }
        if (accepted) {
          finalPath = uniquePath(recvDir, filename);
          try {
            fs.renameSync(savePath, finalPath);
            finalName = path.basename(finalPath);
          } catch (e) {
            finalPath = savePath;
            finalName = path.basename(savePath);
          }
        } else {
          try { fs.unlinkSync(savePath); } catch {}
        }
      }

      if (accepted) {
        if (target !== 'pc') {
          const shareId = 'ws_p2p_f_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
          sharedFilesToPhone.set(shareId, {
            id: shareId,
            name: finalName,
            originalPath: finalPath,
            size: fileSize,
            sizeStr: formatBytes(fileSize),
            target: target || 'all',
            targetName: targetName,
            fromId: cid,
            fromName: deviceName,
            at: Date.now()
          });
        }

        const isBatchComplete = !preApproved || batch.receivedCount >= batch.totalCount;
        const doneBytes = preApproved ? Math.max(batch.receivedBytes || 0, isBatchComplete ? (batch.totalSize || 0) : 0) : fileSize;
        const finalTotalSize = preApproved ? Math.max(batch.totalSize || 0, doneBytes) : fileSize;
        const elapsedSec = Math.max(0.05, (Date.now() - uploadStartedAt) / 1000);
        const speed = Math.round(doneBytes / elapsedSec);

        const updatedTx = {
          id: txId,
          dir: 'in',
          name: preApproved ? batch.displayName : finalName,
          size: finalTotalSize,
          done: isBatchComplete ? finalTotalSize : doneBytes,
          speed: isBatchComplete ? 0 : speed,
          status: isBatchComplete ? 'done' : 'receiving',
          peer: peerLabel,
          count: preApproved ? batch.totalCount : 1,
          path: preApproved ? (batch.savedPaths[0] || finalPath) : finalPath,
          saved: preApproved ? batch.savedPaths.slice() : [finalPath],
          at: uploadStartedAt
        };

        if (servicesRef && servicesRef.addWebShareTransfer) {
          servicesRef.addWebShareTransfer(updatedTx);
        }

        if (servicesRef && servicesRef.pushStatus) {
          if (preApproved && batch.totalCount > 1) {
            if (isBatchComplete) {
              servicesRef.pushStatus(`来自【${deviceName}】的全部 ${batch.totalCount} 个文件已送达`, 'ok');
              uploadBatches.delete(batchId);
            } else {
              servicesRef.pushStatus(`来自【${deviceName}】的文件 (${batch.receivedCount}/${batch.totalCount}) 已送达：${finalName}`, 'ok');
            }
          } else {
            servicesRef.pushStatus(`来自【${deviceName}】的文件已送达：${finalName}`, 'ok');
            if (preApproved) uploadBatches.delete(batchId);
          }
        }

        if (broadcastCallback) broadcastCallback();
        if (transferProgressCallback) {
          try { transferProgressCallback(updatedTx); } catch {}
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, name: finalName }));
      } else {
        if (servicesRef && servicesRef.addWebShareTransfer) {
          servicesRef.addWebShareTransfer({
            id: txId,
            dir: 'in',
            name: filename,
            size: fileSize,
            done: 0,
            status: 'rejected',
            peer: peerLabel,
            path: '',
            at: Date.now()
          });
        }

        if (servicesRef && servicesRef.pushStatus) {
          servicesRef.pushStatus(`已取消来自【${deviceName}】的文件：${filename}`, 'info');
        }

        if (broadcastCallback) broadcastCallback();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: '电脑端已取消/拒绝接收' }));
      }
    });

    writeStream.on('error', (err) => {
      activeUploads.delete(txId);
      if (uploadCtx.canceled) return;
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    });
    return;
  }

  // 4. 文本发送（手机发送到电脑 / 手机间互传）
  if (req.method === 'POST' && pathname === '/api/text') {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', async () => {
      try {
        const data = JSON.parse(body || '{}');
        const text = String(data.text || '').trim();
        const rawIp = req.socket.remoteAddress || '';
        const ip = rawIp.replace(/^.*:/, '') || '127.0.0.1';
        const cid = data.cid || ('ip_' + ip);
        const deviceName = data.deviceName || '手机';
        const target = data.target || 'all';
        const targetName = data.targetName || '';
        recordClientActive(cid, deviceName, ip);

        if (text) {
          const autoAccept = !!(servicesRef && servicesRef.cfg && servicesRef.cfg.ui && servicesRef.cfg.ui.autoAccept);
          const textPreview = text.length > 24 ? text.slice(0, 24) + '…' : text;

          let peerLabel = `${deviceName} (${ip})`;
          if (target === 'all') {
            peerLabel = `${deviceName} (互传全部)`;
          } else if (target !== 'pc' && targetName) {
            peerLabel = `${deviceName} ➔ ${targetName.replace(/^📱\s*/, '')}`;
          }

          let accepted = true;
          if (autoAccept) {
            if (showIncomingTextCallback) {
              await showIncomingTextCallback({ text, from: deviceName });
            } else {
              if (clipboard) {
                try { clipboard.writeText(text); } catch {}
              }
              if (servicesRef && servicesRef.pushStatus) {
                servicesRef.pushStatus(`已收到【${deviceName}】发送的文字并拷贝到剪贴板`, 'ok');
              }
              if (notifyCallback) {
                notifyCallback(`收到来自 ${deviceName} 的文字`, text.slice(0, 60));
              }
            }
          } else {
            if (showIncomingTextCallback) {
              accepted = await showIncomingTextCallback({ text, from: deviceName });
            }
          }

          if (accepted) {
            if (target !== 'pc') {
              sharedTextToPhone = {
                id: 'ws_p2p_t_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
                text: text,
                target: target || 'all',
                targetName: targetName,
                fromId: cid,
                fromName: deviceName,
                at: Date.now()
              };
              sharedTextsList.unshift(sharedTextToPhone);
              if (sharedTextsList.length > 30) sharedTextsList.pop();
            }

            if (servicesRef && servicesRef.addWebShareTransfer) {
              servicesRef.addWebShareTransfer({
                id: 'ws_in_t_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
                dir: 'in',
                name: `文本 · ${textPreview}`,
                size: Buffer.byteLength(text, 'utf8'),
                done: Buffer.byteLength(text, 'utf8'),
                status: 'done',
                peer: peerLabel,
                text,
                at: Date.now()
              });
            }

            if (broadcastCallback) broadcastCallback();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
          } else {
            if (servicesRef && servicesRef.addWebShareTransfer) {
              servicesRef.addWebShareTransfer({
                id: 'ws_in_t_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
                dir: 'in',
                name: `文本 · ${textPreview}`,
                size: Buffer.byteLength(text, 'utf8'),
                done: 0,
                status: 'rejected',
                peer: peerLabel,
                text,
                at: Date.now()
              });
            }

            if (broadcastCallback) broadcastCallback();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: '电脑端已取消/拒绝接收' }));
          }
          return;
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    });
    return;
  }

  // 5a. 查询服务端流式下载实时进度（超大文件/打包下载走原生下载时，手机网页据此实时刷新进度条）
  if (req.method === 'GET' && pathname === '/api/download-progress') {
    const dlId = urlObj.searchParams.get('dlId') || '';
    const info = dlId ? activeDownloads.get(dlId) : null;
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    if (!info) {
      res.end(JSON.stringify({ ok: true, found: false }));
    } else {
      const percent = info.total > 0 ? Math.min(100, Math.round((info.sent / info.total) * 100)) : (info.status === 'done' ? 100 : 0);
      res.end(JSON.stringify({
        ok: true,
        found: true,
        sent: info.sent,
        total: info.total,
        percent,
        speed: info.speed || 0,
        status: info.status || 'sending',
        name: info.name || ''
      }));
    }
    return;
  }

  // 5b. 批量打包下载（将多个已共享文件打包为无损 ZIP 一次性下载）
  if (req.method === 'GET' && pathname === '/api/download-batch') {
    cleanupExpiredDownloads();
    const rawIds = urlObj.searchParams.get('ids') || '';
    const dlId = urlObj.searchParams.get('dlId') || ('dl_b_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6));
    const ids = rawIds.split(',').map((s) => s.trim()).filter(Boolean);
    const items = [];
    for (const id of ids) {
      if (sharedFilesToPhone.has(id)) {
        const it = sharedFilesToPhone.get(id);
        if (it && it.originalPath && fs.existsSync(it.originalPath)) {
          items.push(it);
        }
      }
    }
    if (!items.length) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('未找到可下载的文件');
      return;
    }
    const zipName = `SwitchScreen_${items.length}个文件.zip`;
    const totalBytes = items.reduce((s, it) => s + (Number(it.size) || 0), 0);
    const startedAt = Date.now();
    const txId = 'ws_dl_b_' + dlId;
    const dlInfo = { dlId, name: zipName, sent: 0, total: totalBytes, speed: 0, status: 'sending', startedAt, updatedAt: startedAt };
    activeDownloads.set(dlId, dlInfo);

    let lastPushAt = 0;
    const pushDlState = (force, finalStatus) => {
      const now = Date.now();
      if (!force && now - lastPushAt < 120) return;
      lastPushAt = now;
      const elapsedSec = Math.max(0.05, (now - startedAt) / 1000);
      dlInfo.speed = finalStatus === 'done' ? 0 : Math.round(dlInfo.sent / elapsedSec);
      dlInfo.status = finalStatus || 'sending';
      dlInfo.updatedAt = now;
      if (totalBytes >= 1024 * 1024 && servicesRef && servicesRef.addWebShareTransfer) {
        const tx = {
          id: txId,
          dir: 'out',
          name: zipName,
          size: Math.max(totalBytes, dlInfo.sent),
          done: finalStatus === 'done' ? Math.max(totalBytes, dlInfo.sent) : dlInfo.sent,
          speed: dlInfo.speed,
          status: dlInfo.status,
          peer: '手机网页端',
          path: items[0].originalPath,
          at: startedAt
        };
        servicesRef.addWebShareTransfer(tx);
        notifyProgress(tx);
      }
    };

    pushDlState(true, 'sending');
    streamZipFiles(res, items, zipName, (n) => {
      dlInfo.sent += n;
      pushDlState(false, 'sending');
    }).then(() => {
      dlInfo.sent = Math.max(dlInfo.sent, totalBytes);
      pushDlState(true, 'done');
    }).catch((err) => {
      pushDlState(true, 'failed');
      logger.warn('WEB-SHARE', `Batch zip stream error: ${err.message}`);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('打包下载失败: ' + err.message);
      } else {
        try { res.end(); } catch {}
      }
    });
    return;
  }

  // 5. 电脑发送给手机的文件下载
  if (req.method === 'GET' && pathname === '/api/download') {
    cleanupExpiredDownloads();
    const id = urlObj.searchParams.get('id');
    const dlId = urlObj.searchParams.get('dlId') || '';
    let filePath = '';
    let filename = '';
    let fileSize = 0;

    if (id && sharedFilesToPhone.has(id)) {
      const item = sharedFilesToPhone.get(id);
      filePath = item.originalPath;
      filename = item.name;
      fileSize = item.size;
    } else {
      const rawName = urlObj.searchParams.get('name') || '';
      filename = path.basename(rawName);
      const recvDir = getReceiveDir();
      filePath = path.join(recvDir, filename);
      try { fileSize = fs.statSync(filePath).size; } catch {}
    }

    if (!filePath || !fs.existsSync(filePath)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('文件不存在或已被移除');
      return;
    }

    const isInline = urlObj.searchParams.get('inline') === '1';
    const ext = path.extname(filename).toLowerCase().replace('.', '');
    const mimeMap = {
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      png: 'image/png',
      gif: 'image/gif',
      webp: 'image/webp',
      svg: 'image/svg+xml',
      heic: 'image/heic',
      mp4: 'video/mp4',
      mov: 'video/quicktime',
      webm: 'video/webm',
      mp3: 'audio/mpeg',
      pdf: 'application/pdf',
      txt: 'text/plain; charset=utf-8'
    };
    const contentType = mimeMap[ext] || 'application/octet-stream';
    const dispType = isInline ? 'inline' : 'attachment';

    try {
      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': fileSize,
        'Content-Disposition': `${dispType}; filename*=UTF-8''${encodeURIComponent(filename)}`
      });
      const rs = fs.createReadStream(filePath);
      const startedAt = Date.now();
      const trackKey = dlId || (id && !isInline ? ('dl_' + id) : '');
      const dlInfo = trackKey ? { dlId: trackKey, name: filename, sent: 0, total: fileSize, speed: 0, status: 'sending', startedAt, updatedAt: startedAt } : null;
      if (dlInfo) activeDownloads.set(trackKey, dlInfo);

      const pcTxId = (!isInline && id && sharedFilesToPhone.has(id)) ? id : '';
      let lastPushAt = 0;
      const pushFileDl = (force, finalStatus) => {
        const now = Date.now();
        if (!force && now - lastPushAt < 120) return;
        lastPushAt = now;
        const sentBytes = dlInfo ? dlInfo.sent : 0;
        const elapsedSec = Math.max(0.05, (now - startedAt) / 1000);
        const speed = finalStatus === 'done' ? 0 : Math.round(sentBytes / elapsedSec);
        if (dlInfo) {
          dlInfo.speed = speed;
          dlInfo.status = finalStatus || 'sending';
          dlInfo.updatedAt = now;
        }
        if (pcTxId && fileSize >= 512 * 1024 && servicesRef && servicesRef.addWebShareTransfer) {
          const tx = {
            id: pcTxId,
            dir: 'out',
            name: filename,
            size: fileSize,
            done: finalStatus === 'done' ? fileSize : sentBytes,
            speed,
            status: finalStatus || 'sending',
            peer: '手机网页端',
            path: filePath,
            at: startedAt
          };
          servicesRef.addWebShareTransfer(tx);
          notifyProgress(tx);
        }
      };

      if (dlInfo || pcTxId) {
        pushFileDl(true, 'sending');
        rs.on('data', (chunk) => {
          if (dlInfo) dlInfo.sent += chunk.length;
          pushFileDl(false, 'sending');
        });
        rs.on('end', () => {
          if (dlInfo) dlInfo.sent = fileSize;
          pushFileDl(true, 'done');
        });
        res.on('close', () => {
          if (dlInfo && dlInfo.status === 'sending' && dlInfo.sent < fileSize) {
            pushFileDl(true, 'canceled');
          }
        });
      }

      rs.pipe(res);
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('下载出错: ' + e.message);
    }
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not Found');
}

function startServer(port = 47749) {
  return new Promise((resolve) => {
    if (server) {
      try { server.close(); } catch {}
      server = null;
    }

    currentIp = userChosenIp || getLocalIp();
    currentPort = port;

    server = http.createServer(handleRequest);

    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE' && currentPort < 47760) {
        logger.warn('WEB-SHARE', `Port ${currentPort} in use, trying ${currentPort + 1}`);
        resolve(startServer(currentPort + 1));
      } else {
        logger.error('WEB-SHARE', `Server error: ${err.message}`);
        isRunning = false;
        if (broadcastCallback) broadcastCallback();
        resolve(false);
      }
    });

    server.listen(currentPort, '0.0.0.0', () => {
      isRunning = true;
      logger.info('WEB-SHARE', `Web share server running at http://${currentIp}:${currentPort}`);
      if (broadcastCallback) broadcastCallback();
      resolve(true);
    });
  });
}

function stopServer() {
  if (server) {
    try { server.close(); } catch {}
    server = null;
  }
  isRunning = false;
  logger.info('WEB-SHARE', 'Web share server stopped');
  if (broadcastCallback) broadcastCallback();
}

let userChosenIp = '';

function setChosenIp(ip) {
  userChosenIp = ip;
  if (broadcastCallback) broadcastCallback();
}

function getShareInfo() {
  const ifaces = getAvailableInterfaces();
  const recommended = ifaces.find(i => !i.isVirtual && i.score > 0) || ifaces[0];
  const recommendedIp = recommended ? recommended.ip : '127.0.0.1';

  // 优先用用户手动选定的有效 IP，否则默认选中推荐的第一名物理网卡 IP
  if (userChosenIp && ifaces.some(i => i.ip === userChosenIp)) {
    currentIp = userChosenIp;
  } else {
    currentIp = recommendedIp;
  }
  const url = `http://${currentIp}:${currentPort}`;
  const localUrl = `http://127.0.0.1:${currentPort}`;
  let qrSvg = '';
  if (isRunning) {
    try {
      qrSvg = generateQrSvg(url, 2, '#1a1f2c', '#ffffff');
    } catch (e) {
      logger.warn('WEB-SHARE', `Failed to generate QR SVG: ${e.message}`);
    }
  }
  const onlineClients = getOnlineClients();
  return {
    enabled: isRunning,
    port: currentPort,
    ip: currentIp,
    recommendedIp,
    url: isRunning ? url : '',
    localUrl: isRunning ? localUrl : '',
    interfaces: ifaces,
    qrSvg,
    clients: onlineClients,
    clientCount: onlineClients.length
  };
}

module.exports = {
  init: (services, broadcast, notify, askIncoming, showIncomingText, opts) => {
    servicesRef = services;
    broadcastCallback = broadcast;
    notifyCallback = notify;
    askIncomingCallback = askIncoming;
    showIncomingTextCallback = showIncomingText;
    if (opts && typeof opts === 'object') {
      broadcastThrottledCallback = opts.broadcastThrottled || null;
      transferProgressCallback = opts.onTransferProgress || null;
    }
    // 默认自启 Web 快传服务
    startServer();
  },
  start: startServer,
  stop: stopServer,
  setChosenIp,
  getShareInfo,
  addSharedFiles,
  addSharedText,
  cancelTransfer
};

