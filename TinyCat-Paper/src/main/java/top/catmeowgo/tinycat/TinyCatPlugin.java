package top.catmeowgo.tinycat;

import com.google.gson.Gson;
import com.google.gson.JsonObject;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.bukkit.Bukkit;
import org.bukkit.Location;
import org.bukkit.Material;
import org.bukkit.World;
import org.bukkit.block.Block;
import org.bukkit.command.Command;
import org.bukkit.command.CommandSender;
import org.bukkit.entity.Entity;
import org.bukkit.entity.LivingEntity;
import org.bukkit.Chunk;
import org.bukkit.ChunkSnapshot;
import org.bukkit.entity.Player;
import org.bukkit.inventory.ItemStack;
import org.bukkit.plugin.java.JavaPlugin;
import org.bukkit.scheduler.BukkitTask;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.zip.GZIPOutputStream;
import java.io.ByteArrayOutputStream;

/**
 * TinyCat Paper 插件：内嵌一个 HTTP 服务（JDK 自带 HttpServer，不依赖额外库），
 * 协议与 TinyCat 服务端完全一致：/api/status /api/session /api/poll /api/cmd。
 * 所有 Bukkit API 调用都切回主线程执行，网页端的操作不会把服务器搞崩。
 */
public class TinyCatPlugin extends JavaPlugin {
  private final Gson gson = new Gson();
  private final Map<String, Sess> sessions = new ConcurrentHashMap<>();
  private HttpServer http;
  private BukkitTask tickTask;

  static class Sess {
    String sid, name;
    int eid;
    final List<JsonObject> q = new ArrayList<>();
    final List<Runnable> waiters = new ArrayList<>();
    long lastPoll = System.currentTimeMillis();
    double x, y, z, yaw;
    final Set<Long> sentChunks = new HashSet<>();
    long lastChunkKey = Long.MIN_VALUE;
  }

  @Override
  public void onEnable() {
    saveDefaultConfig();
    int port = getConfig().getInt("http-port", 8787);
    String host = getConfig().getString("http-host", "0.0.0.0");
    try {
      http = HttpServer.create(new InetSocketAddress(host, port), 0);
      http.setExecutor(Executors.newCachedThreadPool()); // 每个长轮询占一个线程，不能用固定 4 线程（4 人以上会互相卡住）
      http.createContext("/", this::handle);
      http.start();
      getLogger().info("TinyCat 网页直连已启动: http://" + host + ":" + port + "/  （网页端填这个地址就能直连）");
    } catch (IOException e) {
      getLogger().severe("TinyCat HTTP 启动失败: " + e.getMessage());
    }
    tickTask = Bukkit.getScheduler().runTaskTimer(this, this::tick, 20L, 20L);
  }

  @Override
  public void onDisable() {
    if (tickTask != null) tickTask.cancel();
    if (http != null) http.stop(0);
  }

  @Override
  public boolean onCommand(CommandSender sender, Command cmd, String label, String[] args) {
    sender.sendMessage("TinyCat 直连地址端口: " + getConfig().getInt("http-port", 8787) + "，网页端填 http://<服务器IP>:" + getConfig().getInt("http-port", 8787));
    return true;
  }

