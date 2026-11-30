// 现场报文接入：把 wire 形式的分片/回环字节还原为事件记录。
// 报文为换行分隔 JSON，信封 { channel, session, record }；分片边界没有消息含义。

import { connect } from 'node:net';

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

// fixtures/wire.json 形式：[[hex 分片, ...], ...]（每个连接一组分片）
export function decodeWireSessions(sessions) {
  const records = [];
  for (const chunks of sessions) {
    records.push(...decodeWireBytes(Buffer.from(chunks.join(''), 'hex')));
  }
  return records;
}

export function decodeWireBytes(bytes) {
  const records = [];
  for (const line of bytes.toString('utf8').split('\n')) {
    if (!line.trim()) continue;
    const envelope = JSON.parse(line);
    if (envelope.channel === 'events') records.push(envelope.record);
  }
  return records;
}

// 仅允许回环地址：现场重传只在环回上重放
export async function fetchWireBytes({ host = '127.0.0.1', port, timeout = 5000 } = {}) {
  if (!LOOPBACK.has(host)) throw new Error(`仅允许回环地址，得到 ${host}`);
  if (!Number.isInteger(port)) throw new Error('缺少端口');
  return new Promise((resolve, reject) => {
    const chunks = [];
    const socket = connect({ host, port });
    const timer = setTimeout(() => socket.destroy(new Error('读取超时')), timeout);
    socket.on('data', chunk => chunks.push(chunk));
    socket.on('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    socket.on('end', () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks));
    });
  });
}

// 依次重连 sessions 次，收齐全部事件记录
export async function fetchWireRecords({ host = '127.0.0.1', port, sessions = 1, timeout } = {}) {
  const records = [];
  for (let i = 0; i < sessions; i++) {
    records.push(...decodeWireBytes(await fetchWireBytes({ host, port, timeout })));
  }
  return records;
}
