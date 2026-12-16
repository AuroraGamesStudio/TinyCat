// 单端口复用：同一个 TCP 端口同时接 HTTP（网页端直连）和 Minecraft Java 客户端
// 判别方式：HTTP 请求开头一定是 ASCII 方法名（GET / POST / OPTIONS …）；Java 客户端开头是 varint 长度包（二进制）
const net = require('net');
function start(o) {
  const host = o.host || '0.0.0.0';
  const srv = net.createServer((sock) => {
    sock.on('error', () => {});
    let buf = [];
    let timer = setTimeout(() => sock.destroy(), 10000);
    const onData = (chunk) => {
      buf.push(chunk);
      const first = Buffer.concat(buf).slice(0, 16).toString('latin1');
      const isHttp = /^(GET |POST|HEAD|OPTIONS |PUT |DELETE |PATCH |HTTP\/)/i.test(first);
      // 如果还没收到足够数据（比如只收到 1 个字节），等下一包；否则分流
      if (!isHttp && first.length < 2) return;
      clearTimeout(timer);
      sock.removeListener('data', onData);
      sock.pause();
      const head = Buffer.concat(buf); buf = null;
      const up = net.connect(isHttp ? o.httpPort : o.javaPort, '127.0.0.1');
      up.on('error', () => { try { sock.destroy(); } catch (e) {} });
      sock.on('error', () => { try { up.destroy(); } catch (e) {} });
      up.on('connect', () => { up.write(head); sock.pipe(up); up.pipe(sock); sock.resume(); });
    };
    sock.on('data', onData);
  });
  srv.listen(o.port, host, () => console.log('TinyCat 单端口复用已启动: ' + host + ':' + o.port + '（HTTP→' + o.httpPort + ' / Java→' + o.javaPort + '）'));
  return srv;
}
module.exports = { start };