  // ---------- HTTP ----------
  private void handle(HttpExchange ex) throws IOException {
    try {
      String path = ex.getRequestURI().getPath();
      if ("OPTIONS".equalsIgnoreCase(ex.getRequestMethod())) { send(ex, 204, ""); return; }
      if (path.equals("/api/status")) {
        JsonObject o = new JsonObject(); o.addProperty("ok", true); o.addProperty("name", "TinyCat Paper");
        o.addProperty("version", "Paper " + Bukkit.getMinecraftVersion() + " · TinyCat 1.0");
        JsonObject pl = new JsonObject(); pl.addProperty("online", Bukkit.getOnlinePlayers().size() + sessions.size()); pl.addProperty("max", Bukkit.getMaxPlayers());
        o.add("players", pl); o.addProperty("motd", Bukkit.getMotd());
        send(ex, 200, gson.toJson(o)); return;
      }
      if (path.equals("/api/session") && "POST".equalsIgnoreCase(ex.getRequestMethod())) {
        JsonObject j = readJson(ex.getRequestBody());
        String nm = j.has("name") ? j.get("name").getAsString().replaceAll("[^A-Za-z0-9_]", "") : "Player";
        if (nm.length() < 3) nm = "Player" + (100 + new Random().nextInt(900));
        if (nm.length() > 16) nm = nm.substring(0, 16);
        int cap = Bukkit.getMaxPlayers(), cur = Bukkit.getOnlinePlayers().size() + sessions.size();
        if (cur >= cap) { JsonObject r0 = new JsonObject(); r0.addProperty("ok", false); r0.addProperty("error", "服务器已满（" + cap + " 人）"); send(ex, 200, gson.toJson(r0)); return; }
        Sess s = new Sess(); s.sid = "pt" + UUID.randomUUID().toString().replace("-", "").substring(0, 10); s.name = nm; s.eid = 5000 + new Random().nextInt(4000);
        sessions.put(s.sid, s);
        final String fnm = nm;
        // 在主线程取出生点并发初始数据
        Bukkit.getScheduler().runTask(this, () -> {
          World w = Bukkit.getWorlds().get(0); Location sp = w.getSpawnLocation();
          s.x = sp.getX() + 0.5; s.z = sp.getZ() + 0.5;
          // 出生点用真实地表最高方块计算，避免客户端出生在山体/树/方块里面
          int hy = 64;
          try { hy = w.getHighestBlockYAt((int) Math.floor(s.x), (int) Math.floor(s.z)); } catch (Exception ignored) {}
          s.y = Math.min(245, Math.max(2, hy + 2));
          push(s, msg("log", "msg", "正在进入 Paper 服务器…"));
          JsonObject sm = new JsonObject(); sm.addProperty("t", "spawn"); sm.addProperty("version", "TinyCat Paper");
          sm.addProperty("x", s.x); sm.addProperty("y", s.y); sm.addProperty("z", s.z); push(s, sm);
          int rx = (int) Math.floor(s.x) >> 4, rz = (int) Math.floor(s.z) >> 4;
          reqChunks(s, w, rx, rz);
          Bukkit.getScheduler().runTaskLater(this, () -> push(s, invMsg(s)), 10L);
          push(s, stateMsg());
          push(s, sys("欢迎来到 TinyCat Paper 服务器！左键挖方块、右键放方块，按 T 聊天。"));
          bcast(sys(fnm + " 加入了游戏"), s);
        });
        JsonObject r = new JsonObject(); r.addProperty("ok", true); r.addProperty("sid", s.sid);
        send(ex, 200, gson.toJson(r)); return;
      }
      if (path.equals("/api/poll")) {
        Map<String, String> qp = query(ex.getRequestURI().getQuery());
        Sess s = sessions.get(qp.getOrDefault("sid", ""));
        if (s == null) { JsonObject r = new JsonObject(); r.addProperty("ok", false); r.addProperty("gone", true); r.addProperty("next", 0); r.add("msgs", gson.toJsonTree(new ArrayList<>())); send(ex, 200, gson.toJson(r)); return; }
        int since = parseInt(qp.get("since"), 0); long wait = Math.min(Math.max(parseInt(qp.get("wait"), 12000), 0), 25000);
        long end = System.currentTimeMillis() + wait;
        List<JsonObject> msgs; int next;
        synchronized (s) {
          if (since > s.q.size()) since = 0;
          while (s.q.size() <= since) {
            long remain = end - System.currentTimeMillis();
            if (remain <= 0) break;
            try { s.wait(remain); } catch (InterruptedException ie) { break; }
          }
          if (since > s.q.size()) since = 0;
          msgs = new ArrayList<>(s.q.subList(since, s.q.size())); next = s.q.size();
        }
        s.lastPoll = System.currentTimeMillis();
        JsonObject r = new JsonObject(); r.addProperty("ok", true); r.addProperty("gone", false); r.add("msgs", gson.toJsonTree(msgs)); r.addProperty("next", next);
        send(ex, 200, gson.toJson(r)); return;
      }
      if (path.equals("/api/cmd") && "POST".equalsIgnoreCase(ex.getRequestMethod())) {
        JsonObject j = readJson(ex.getRequestBody());
        Sess s = sessions.get(j.has("sid") ? j.get("sid").getAsString() : "");
        if (s != null) Bukkit.getScheduler().runTask(this, () -> handleCmd(s, j));
        JsonObject r = new JsonObject(); r.addProperty("ok", s != null); send(ex, 200, gson.toJson(r)); return;
      }
      send(ex, 404, "{\"ok\":false,\"error\":\"not found\"}");
    } catch (Exception e) {
      getLogger().warning("HTTP 处理出错: " + e);
      try { send(ex, 500, "{\"ok\":false,\"error\":\"internal\"}"); } catch (Exception ignored) {}
    }
  }

