import fs from 'node:fs';
const [,, goldenPath, capPath] = process.argv;
const g = fs.readFileSync(goldenPath), c = fs.readFileSync(capPath);
// read as int16 LE stereo -> left channel arrays
function left(buf, maxFrames){ const n=Math.min(maxFrames, Math.floor(buf.length/4)); const a=new Int16Array(n); for(let i=0;i<n;i++) a[i]=buf.readInt16LE(i*4); return a; }
const G = left(g, g.length/4);
const C = left(c, c.length/4);
// find first non-silent in C
let cs=0; for(;cs<C.length;cs++) if(C[cs]!==0) break;
// take a window from C
const W=2000; const cwin = C.subarray(cs+500, cs+500+W);
// slide over G to find best normalized cross-correlation
let best={off:-1, ncc:-2};
for(let off=0; off+W<=G.length; off+=1){
  let dot=0,ng=0,nc=0;
  for(let i=0;i<W;i++){ const gg=G[off+i], cc=cwin[i]; dot+=gg*cc; ng+=gg*gg; nc+=cc*cc; }
  if(ng>0&&nc>0){ const ncc=dot/Math.sqrt(ng*nc); if(ncc>best.ncc){best={off,ncc};} }
  if(off>300000) break; // limit search ~6.8s
}
// at best offset, estimate scale and residual
let num=0,den=0,maxabs=0,exact=true,ndiff=0;
if(best.off>=0){
  for(let i=0;i<W;i++){ const gg=G[best.off+i], cc=cwin[i]; num+=gg*cc; den+=gg*gg; }
  const scale=den>0?num/den:0;
  for(let i=0;i<W;i++){ const d=cwin[i]-G[best.off+i]; if(d!==0){exact=false;ndiff++;} if(Math.abs(d)>maxabs)maxabs=Math.abs(d); }
  console.log(JSON.stringify({capFirstNonSilentFrame:cs, bestOffsetFrame:best.off, ncc:+best.ncc.toFixed(6), estScale:+scale.toFixed(5), exactMatchWindow:exact, samplesDifferingInWindow:ndiff, maxAbsDiffLSB:maxabs, windowFrames:W},null,2));
} else console.log("no corr");
