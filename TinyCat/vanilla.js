// TinyCat 原版 Minecraft Java 客户端端口（TCP）
// 用 minecraft-protocol 的 version:false 接受 minecraft-data 认识的所有协议版本；
// 每个客户端按自己的协议号选择登录包字段与区块格式，尽量让各版本原版客户端都能进。
const mc = require('minecraft-protocol');

function start(opts = {}) {
  const port = +(opts.port || process.env.JAVA_PORT || 25565);
  const host = opts.host || process.env.JAVA_HOST || '0.0.0.0';
  const server = mc.createServer({ 'online-mode': false, host, port, version: false, motd: 'TinyCat 专用服务端 · 原版Java可进', maxPlayers: 20 });
  const clients = new Map(); // name -> client
  const blocks = new Set(); // 玩家改动过的方块 key 'x,y,z=name'（简单共享）

  function chatSend(c, text) {
    // 不同版本聊天包不一样：先按老版本 chat 试，失败再用 1.19+ 的 system_chat
    try { c.write('chat', { message: JSON.stringify({ text }), position: 0, sender: '00000000-0000-0000-0000-000000000000' }); return; } catch (e) { }
    try { c.write('system_chat', { content: JSON.stringify({ text }), isActionBar: false }); return; } catch (e) { }
    try { c.write('system_chat', { content: JSON.stringify({ text }) }); } catch (e) { }
  }
  function broadcast(text, except) { for (const c of clients.values()) if (c !== except) chatSend(c, text); }

  function sendJoin(c) {
    const v = c.protocolVersion || 0;
    const mcData = require('minecraft-data')(c.protocolVersion || require('minecraft-data').versions.pc[0].version);
    const base = mcData.loginPacket || {};
    const desc = JSON.stringify({ text: 'TinyCat 服务器' });
    const ov = { entityId: c.id, isHardcore: false, gameMode: 0, maxPlayers: 20, viewDistance: 4, reducedDebugInfo: false, enableRespawnScreen: true, isDebug: false, isFlat: false };
    if (v >= 735) {
      // 1.16+：dimension 是 NBT，不能覆盖成字符串，沿用 mcData.loginPacket 里的默认值
      Object.assign(ov, { worldName: 'minecraft:overworld', hashedSeed: 0, previousGameMode: v >= 757 ? -1 : 255 });
      if (base.world !== undefined) ov.world = base.world;
      if (base.dimension !== undefined) ov.dimension = base.dimension;
    } else {
      Object.assign(ov, { dimension: 0, difficulty: 1, levelType: 'flat', previousGameMode: 255, worldName: 'minecraft:overworld', world: 'minecraft:overworld', hashedSeed: 0 });
    }
    const p = Object.assign({}, base, ov);
    try { c.write('login', p); } catch (e) {
      // 某些版本登录包名字/字段不同：退回最小字段集
      try { c.write('login', { entityId: c.id, gameMode: 0, dimension: 0, difficulty: 1, maxPlayers: 20, levelType: 'flat', reducedDebugInfo: false }); } catch (e2) { }
    }
    // 地形：扁平草地（prismarine-chunk 支持哪个版本就用哪个）
    try {
      const ChunkCls = require('prismarine-chunk')(mcData.version.minecraftVersion);
      const Vec3 = require('vec3');
      const chunk = v >= 757 ? new ChunkCls() : new ChunkCls();
      const grass = (mcData.blocksByName.grass_block || mcData.blocksByName.grass).id;
      for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) {
        chunk.setBlockType(new Vec3(x, 64, z), grass);
        try { chunk.setBlockData && chunk.setBlockData(new Vec3(x, 64, z), 0); } catch (e) { }
        try { for (let y = 0; y < 256; y++) chunk.setSkyLight && chunk.setSkyLight(new Vec3(x, y, z), 15); } catch (e) { }
      }
      const bitMap = chunk.getMask ? chunk.getMask() : undefined;
      const dump = chunk.dump();
      if (v >= 757) {
        // 1.18+：chunkData 里已经包含 section + biome，光照遮罩给空，先保证区块能落地
        c.write('map_chunk', { x: 0, z: 0, heightmaps: { type: 'compound', name: '', value: {} }, chunkData: dump, blockEntities: [], trustEdges: true, skyLightMask: [], blockLightMask: [], emptySkyLightMask: [], emptyBlockLightMask: [], skyLight: [], blockLight: [] });
      } else if (v >= 735) {
        // 1.16+：map_chunk 需要 heightmaps / biomes
        c.write('map_chunk', { x: 0, z: 0, groundUp: true, biomes: chunk.dumpBiomes ? chunk.dumpBiomes() : undefined, heightmaps: { type: 'compound', name: '', value: {} }, bitMap, chunkData: dump, blockEntities: [] });
      } else {
        c.write('map_chunk', { x: 0, z: 0, groundUp: true, bitMap, chunkData: dump, blockEntities: [] });
      }
    } catch (e) { /* 该版本区块格式不支持时：先让玩家能进、能聊天 */ }
    try {
      const pos = { x: 8, y: 66, z: 8, yaw: 0, pitch: 0, flags: 0, teleportId: 1 };
      if (v >= 757) { pos.dismountVehicle = false; try { c.write('position', pos); } catch (e) { const p2 = Object.assign({}, pos); delete p2.dismountVehicle; p2.feetY = 66; try { c.write('position_look', p2); } catch (e2) { } } }
      else c.write('position', pos);
    } catch (e) { }
  }

  server.on('playerJoin', (client) => {
    const name = client.username;
    clients.set(name, client);
    console.log('[原版Java] ' + name + ' 进入（协议 ' + client.protocolVersion + ' / ' + (client.version || '?') + '）');
    try { sendJoin(client); } catch (e) { console.log('join err', e.message); }
    setTimeout(() => chatSend(client, '欢迎来到 TinyCat 服务器！网页端也可以用 http://地址:端口 直连'), 1200);
    broadcast(name + ' 加入了游戏', client);
    client.on('chat', (p) => {
      let msg = p.message || p.content || '';
      if (typeof msg !== 'string') msg = JSON.stringify(msg);
      msg = msg.slice(0, 200);
      console.log('[原版Java聊天] <' + name + '> ' + msg);
      broadcast('<' + name + '> ' + msg, null);
    });
    client.on('end', () => { clients.delete(name); broadcast(name + ' 离开了游戏', null); });
    client.on('error', () => { });
  });
  server.on('error', (e) => console.log('[原版Java端口] 出错: ' + e.message));
  console.log('TinyCat 原版 Java 端口已启动: ' + host + ':' + port + '（接受所有 minecraft-protocol 支持的版本）');
  return server;
}
module.exports = { start };
