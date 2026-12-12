import fs from 'node:fs';
const [,, goldenPath, capPath, bpfStr] = process.argv;
const bpf = parseInt(bpfStr||'4',10);
const golden = fs.readFileSync(goldenPath);
const cap = fs.readFileSync(capPath);
// find first non-silent frame in capture (any byte != 0 within a frame)
function firstNonSilent(buf){
  for (let i=0;i+bpf<=buf.length;i+=bpf){
    let nz=false; for(let k=0;k<bpf;k++){ if(buf[i+k]!==0){nz=true;break;} }
    if(nz) return i;
  }
  return -1;
}
const capStart = firstNonSilent(cap);
// signature: 8192 frames starting a bit after capStart (skip ramp)
const sigFrames = 8192;
const sigOff = capStart + 2000*bpf;
const sig = cap.subarray(sigOff, sigOff + sigFrames*bpf);
const gOff = golden.indexOf(sig);
let result = { capBytes: cap.length, goldenBytes: golden.length, capFirstNonSilentByte: capStart, signatureFoundInGoldenAtByte: gOff };
if (gOff < 0){
  result.verdict = 'NO_ALIGNMENT';
  console.log(JSON.stringify(result,null,2)); process.exit(1);
}
// align: capture[sigOff] corresponds to golden[gOff]
const capAlignStart = sigOff;
const goldenAlignStart = gOff;
const overlap = Math.min(cap.length - capAlignStart, golden.length - goldenAlignStart);
let firstDiff = -1;
for (let i=0;i<overlap;i++){ if(cap[capAlignStart+i]!==golden[goldenAlignStart+i]){ firstDiff=i; break; } }
result.overlapBytes = overlap;
result.overlapFrames = Math.floor(overlap/bpf);
result.firstDiffByte = firstDiff;
result.bitIdentical = (firstDiff === -1);
result.verdict = (firstDiff === -1) ? 'BIT-IDENTICAL' : 'DIFFERS';
console.log(JSON.stringify(result,null,2));
process.exit(firstDiff===-1?0:1);
