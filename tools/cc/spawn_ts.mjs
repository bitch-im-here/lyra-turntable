// spawn_ts.mjs <logfile> <exe> <args...> : run a process, prefix each stdout
// line with ms-since-spawn, write to <logfile>. Used to time engine events
// (e.g. gap between a "[script] ...Seek..." line and the next "Position:").
import { spawn } from 'node:child_process';
import fs from 'node:fs';
const [, , logfile, exe, ...args] = process.argv;
const t0 = performance.now();
const out = fs.createWriteStream(logfile);
const p = spawn(exe, args, { windowsHide: true });
let buf = '';
p.stdout.on('data', d => {
  buf += d.toString();
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).replace(/\r$/, '');
    buf = buf.slice(i + 1);
    out.write(`${(performance.now() - t0).toFixed(1)}\t${line}\n`);
  }
});
p.on('close', c => { if (buf) out.write(`${(performance.now() - t0).toFixed(1)}\t${buf}\n`); out.end(); process.exit(c ?? 0); });
