import fs from 'node:fs';
const log = fs.readFileSync(process.argv[2], 'utf8').split(/\r?\n/);
const nominal = parseFloat(process.argv[3] || '44100');
const pts = [];
let underruns = null, firstFrame=null, lastFrame=null, startEpoch=null, endEpoch=null;
for (const line of log) {
  let m = line.match(/^(\d+\.\d+)\s+Position:\s+(\d+)\s+frames/);
  if (m) { pts.push([parseFloat(m[1]), parseInt(m[2],10)]); continue; }
  m = line.match(/^DRIFT_START\s+(\d+\.\d+)/); if (m) startEpoch=parseFloat(m[1]);
  m = line.match(/Underrun:\s*counted\s+(\d+)/); if (m) underruns = parseInt(m[1],10);
}
// drop the first few points (warm-up) and the first point at t where frame==0 jitter
const clean = pts.filter(p=>p[1] > 0);
// linear regression frame = a + b*wall
const n = clean.length;
const t0 = clean[0][0];
let sx=0,sy=0,sxx=0,sxy=0;
for (const [w,f] of clean){ const x=w-t0; sx+=x; sy+=f; sxx+=x*x; sxy+=x*f; }
const slope = (n*sxy - sx*sy)/(n*sxx - sx*sx);  // frames per second (device vs wall)
const intercept = (sy - slope*sx)/n;
// residual stddev for error estimate
let ss=0; for (const [w,f] of clean){ const x=w-t0; const pred=intercept+slope*x; ss+=(f-pred)**2; }
const resStd = Math.sqrt(ss/(n-2));
const spanT = clean[n-1][0]-clean[0][0];
// slope std error
const slopeSE = resStd / Math.sqrt(sxx - sx*sx/n);
const driftPpm = (slope/nominal - 1)*1e6;
const driftPpmSE = slopeSE/nominal*1e6;
firstFrame=clean[0][1]; lastFrame=clean[n-1][1];
const wallElapsed = clean[n-1][0]-clean[0][0];
const frameDelta = lastFrame-firstFrame;
console.log(JSON.stringify({
  points: n, wallSpanSec: +spanT.toFixed(2),
  firstFrame, lastFrame, frameDelta,
  nominalRateHz: nominal,
  measuredDeviceRateHz: +slope.toFixed(4),
  deviceVsWallDriftPpm: +driftPpm.toFixed(2),
  driftPpmStdErr: +driftPpmSE.toFixed(2),
  residualStdFrames: +resStd.toFixed(1),
  meanAbsFramesPerPoint: +(resStd).toFixed(1),
  naiveRateFromEndpoints: +((frameDelta/wallElapsed)).toFixed(4),
  underrunsDuringRun: underruns===null?0:underruns,
  note: "Position frames are device frames consumed (OutputStats::frames_played) mapped 1:1 at 44.1k; slope vs wall = device-crystal vs PC-QPC drift"
}, null, 2));