  // ---------- 游戏逻辑（全部主线程） ----------
  private JsonObject stateMsg() {
    JsonObject o = new JsonObject(); o.addProperty("t", "state"); o.addProperty("health", 20); o.addProperty("food", 20); return o;
  }

  private void tick() {
    if (sessions.isEmpty()) return;
    World w = Bukkit.getWorlds().get(0);
    for (Sess s : sessions.values()) {
      if (System.currentTimeMillis() - s.lastPoll > 60000) { sessions.remove(s.sid); continue; }
      List<JsonObject> out = new ArrayList<>();
      // 只发玩家附近 48 格内的实体，避免把全世界几千个实体塞给客户端
      for (Entity e : w.getNearbyEntities(new Location(w, s.x, s.y, s.z), 48, 32, 48)) {
        if (e instanceof Player) continue;
        String type = e.getType().getKey().getKey();
        JsonObject o = new JsonObject(); o.addProperty("id", e.getEntityId());
        o.addProperty("k", e instanceof LivingEntity ? "mob" : "object"); o.addProperty("n", type);
        Location l = e.getLocation(); o.addProperty("x", Math.round(l.getX() * 10) / 10.0); o.addProperty("y", Math.round(l.getY() * 10) / 10.0); o.addProperty("z", Math.round(l.getZ() * 10) / 10.0);
        o.addProperty("yaw", Math.round(Math.toDegrees(l.getYaw()) * 10) / 10.0); out.add(o);
        if (out.size() >= 80) break;
      }
      for (Sess o : sessions.values()) if (o != s) {
        JsonObject p = new JsonObject(); p.addProperty("id", o.eid); p.addProperty("k", "player"); p.addProperty("n", o.name);
        p.addProperty("x", o.x); p.addProperty("y", o.y); p.addProperty("z", o.z); p.addProperty("yaw", o.yaw); out.add(p);
      }
      JsonObject m = new JsonObject(); m.addProperty("t", "entities"); m.add("list", gson.toJsonTree(out)); push(s, m);
    }
  }

