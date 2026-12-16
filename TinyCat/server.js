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
const wgctx = { console: { log: () => {}, warn: () => {}, error: () => {} }, Math, JSON, Map, Set, Array, Object, Number, String, Boolean, BigInt, Uint8Array, Uint16Array, Uint32Array, Int32Array, Float32Array, Float64Array, DataView, ArrayBuffer, TextEncoder, TextDecoder, performance: { now: () => Date.now() }, MAX_BLOCKS: 8192 };
wgctx.ASSETS = { tiles: new Proxy({ white: 1 }, { get: (t, k) => (k in t ? t[k] : 1) }) };
wgctx.atob = atob; wgctx.Blob = Blob; wgctx.DecompressionStream = DecompressionStream; wgctx.Response = Response;
wgctx.self = wgctx; wgctx.window = wgctx; wgctx.globalThis = wgctx;
vm.createContext(wgctx);
for (const f of ['worldgen_data.js', 'blocks.js', 'blockdata.js', 'worldgen.js', 'features.js', 'trees.js', 'structures_data.js', 'structgen.js', 'structtypes.js']) {
  vm.runInContext(fs.readFileSync(__dirname + '/' + f, 'utf8'), wgctx, { filename: f });
}
vm.runInContext('globalThis.__BID = BID; globalThis.__BLOCKS = BLOCKS; globalThis.__WG = WG; globalThis.__Features = Features; globalThis.__SG = self.SG; globalThis.__SD = self.STRUCT_DATA;', wgctx);
const BID = wgctx.__BID, REG = wgctx.__BLOCKS, WG = wgctx.__WG, Features = wgctx.__Features;
Object.assign(wgctx, { WATER: BID.water, LAVA: BID.lava, HEIGHT: 384, MIN_Y: -64, SEA: 62, SECTIONS: 24, ALL_SECTIONS: 0xFFFFFF, clamp: (v, a, b) => Math.min(b, Math.max(a, v)), lerp: (a, b, t) => a + (b - a) * t, mod: (a, b) => ((a % b) + b) % b, ckey: (cx, cz) => (cx + 32768) * 65536 + (cz + 32768) });
{
  const MAXB = 8192, A = (n) => new Uint8Array(MAXB), WLOG = A(), ISFL = A(), SOLID = A(), OPAQ = A(), REPL = A(), FLMOD = A(), TORCH = A(), WET = A();
  for (let i = 0; i < MAXB; i++) { const b = REG[i]; if (!b) continue; if (b.waterlogged) WLOG[i] = 1; if (b.shape === 2) ISFL[i] = 1; if (b.opaque) OPAQ[i] = 1; if (b.opaque && b.shape === 0 && b.solid) SOLID[i] = 1; if (b.replaceable) REPL[i] = 1; if (b.fluidKind === 'water') FLMOD[i] = 1; else if (b.fluidKind === 'lava') FLMOD[i] = 2; if (/^(.*_)?torch$/.test(b.key || '') && !b.solid) TORCH[i] = 1; }
  Object.assign(wgctx, { WLOG, IS_FLUID: ISFL, SOLIDCUBE: SOLID, OPACITY: OPAQ, EMIT: A(), AOCUBE: SOLID, REPLACEABLE: REPL, FLUID_MOD: FLMOD, TORCHLIKE: TORCH, WET_EMIT: WET });
}
const BLOCK_NAMES = [];
for (const k in BID) BLOCK_NAMES[BID[k]] = k;
const PAL = BID; // name -> 原版方块 ID（与 Features/BLOCKS 同一套）
const WG_SEED = BigInt(process.env.WORLD_SEED || '20261216');
const gen = new WG.Generator(WG_SEED, wgctx.WG_DATA, PAL);
const SG = wgctx.__SG, SD = wgctx.__SD;
let SGready = false;
try {
  const smap = new Int32Array(SD.states.length * 2);
  for (let i = 0; i < SD.states.length; i++) {
    const name = SD.states[i].split('[')[0].replace('minecraft:', '');
    const id = (['structure_void', 'structure_block', 'jigsaw'].includes(name)) ? undefined : BID[name];
    smap[i * 2] = id === undefined ? -1 : id; smap[i * 2 + 1] = 0;
  }
  SG.setStateMap(smap, new Uint8Array(SD.states.length)); SG.setPalette(BID);
  SG.ready.then(() => { SGready = true; }, () => { SGready = false; });
} catch (e) { console.log('结构模块初始化失败: ' + e.message); }
const MINY = gen.minY | 0, GH = gen.height | 0; // -64 / 384
const chunkCache = new Map(); // 'cx,cz' -> {blocks,heightmap}
const rawCache = new Map(); // 已包装的原始区块，供 Features 3x3 邻区块复用
function wrapChunk(r, cx, cz) {
  const blocks = r.blocks, meta = r.meta || new Uint8Array(blocks.length);
  const bs = new Array(24).fill(null), ms = new Array(24).fill(null);
  for (let s2 = 0; s2 < 24; s2++) {
    let any = false, anym = false; const d = new Uint8Array(4096), m = new Uint8Array(4096);
    for (let i = 0; i < 4096; i++) { const v = blocks[(s2 << 12) + i]; if (v) any = true; const mv = meta[(s2 << 12) + i] || 0; if (mv) anym = true; d[i] = v; m[i] = mv; }
    if (any) { const p = new Uint16Array(256); for (let i = 0; i < 256; i++) p[i] = i; bs[s2] = { p, d }; }
    if (anym) ms[s2] = m;
  }
  return {
    cx, cz, bs, ms, blocks, meta, heightmap: r.heightmap, qb: r.quartBiomes, wl: null, final: false,
    getB(i) { return this.blocks[i]; },
    setB(i, v) { this.blocks[i] = v; const s2 = i >> 12, o = i & 4095; if (!this.bs[s2] && v) { const p = new Uint16Array(256); for (let k = 0; k < 256; k++) p[k] = k; this.bs[s2] = { p, d: new Uint8Array(4096) }; } if (this.bs[s2]) this.bs[s2].d[o] = v; },
    getM(i) { return this.meta[i] || 0; },
    setM(i, v) { this.meta[i] = v; const s2 = i >> 12, o = i & 4095; if (!this.ms[s2] && v) this.ms[s2] = new Uint8Array(4096); if (this.ms[s2]) this.ms[s2][o] = v; }
  };
}
function getChunk(cx, cz) {
  const k = cx + ',' + cz; let c = chunkCache.get(k);
  if (c) return c;
  // 完整单人区块生成：WG 地形 + 原版 Features 装饰（树木/花草/矿石等），需要 3x3 邻区块（原始区块全局缓存复用）
  const proto = new Map();
  for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
    const nx = cx + dx, nz = cz + dz, nk = nx + ',' + nz;
    let w = rawCache.get(nk);
    if (!w) {
      let r, sc = null;
      try { if (SGready && SG && SG.forChunk) { sc = SG.forChunk(gen, nx, nz); if (sc && sc.beard) gen.beard = sc.beard; } } catch (e) { sc = null; }
      r = gen.generate(nx, nz);
      try { gen.beard = null; } catch (e) { }
      if (sc && sc.starts && sc.starts.length && SG && SG.place) {
        try { SG.place(gen, nx, nz, r.blocks, r.meta || new Uint8Array(r.blocks.length), r.heightmap, sc.starts); } catch (e) { if (!getChunk.swarned) { getChunk.swarned = true; console.log('结构放置出错: ' + e.message); } }
      }
      w = wrapChunk(r, nx, nz);
      if (rawCache.size > 200) rawCache.delete(rawCache.keys().next().value);
      rawCache.set(nk, w);
    }
    proto.set(wgctx.ckey(nx, nz), w);
  }
  const world = { dim: 'overworld', minY: gen.minY, seedStr: String(WG_SEED), proto, chunks: new Map(), spills: null };
  const ch = proto.get(wgctx.ckey(cx, cz));
  try { Features.decorate({}, world, ch); } catch (e) { if (!getChunk.warned) { getChunk.warned = true; console.log('Features 装饰出错: ' + e.message); } }
  c = { blocks: ch.blocks, meta: ch.meta, heightmap: ch.heightmap };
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
    const y0 = Math.max(0, top - 24), y1 = Math.min(255, top + 22);
    for (let y = y0; y <= y1; y++) {
      const id = c.blocks[((y - MINY) << 8) | (lz << 4) | lx]; if (!id) continue;
      const nm = BLOCK_NAMES[id] || ''; if (!nm) continue;
      let idx = pi.get(nm); if (idx === undefined) { idx = pal.length; pal.push(nm); pi.set(nm, idx); }
      data.push(cx * 16 + lx, y, cz * 16 + lz, idx);
    }
  }
  m = { t: 'chunk', cx, cz, pal, data, deep: { name: 'stone', hs: Array.from(c.heightmap || []) } };
  if (wireCache.size > 150) wireCache.delete(wireCache.keys().next().value);
  wireCache.set(k, m); return m;
}
function q(s, o) { s.q.push(o); flush(s); }
function flush(s) { if (s.waiters.length && s.q.length) { const w = s.waiters.shift(); w(); } }
function bcast(o, except) { for (const s of sessions.values()) if (s !== except) q(s, o); }
const items = []; let nextItemId = 7001;
const opsFile = __dirname + '/ops.json';
let ops = ['lanlan_cat','lanlan_cat_'];
try { const o = JSON.parse(fs.readFileSync(opsFile, 'utf8')); if (Array.isArray(o)) ops = o; } catch (e) { }
if (process.env.OPS) for (const n of process.env.OPS.split(',')) { n = n.trim(); if (n && !ops.includes(n)) ops.push(n); }
function saveOps() { try { fs.writeFileSync(opsFile, JSON.stringify(ops)); } catch (e) { } }
function isOp(n) { return ops.some(x => x.toLowerCase() === String(n).toLowerCase()); }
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
  const SPECIES = ['sheep', 'sheep', 'cow', 'cow', 'pig', 'pig', 'chicken', 'chicken'];
  for (let i = 0; i < SPECIES.length; i++) {
    // 慢速游荡：在出生点附近绕小圈（约 0.5 格/秒），不再快速滑行
    const rad = 4 + (i % 3) * 3, ph = i * 1.9;
    const sx = (i % 2 ? -1 : 1) * rad + 2.2 * Math.sin(t * 0.11 + ph), sz = 2 + 2.2 * Math.cos(t * 0.09 + ph);
    out.push({ id: 9001 + i, k: 'mob', n: SPECIES[i], x: +sx.toFixed(2), y: surfaceY(Math.round(sx), Math.round(sz)) + 1, z: +sz.toFixed(2), yaw: +(t * 0.11 + ph).toFixed(2) });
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
    if (text[0] === '/') {
      const parts = text.slice(1).split(/\s+/), cmd = (parts[0] || '').toLowerCase(), args = parts.slice(1);
      const say = (msg) => q(s, { t: 'sys', text: msg });
      const needOp = () => { if (!isOp(s.name)) { say('你没有 OP 权限（需要管理员 /op 你）'); return false; } return true; };
      if (cmd === 'help' || cmd === '?') { say('指令：/help /list /kill /spawn /home /tp <x> <y> <z> /give <方块> [数量] /gamemode <s|c> /time set <day|night> /seed /op <玩家> /deop <玩家>（后 7 个需要 OP）'); return true; }
      if (cmd === 'list') { say('在线玩家(' + sessions.size + ')：' + [...sessions.values()].map(p => p.name).join(', ')); return true; }
      if (cmd === 'spawn' || cmd === 'home') { const sy = surfaceY(0, 0) + 2; s.x = 0.5; s.y = sy; s.z = 0.5; q(s, { t: 'respawn', x: 0.5, y: sy, z: 0.5 }); say('已传送回出生点'); return true; }
      if (cmd === 'kill') { s.health = 0; q(s, { t: 'death' }); bcast({ t: 'sys', text: s.name + ' 死了' }, s); setTimeout(() => { const ry = surfaceY(0, 0) + 2; s.health = 20; s.x = 0.5; s.y = ry; s.z = 0.5; q(s, { t: 'respawn', x: 0.5, y: ry, z: 0.5 }); q(s, { t: 'state', health: 20, food: 20 }); }, 2500); return true; }
      if (cmd === 'seed') { say('世界种子：' + WG_SEED.toString() + '（TinyMC 单人同款生成器）'); return true; }
      if (cmd === 'tp') { if (!needOp()) return true; const x = +args[0], y = +args[1], z = +args[2]; if (!isFinite(x) || !isFinite(y) || !isFinite(z)) { say('用法：/tp <x> <y> <z>'); return true; } s.x = x; s.y = y; s.z = z; q(s, { t: 'tp', x, y, z }); say('已传送到 ' + x + ' ' + y + ' ' + z); return true; }
      if (cmd === 'give') { if (!needOp()) return true; let bn = (args[0] || '').replace(/^minecraft:/, ''); if (bn === 'grass' || bn === 'grassblock') bn = 'grass_block'; if (bn === 'planks') bn = 'oak_planks'; if (!BLOCK_NAMES.includes(bn) || bn === 'air') { say('未知方块：' + (args[0] || '') + '（例：grass_block / dirt / stone / oak_planks）'); return true; } const n = Math.min(999, Math.max(1, parseInt(args[1] || '64', 10) || 64)); let inv = s.inv.find(x => x.name === bn); if (inv) inv.n = Math.min(999, inv.n + n); else s.inv.push({ slot: s.inv.length, name: bn, d: bn, n: n, kind: 'block' }); savedInv[s.name] = s.inv.map(x => ({ name: x.name, n: x.n })); saveInvs(); q(s, invOf(s)); say('已给予 ' + bn + ' × ' + n); return true; }
      if (cmd === 'gamemode' || cmd === 'gm') { if (!needOp()) return true; const m = (args[0] || '').toLowerCase(); const mode = (m === 'c' || m === 'creative' || m === '1') ? 'creative' : (m === 's' || m === 'survival' || m === '0') ? 'survival' : ''; if (!mode) { say('用法：/gamemode <survival|creative>'); return true; } q(s, { t: 'gamemode', mode }); say('游戏模式已切换为 ' + mode); return true; }
      if (cmd === 'time') { if (!needOp()) return true; const v = (args[1] || args[0] || '').toLowerCase(); q(s, { t: 'time', value: v === 'night' ? 13000 : 0 }); say('时间已设为 ' + (v === 'night' ? '夜晚' : '白天')); return true; }
      if (cmd === 'op') { if (!needOp()) return true; const nm = args[0]; if (!nm) { say('用法：/op <玩家名>'); return true; } if (!ops.some(x => x.toLowerCase() === nm.toLowerCase())) { ops.push(nm); saveOps(); } bcast({ t: 'sys', text: nm + ' 已被设为 OP' }, null); return true; }
      if (cmd === 'deop') { if (!needOp()) return true; const nm = (args[0] || '').toLowerCase(); ops = ops.filter(x => x.toLowerCase() !== nm); saveOps(); say('已移除 OP：' + nm); return true; }
      say('未知命令：/' + cmd + '（/help 查看）'); return true;
    }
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
(async function boot() {
  try { await wgctx.__SG.ready; SGready = true; } catch (e) { console.log('结构数据解压失败: ' + e.message); }
  try { const t0 = Date.now(); for (let cx = -VIEW_R; cx <= VIEW_R; cx++) for (let cz = -VIEW_R; cz <= VIEW_R; cz++) chunkMsg(cx, cz); console.log('TinyMC 世界生成器就绪（种子 ' + WG_SEED + '，原版 Features + 结构管线，出生点预热 ' + (Date.now() - t0) + 'ms，地表 y=' + surfaceY(0, 0) + '）'); } catch (e) { console.log('世界预热出错: ' + e.message); }
  srv.listen(PORT, HOST, () => console.log('TinyCat on ' + HOST + ':' + PORT + '  world=TinyMC 单人完整地形生成（按需流式加载）'));
  if (process.env.VANILLA !== '0') {
    try { require('./vanilla.js').start({ port: +(process.env.JAVA_PORT || 25566), host: '127.0.0.1' }); }
    catch (e) { console.log('原版 Java 端口未启动（缺 minecraft-protocol 依赖？）: ' + e.message); }
  }
  if (MUX_PORT) {
    try { require('./mux.js').start({ port: MUX_PORT, httpPort: PORT, javaPort: +(process.env.JAVA_PORT || 25566), host: HOST }); }
    catch (e) { console.log('单端口复用未启动: ' + e.message); }
  }
})();
