// CPU busy-loop loader for stress tests. Runs for <seconds> then exits.
// Launched as `node cpu_loader.js <seconds>` (a space-free path + a numeric arg)
// to avoid the Windows PowerShell Start-Process bug where an unquoted `-e "<script>"`
// string with spaces is split into broken args and the loader exits immediately.
const seconds = parseInt(process.argv[2] || '60', 10);
const end = Date.now() + seconds * 1000;
let x = 0;
while (Date.now() < end) {
  // a tight FP loop; the modulo check keeps the Date.now() cost amortised
  for (let i = 0; i < 100000; i++) { x += Math.sqrt(Math.random() * 1e9); }
}
process.exit(x >= 0 ? 0 : 0);