  private void handleCmd(Sess s, JsonObject j) {
    World w = Bukkit.getWorlds().get(0);
    String t = j.has("t") ? j.get("t").getAsString() : "chat";
    if (t.equals("quit")) { sessions.remove(s.sid); bcast(sys(s.name + " 离开了游戏"), s); return; }
    if (t.equals("pos") && j.has("x") && j.get("x").isJsonPrimitive()) {
      try {
        s.x = j.get("x").getAsDouble(); s.y = j.get("y").getAsDouble(); s.z = j.get("z").getAsDouble();
        if (s.y < -20) {
          // 掉出世界由服务端传送回出生点（服务端权威，不让客户端自己判死/掉背包）
          Location sp = w.getSpawnLocation();
          s.x = sp.getX() + 0.5; s.y = Math.max(1, sp.getY()); s.z = sp.getZ() + 0.5;
          JsonObject tp = new JsonObject(); tp.addProperty("t", "tp"); tp.addProperty("x", s.x); tp.addProperty("y", s.y); tp.addProperty("z", s.z); push(s, tp);
          push(s, stateMsg()); push(s, sys("你掉出了世界，已由服务器传送回出生点"));
        }
        int ccx = (int) Math.floor(s.x) >> 4, ccz = (int) Math.floor(s.z) >> 4;
        long ck = (((long) ccx) << 32) ^ (ccz & 0xffffffffL);
        if (ck != s.lastChunkKey) { s.lastChunkKey = ck; reqChunks(s, w, ccx, ccz); }
      } catch (Exception ignored) {}
      return;
    }
    int minY = w.getMinHeight(), maxY = w.getMaxHeight() - 1, clientMaxY = 255;
    if (t.equals("chat")) {
      String text = j.has("text") ? j.get("text").getAsString().trim() : "";
      if (text.isEmpty()) return;
      if (text.length() > 256) text = text.substring(0, 256);
      if (text.startsWith("/")) {
        // 只放行白名单指令，避免网页端执行 op/stop 等危险指令
        if (text.equals("/list")) { StringBuilder sb = new StringBuilder("在线玩家："); for (Player p : Bukkit.getOnlinePlayers()) sb.append(p.getName()).append(' '); push(s, sys(sb.toString())); }
        else if (text.startsWith("/gamemode ") || text.startsWith("/gm ")) {
          String[] sp = text.split("\\s+"); String m = sp.length > 1 ? sp[1].toLowerCase() : "survival";
          if (m.equals("0")) m = "survival"; else if (m.equals("1")) m = "creative"; else if (m.equals("2")) m = "adventure"; else if (m.equals("3")) m = "spectator";
          if (!m.equals("survival") && !m.equals("creative") && !m.equals("adventure") && !m.equals("spectator")) { push(s, sys("未知游戏模式: " + m)); return; }
          final String fm = m;
          JsonObject gm = new JsonObject(); gm.addProperty("t", "gamemode"); gm.addProperty("mode", fm); push(s, gm);
          push(s, sys("游戏模式已切换为 " + fm));
          Player pl = Bukkit.getPlayerExact(s.name);
          if (pl != null) { try { pl.setGameMode(org.bukkit.GameMode.valueOf(fm.toUpperCase(Locale.ROOT))); } catch (Exception ignored) {} }
        }
        else push(s, sys("TinyCat 网页端只允许 /list、/gamemode 和聊天"));
        return;
      }
      String line = "<" + s.name + "> " + text;
      Bukkit.getScheduler().runTask(this, () -> { for (Player p : Bukkit.getOnlinePlayers()) p.sendMessage(line); getLogger().info(line); });
      bcast(chat(line), null); return;
    }
    if (t.equals("dig")) {
      int x = (int) Math.floor(j.get("x").getAsDouble()), y = (int) Math.floor(j.get("y").getAsDouble()), z = (int) Math.floor(j.get("z").getAsDouble());
      if (y < Math.max(0, minY) || y > Math.min(clientMaxY, maxY)) { push(s, sys("这里挖不动")); return; }
      if (Math.abs(x + 0.5 - s.x) > 8 || Math.abs(z + 0.5 - s.z) > 8 || Math.abs(y - s.y) > 8) { push(s, sys("太远了，挖不动")); return; }
      Block b = w.getBlockAt(x, y, z);
      if (b.isEmpty() || b.getType() == Material.BEDROCK) { push(s, sys("这里挖不动")); return; }
      Material old = b.getType(); b.breakNaturally(); // 正常掉落、触发物理/其它插件事件，并随 Paper 世界存档保存
      bcast(block(x, y, z, "air"), null);
      push(s, sys("挖掉了 " + old.getKey().getKey()));
      return;
    }
    if (t.equals("place")) {
      int x = (int) Math.floor(j.get("x").getAsDouble()), y = (int) Math.floor(j.get("y").getAsDouble()), z = (int) Math.floor(j.get("z").getAsDouble());
      int f = j.has("face") ? j.get("face").getAsInt() : 1;
      switch (f) { case 0: x--; break; case 1: x++; break; case 2: y--; break; case 3: y++; break; case 4: z--; break; case 5: z++; break; default: break; }
      if (y < Math.max(1, minY) || y > Math.min(clientMaxY, maxY)) return;
      if (Math.abs(x + 0.5 - s.x) > 8 || Math.abs(z + 0.5 - s.z) > 8 || Math.abs(y - s.y) > 8) return;
      Block b = w.getBlockAt(x, y, z);
      if (!b.isEmpty() && !b.isLiquid() && b.getType() != Material.SNOW && b.getType() != Material.SHORT_GRASS && b.getType() != Material.TALL_GRASS) return;
      b.setType(Material.STONE, true);
      bcast(block(x, y, z, "stone"), null);
      return;
    }
  }

