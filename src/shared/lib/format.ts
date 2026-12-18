/** Format a duration in seconds as `m:ss` or `h:mm:ss`. */
export function fmt(seconds: number): string {
  if (!isFinite(seconds) || seconds < 0) seconds = 0;
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const x = Math.floor(seconds % 60);
  return (h ? h + ":" + String(m).padStart(2, "0") : String(m)) + ":" + String(x).padStart(2, "0");
}

/** Final path component (with extension), used for file labels and Soulseek paths. */
export function fileName(path: string): string {
  const m = path.split(/[\\/]/).pop();
  return m && m.length ? m : path;
}

/** Final path component without its extension, used when naming imported playlists. */
export function fileStem(path: string): string {
  return fileName(path).replace(/\.[^.]+$/, "");
}
