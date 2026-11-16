import http from 'http';
const HDHR_HOST = process.argv[2] ?? '192.168.0.49';
const TS = 188, SYNC = 0x47;
const pids = new Map();
let buf = Buffer.alloc(0);
const req = http.get(`http://${HDHR_HOST}:5004/auto/v1`, res => {
  setTimeout(() => req.destroy(), 5000);
  res.on('data', chunk => {
    buf = Buffer.concat([buf, chunk]);
    const n = Math.floor(buf.length / TS);
    for (let i = 0; i < n; i++) {
      const o = i * TS;
      if (buf[o] !== SYNC) continue;
      const pid = ((buf[o+1] & 0x1F) << 8) | buf[o+2];
      pids.set(pid, (pids.get(pid) ?? 0) + 1);
    }
    buf = buf.slice(n * TS);
  });
  res.on('close', () => {
    const sorted = [...pids.entries()].sort((a,b) => b[1]-a[1]);
    console.log('PIDs seen (top 30):');
    sorted.slice(0,30).forEach(([p,c]) => console.log(` 0x${p.toString(16).padStart(4,'0')} (${p}): ${c} packets`));
    console.log(`\nEIT PID 0x0012 present: ${pids.has(0x12)}`);
    console.log(`PAT PID 0x0000 present: ${pids.has(0x00)}`);
    console.log(`NIT PID 0x0010 present: ${pids.has(0x10)}`);
  });
});
req.on('error', e => console.error(e.message));