  // 只发还没发过的区块，并围绕当前中心按距离排队发送（玩家移动时流式补新区块）
  private void reqChunks(Sess s, World w, int cx, int cz) {
    int rad = Math.max(0, Math.min(4, getConfig().getInt("chunk-radius", 2)));
    for (int dx = -rad; dx <= rad; dx++) for (int dz = -rad; dz <= rad; dz++) {
      final int nx = cx + dx, nz = cz + dz;
      long key = (((long) nx) << 32) ^ (nz & 0xffffffffL);
      if (!s.sentChunks.add(key)) continue;
      Bukkit.getScheduler().runTaskLater(this, () -> sendChunk(w, s, nx, nz), (long) (1 + Math.abs(dx) + Math.abs(dz)) * 2L);
    }
  }

  private void sendChunk(World w, Sess s, int cx, int cz) {
    if (!sessions.containsKey(s.sid)) return;
    if (!w.isChunkLoaded(cx, cz)) {
      try { w.getChunkAt(cx, cz).load(true); } catch (Exception e) { return; }
    }
    Chunk ch = w.getChunkAt(cx, cz);
    ChunkSnapshot snap;
    try { snap = ch.getChunkSnapshot(false, false, false); } catch (Exception e) { return; }
    // 紧凑二进制区块：16x256x16 = 65536 字节，每字节调色板索引（0=空气），base64 后再 gzip，体积只有原来 JSON 的几十分之一
    List<String> pal = new ArrayList<>(); pal.add("air"); Map<String, Integer> pi = new HashMap<>(); pi.put("air", 0); Map<Material, Integer> mcache = new HashMap<>();
    byte[] buf = new byte[65536];
    int topLimit = Math.min(255, w.getMaxHeight() - 1), bottom = Math.max(0, w.getMinHeight());
    for (int lx = 0; lx < 16; lx++) for (int lz = 0; lz < 16; lz++) {
      int colBase = (lx << 12) | lz;
      for (int y = bottom; y <= topLimit; y++) {
        Material mt = snap.getBlockType(lx, y, lz);
        if (mt.isAir()) continue;
        Integer idx = mcache.get(mt);
        if (idx == null) {
          String nm = mt.getKey().getKey(); if (nm.endsWith("_air")) nm = "air";
          Integer existing = pi.get(nm);
          if (existing == null) { if (pal.size() >= 255) { idx = 255; } else { pal.add(nm); existing = pal.size() - 1; pi.put(nm, existing); } }
          idx = existing != null ? existing : 255; mcache.put(mt, idx);
        }
        buf[colBase | (y << 4)] = (byte) (int) idx;
      }
    }
    JsonObject m = new JsonObject(); m.addProperty("t", "chunkbin"); m.addProperty("cx", cx); m.addProperty("cz", cz);
    m.add("pal", gson.toJsonTree(pal)); m.addProperty("data", Base64.getEncoder().encodeToString(buf));
    push(s, m);
  }

