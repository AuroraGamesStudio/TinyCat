// TinyCat —— TinyMC 专用服务端（Node，零依赖）
// 网页客户端直接填 http(s)://主机:端口 直连，协议 /api/status /api/session /api/poll /api/cmd
// 启动：node server.js  （环境变量 PORT 默认 8890，HOST 默认 0.0.0.0）
const http = require('http');
const PORT = +(process.env.PORT || 8891), HOST = process.env.HOST || '0.0.0.0';
const MUX_PORT = process.env.MUX_PORT === undefined ? 8890 : +process.env.MUX_PORT;
const R = 2;
const sessions = new Map();
let nextSid = 1;
// ===== 世界生成：直接用 TinyMC 单人模式的 WG.Generator（原版风格噪声生成） =====
const fs = require('fs'), vm = require('vm');
const wgctx = { console, performance: { now: () => Date.now() }, TextEncoder, TextDecoder, BigInt, Uint8Array, Uint16Array, Uint32Array, Int32Array, Float32Array, Float64Array, DataView, ArrayBuffer, Math, Map, Set, JSON };
wgctx.self = wgctx; wgctx.window = wgctx; wgctx.globalThis = wgctx;
vm.createContext(wgctx);
vm.runInContext(fs.readFileSync(__dirname + '/worldgen_data.js', 'utf8'), wgctx, { filename: 'worldgen_data.js' });
vm.runInContext(fs.readFileSync(__dirname + '/worldgen.js', 'utf8'), wgctx, { filename: 'worldgen.js' });
const WG = vm.runInContext('WG', wgctx);
const BLOCK_NAMES = ['air','stone','granite','diorite','andesite','deepslate','dirt','coarse_dirt','grass_block','podzol','mycelium','sand','red_sand','gravel','clay','water','lava','bedrock','sandstone','snow','snow_block','ice','packed_ice','calcite','tuff','dripstone_block','pointed_dripstone','oak_log','oak_leaves','birch_log','birch_leaves','spruce_log','spruce_leaves','short_grass','tall_grass','fern','dead_bush','cactus','terracotta','moss_block','mud','rooted_dirt','stone_bricks','iron_ore','coal_ore','copper_ore','gold_ore','redstone_ore','diamond_ore','lapis_ore','emerald_ore','glass','oak_planks','wheat','lily_pad','seagrass','kelp','bamboo','vine'];
const PAL = {}; BLOCK_NAMES.forEach((n, i) => PAL[n] = i);
const WG_SEED = BigInt(process.env.WORLD_SEED || '20261216');
const gen = new WG.Generator(WG_SEED, wgctx.WG_DATA, PAL);
const MINY = gen.minY | 0, GH = gen.height | 0; // -64 / 384
const chunkCache = new Map(); // 'cx,cz' -> {blocks,heightmap}
function getChunk(cx, cz) {
  const k = cx + ',' + cz; let c = chunkCache.get(k);
  if (c) return c;
  const r = gen.generate(cx, cz);
  c = { blocks: r.blocks, heightmap: r.heightmap };
  if (chunkCache.size > 120) chunkCache.delete(chunkCache.keys().next().value);
  chunkCache.set(k, c); return c;
}
function baseBlock(x, y, z) {
  if (y < MINY || y >= MINY + GH) return '';
  const cx = x >> 4, cz = z >> 4, c = getChunk(cx, cz);
  const iy = y - MINY, id = c.blocks[(iy << 8) | ((z & 15) << 4) | (x & 15)];
  return id ? (BLOCK_NAMES[id] || '') : '';
}
const edits = new Map(); // 'x,y,z' -> block name ('' = air)
try { const arr = JSON.parse(fs.readFileSync(__dirname + '/edits.json', 'utf8')); if (Array.isArray(arr)) for (const [k, v] of arr) edits.set(k, v); } catch (e) { }
const invFile = __dirname + '/inventories.json';
let savedInv = {};
try { savedInv = JSON.parse(fs.readFileSync(invFile, 'utf8')) || {}; } catch (e) { savedInv = {}; }
let invSaveTimer = null;
function saveInvs() { if (invSaveTimer) return; invSaveTimer = setTimeout(() => { invSaveTimer = null; try { fs.writeFileSync(invFile, JSON.stringify(savedInv)); } catch (e) { } }, 250); }
let saveTimer = null;
function saveEdits() { if (saveTimer) return; saveTimer = setTimeout(() => { saveTimer = null; try { fs.writeFileSync(__dirname + '/edits.json', JSON.stringify([...edits])); } catch (e) { } }, 250); }
const key = (x, y, z) => x + ',' + y + ',' + z;
function blockAt(x, y, z) { const k = key(x, y, z); return edits.has(k) ? edits.get(k) : baseBlock(x, y, z); }
function surfaceY(x, z) {
  const c = getChunk(x >> 4, z >> 4);
  for (let y = 200; y >= 1; y--) { const id = c.blocks[((y - MINY) << 8) | ((z & 15) << 4) | (x & 15)]; const nm = id ? BLOCK_NAMES[id] : ''; if (nm && nm !== 'water' && nm !== 'seagrass' && nm !== 'kelp') return y; }
  return 63;
}
const wireCache = new Map();
function chunkMsg(cx, cz) {
  const k = cx + ',' + cz; let m = wireCache.get(k); if (m) return m;
  const c = getChunk(cx, cz), data = [], pal = [], pi = new Map();
  for (let lz = 0; lz < 16; lz++) for (let lx = 0; lx < 16; lx++) {
    const top = c.heightmap ? c.heightmap[lz * 16 + lx] : 70;
    const y0 = Math.max(0, top - 5), y1 = Math.min(255, top + 22);
    for (let y = y0; y <= y1; y++) {
      const id = c.blocks[((y - MINY) << 8) | (lz << 4) | lx]; if (!id) continue;
      const nm = BLOCK_NAMES[id] || ''; if (!nm) continue;
      let idx = pi.get(nm); if (idx === undefined) { idx = pal.length; pal.push(nm); pi.set(nm, idx); }
      data.push(cx * 16 + lx, y, cz * 16 + lz, idx);
    }
  }
  m = { t: 'chunk', cx, cz, pal, data };
  if (wireCache.size > 150) wireCache.delete(wireCache.keys().next().value);
  wireCache.set(k, m); return m;
}
function q(s, o) { s.q.push(o); flush(s); }
function flush(s) { if (s.waiters.length && s.q.length) { const w = s.waiters.shift(); w(); } }
function bcast(o, except) { for (const s of sessions.values()) if (s !== except) q(s, o); }
const items = []; let nextItemId = 7001;
const VIEW_R = 2;
function streamChunks(s) {
  const pcx = Math.floor(s.x) >> 4, pcz = Math.floor(s.z) >> 4;
  if (!s.chunk) s.chunk = { cx: 1e9, cz: 1e9 };
  for (let dx = -VIEW_R; dx <= VIEW_R; dx++) for (let dz = -VIEW_R; dz <= VIEW_R; dz++) {
    const cx = pcx + dx, cz = pcz + dz, k = cx + ',' + cz;
    if (s.sent.has(k)) continue; s.sent.add(k); q(s, chunkMsg(cx, cz));
  }
}
function invOf(s) { return { t: 'inv', items: s.inv.map(it => ({ slot: it.slot, name: it.name, n: it.n, d: it.d })) }; }
function entityList(self) {
  const out = [], t = Date.now() / 1000;
  for (const s of sessions.values()) if (s !== self) out.push({ id: s.eid, k: 'player', n: s.name, x: +s.x.toFixed(1), y: +s.y.toFixed(1), z: +s.z.toFixed(1), yaw: +s.yaw.toFixed(2) });
  for (const it of items) {
    const dx = it.x - self.x, dz = it.z - self.z; if (dx * dx + dz * dz > 64 * 64) continue;
    out.push({ id: it.id, k: 'item', n: it.n, x: +it.x.toFixed(1), y: +it.y.toFixed(1), z: +it.z.toFixed(1), yaw: 0 });
  }
  for (let i = 0; i < 4; i++) {
    const sx = 8 + 4 * Math.sin(t * 0.3 + i * 1.7), sz = 8 + 4 * Math.cos(t * 0.25 + i * 1.7);
    out.push({ id: 9001 + i, k: 'mob', n: 'sheep', x: +sx.toFixed(1), y: surfaceY(Math.round(sx), Math.round(sz)) + 1, z: +sz.toFixed(1), yaw: +(t * 0.3 + i).toFixed(1) });
  }
  return out;
}
setInterval(() => { const now = Date.now(); for (let i = items.length - 1; i >= 0; i--) if (now - items[i].born > 20000) items.splice(i, 1); }, 2000);
setInterval(() => { if (!sessions.size) return; for (const s of sessions.values()) q(s, { t: 'entities', list: entityList(s) }); }, 200);
setInterval(() => { for (const s of sessions.values()) if (Date.now() - s.lastPoll > 60000) { sessions.delete(s.sid); } }, 10000);
function handleCmd(s, j) {
  const t = String(j.t || 'chat');
  if (t === 'quit') { sessions.delete(s.sid); bcast({ t: 'sys', text: s.name + ' 离开了游戏' }, s); q(s, { t: 'end', reason: 'quit' }); return true; }
  if (typeof j.x === 'number') { s.x = j.x; s.y = j.y; s.z = j.z; if (typeof j.yaw === 'number') s.yaw = j.yaw; if (s.sent && t !== 'dig' && t !== 'place') streamChunks(s); }
  if (t === 'pos' || t === 'chat') {
    for (let i = items.length - 1; i >= 0 && t === 'pos'; i--) {
      const it = items[i], dx = it.x - s.x, dy = it.y - s.y, dz = it.z - s.z;
      if (dx * dx + dy * dy + dz * dz < 2.2 * 2.2) {
        items.splice(i, 1);
        let inv = s.inv.find(x => x.name === it.n);
        if (inv) inv.n++; else s.inv.push({ slot: s.inv.length, name: it.n, d: it.n, n: 1, kind: 'block' });
        savedInv[s.name] = s.inv.map(x => ({ name: x.name, n: x.n })); saveInvs();
        q(s, invOf(s)); q(s, { t: 'sys', text: '拾取了 ' + it.n });
      }
    }
  }
  if (t === 'setinv') {
    const arr = Array.isArray(j.items) ? j.items.slice(0, 36) : [];
    s.inv = [];
    for (const it of arr) { const nm2 = String(it.name || '').slice(0, 40); const n2 = Math.min(999, Math.max(1, it.n | 0)); if (!nm2 || !n2 || !BLOCK_NAMES.includes(nm2)) continue; s.inv.push({ slot: s.inv.length, name: nm2, d: nm2, n: n2, kind: 'block' }); }
    savedInv[s.name] = s.inv.map(x => ({ name: x.name, n: x.n }));
    saveInvs();
    return true;
  }
  if (t === 'chat') {
    const text = String(j.text || '').slice(0, 200).trim(); if (!text) return true;
    if (text === '/kill') { s.health = 0; q(s, { t: 'death' }); bcast({ t: 'sys', text: s.name + ' 死了' }, s); setTimeout(() => { const ry = surfaceY(0, 0) + 2; s.health = 20; s.x = 0.5; s.y = ry; s.z = 0.5; q(s, { t: 'respawn', x: 0.5, y: ry, z: 0.5 }); q(s, { t: 'state', health: 20, food: 20 }); }, 2500); return true; }
    if (text === '/list') { q(s, { t: 'sys', text: '在线玩家(' + sessions.size + ')：' + [...sessions.values()].map(p => p.name).join(', ') }); return true; }
    if (text === '/help') { q(s, { t: 'sys', text: 'TinyCat 指令：/list /kill /help' }); return true; }
    bcast({ t: 'chat', text: '<' + s.name + '> ' + text }, null); return true;
  }
  if (t === 'dig') {
    const x = Math.floor(j.x), y = Math.floor(j.y), z = Math.floor(j.z);
    if (y < 1 || blockAt(x, y, z) === 'bedrock') { q(s, { t: 'sys', text: '这里挖不动' }); return true; }
    if (blockAt(x, y, z) === '') return true; // 已经挖掉了（长按重复发指令）：静默忽略，不弹提示
    const dropped = blockAt(x, y, z);
    bcast({ t: 'digfx', x, y, z }, null);
    edits.set(key(x, y, z), ''); saveEdits(); bcast({ t: 'block', x, y, z, name: 'air' }, null);
    items.push({ id: nextItemId++, n: dropped, x: x + 0.5, y: y + 0.4, z: z + 0.5, born: Date.now() });
    return true;
  }
  if (t === 'place') {
    let x = Math.floor(j.x), y = Math.floor(j.y), z = Math.floor(j.z); const f = j.face | 0;
    if (f === 0) x--; else if (f === 1) x++; else if (f === 2) y--; else if (f === 3) y++; else if (f === 4) z--; else if (f === 5) z++;
    if (y < 1 || y >= MAXH || blockAt(x, y, z) !== '') return true;
    const it = s.inv.find(i => i.kind === 'block' && i.n > 0); if (!it) { q(s, { t: 'sys', text: '背包里没有可放置的方块' }); return true; }
    it.n--; edits.set(key(x, y, z), it.name); saveEdits(); bcast({ t: 'block', x, y, z, name: it.name }, null); savedInv[s.name] = s.inv.map(x => ({ name: x.name, n: x.n })); saveInvs(); q(s, invOf(s)); return true;
  }
  return true;
}
function readBody(req, cb) { let b = ''; req.on('data', c => { b += c; if (b.length > 1e6) req.destroy(); }); req.on('end', () => { try { cb(JSON.parse(b || '{}')); } catch (e) { cb({}); } }); }
function json(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' }); res.end(JSON.stringify(obj)); }
const srv = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' }); return res.end(); }
  if (u.pathname === '/api/status') return json(res, 200, { ok: true, name: 'TinyCat', version: 'TinyCat 1.0', players: { online: sessions.size, max: 20 }, motd: 'TinyCat 专用服务端 · 网页直连' });
  if (u.pathname === '/api/session' && req.method === 'POST') return readBody(req, j => {
    let nm = String(j.name || 'Player').replace(/[^A-Za-z0-9_]/g, '').slice(0, 16); if (nm.length < 3) nm = 'Player' + Math.floor(Math.random() * 900 + 100);
    const sid = 'tc' + (nextSid++).toString(36) + Math.random().toString(36).slice(2, 8);
    const SY = surfaceY(0, 0) + 2;
    const s = { sid, name: nm, eid: 1000 + nextSid, q: [], waiters: [], lastPoll: Date.now(), x: 0.5, y: SY, z: 0.5, yaw: 0, health: 20,
      inv: [{ slot: 0, name: 'oak_planks', d: '橡木木板', n: 64, kind: 'block' }, { slot: 1, name: 'dirt', d: '泥土', n: 64, kind: 'block' }, { slot: 2, name: 'stone', d: '石头', n: 64, kind: 'block' }] };
    sessions.set(sid, s);
    if (Array.isArray(savedInv[nm])) { s.inv = []; for (const it of savedInv[nm]) s.inv.push({ slot: s.inv.length, name: String(it.name || 'dirt').slice(0, 40), d: String(it.name || 'dirt').slice(0, 40), n: Math.max(1, it.n | 0), kind: 'block' }); }
    s.sent = new Set();
    q(s, { t: 'log', msg: '正在进入 TinyCat 服务器…' });
    q(s, { t: 'spawn', version: 'TinyCat 1.0', x: s.x, y: s.y, z: s.z });
    streamChunks(s);
    // 把玩家以前挖/放过的方块改动发给他（重进/换设备都不恢复原样）
    for (const [ek, ev] of edits) { const p = ek.split(','); q(s, { t: 'block', x: +p[0], y: +p[1], z: +p[2], name: ev || 'air' }); }
    q(s, invOf(s)); q(s, { t: 'state', health: 20, food: 20 });
    q(s, { t: 'sys', text: '欢迎来到 TinyCat 服务器！输入 /help 查看指令，左键挖方块、右键放方块。' });
    bcast({ t: 'sys', text: nm + ' 加入了游戏' }, s);
    json(res, 200, { ok: true, sid });
  });
  if (u.pathname === '/api/poll') {
    const sid = u.searchParams.get('sid') || '', since = +u.searchParams.get('since') || 0, wait = Math.min(+u.searchParams.get('wait') || 12000, 25000);
    const s = sessions.get(sid); if (!s) return json(res, 200, { ok: false, gone: true, msgs: [], next: since });
    s.lastPoll = Date.now();
    if (since > s.q.length) since = 0; // 客户端重连序号归零
    const reply = () => { s.lastPoll = Date.now(); json(res, 200, { ok: true, gone: false, msgs: s.q.slice(since), next: s.q.length }); };
    if (s.q.length > since) return reply();
    let done = false; const timer = setTimeout(() => { if (done) return; done = true; const i = s.waiters.indexOf(w); if (i >= 0) s.waiters.splice(i, 1); reply(); }, wait);
    const w = () => { if (done) return; done = true; clearTimeout(timer); reply(); };
    s.waiters.push(w); return;
  }
  if (u.pathname === '/api/cmd' && req.method === 'POST') return readBody(req, j => { const s = sessions.get(String(j.sid || '')); if (!s) return json(res, 200, { ok: false }); return json(res, 200, { ok: handleCmd(s, j) }); });
  if (u.pathname === '/') { res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('TinyCat server is running. Connect from TinyMC with http(s)://' + (req.headers.host || 'host:port') + '  (/api/status)'); }
  json(res, 404, { ok: false, error: 'not found' });
});
try { const t0 = Date.now(); for (let cx = -VIEW_R; cx <= VIEW_R; cx++) for (let cz = -VIEW_R; cz <= VIEW_R; cz++) chunkMsg(cx, cz); console.log('TinyMC 世界生成器就绪（种子 ' + WG_SEED + '，出生点区块预热 ' + (Date.now() - t0) + 'ms，地表 y=' + surfaceY(0, 0) + '）'); } catch (e) { console.log('世界预热出错: ' + e.message); }
srv.listen(PORT, HOST, () => console.log('TinyCat on ' + HOST + ':' + PORT + '  world=TinyMC 单人地形生成（按需流式加载）'));
// 原版 Java 客户端端口（TCP）：默认开启，VANILLA=0 可关闭；端口 JAVA_PORT 默认 25565
if (process.env.VANILLA !== '0') {
  try { require('./vanilla.js').start({ port: +(process.env.JAVA_PORT || 25566), host: '127.0.0.1' }); }
  catch (e) { console.log('原版 Java 端口未启动（缺 minecraft-protocol 依赖？）: ' + e.message); }
}
// 单端口复用：MUX_PORT（默认 8890）同时接受 HTTP 与 Minecraft Java 客户端
if (MUX_PORT) {
  try { require('./mux.js').start({ port: MUX_PORT, httpPort: PORT, javaPort: +(process.env.JAVA_PORT || 25566), host: HOST }); }
  catch (e) { console.log('单端口复用未启动: ' + e.message); }
}