  private JsonObject invMsg(Sess s) {
    List<JsonObject> items = new ArrayList<>();
    // 网页端连进来的玩家映射到的 Bukkit 玩家（同名在线时显示他的背包，否则给默认方块）
    Player pl = Bukkit.getPlayerExact(s.name);
    if (pl != null) {
      int slot = 0;
      for (ItemStack it : pl.getInventory().getStorageContents()) {
        if (it == null || it.getType().isAir()) { slot++; continue; }
        JsonObject o = new JsonObject(); o.addProperty("slot", slot); String nm = it.getType().getKey().getKey();
        o.addProperty("name", nm); o.addProperty("n", it.getAmount()); o.addProperty("d", nm); items.add(o); slot++;
      }
    } else {
      String[] names = {"oak_planks", "dirt", "stone"};
      for (int i = 0; i < names.length; i++) { JsonObject o = new JsonObject(); o.addProperty("slot", i); o.addProperty("name", names[i]); o.addProperty("n", 64); o.addProperty("d", names[i]); items.add(o); }
    }
    JsonObject m = new JsonObject(); m.addProperty("t", "inv"); m.add("items", gson.toJsonTree(items)); return m;
  }

  private JsonObject msg(String t, String k, String v) { JsonObject o = new JsonObject(); o.addProperty("t", t); o.addProperty(k, v); return o; }
  private JsonObject sys(String text) { return msg("sys", "text", text); }
  private JsonObject chat(String text) { return msg("chat", "text", text); }
  private JsonObject block(int x, int y, int z, String name) { JsonObject o = new JsonObject(); o.addProperty("t", "block"); o.addProperty("x", x); o.addProperty("y", y); o.addProperty("z", z); o.addProperty("name", name); return o; }
  private void push(Sess s, JsonObject m) { synchronized (s) { if (s.q.size() > 4000) s.q.subList(0, 1000).clear(); s.q.add(m); s.notifyAll(); } }
  private void bcast(JsonObject m, Sess except) { for (Sess s : sessions.values()) if (s != except) push(s, m); }

  // ---------- 小工具 ----------
  private JsonObject readJson(InputStream in) throws IOException {
    byte[] buf = in.readAllBytes(); String str = new String(buf, StandardCharsets.UTF_8);
    try { return gson.fromJson(str.isEmpty() ? "{}" : str, JsonObject.class); } catch (Exception e) { return new JsonObject(); }
  }
  private void send(HttpExchange ex, int code, String body) throws IOException {
    byte[] b = body.getBytes(StandardCharsets.UTF_8);
    ex.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
    ex.getResponseHeaders().set("Access-Control-Allow-Origin", "*");
    ex.getResponseHeaders().set("Access-Control-Allow-Headers", "Content-Type");
    ex.getResponseHeaders().set("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
    boolean gz = false;
    String ae = ex.getRequestHeaders().getFirst("Accept-Encoding");
    if (code != 204 && b.length > 1024 && ae != null && ae.contains("gzip")) {
      try {
        ByteArrayOutputStream bos = new ByteArrayOutputStream(b.length / 3);
        try (GZIPOutputStream gos = new GZIPOutputStream(bos)) { gos.write(b); }
        b = bos.toByteArray(); ex.getResponseHeaders().set("Content-Encoding", "gzip"); gz = true;
      } catch (Exception ignored) {}
    }
    ex.getResponseHeaders().set("Vary", "Accept-Encoding");
    ex.sendResponseHeaders(code, code == 204 ? -1 : b.length);
    if (code != 204) try (OutputStream os = ex.getResponseBody()) { os.write(b); }
    ex.close();
  }
  private static Map<String, String> query(String q) { Map<String, String> m = new HashMap<>(); if (q == null) return m; for (String kv : q.split("&")) { int i = kv.indexOf('='); if (i > 0) m.put(kv.substring(0, i), kv.substring(i + 1)); } return m; }
  private static int parseInt(String s, int d) { try { return Integer.parseInt(s); } catch (Exception e) { return d; } }
}
