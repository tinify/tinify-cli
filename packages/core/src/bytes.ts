const KB = 1_024;
const MB = 1_048_576;

/** Human-readable size. The unit is picked after rounding, so 1,048,575 B is "1.0 MB", not "1024 KB". */
export function formatBytes(bytes: number): string {
  if (bytes < 0) return `-${formatBytes(-bytes)}`;
  if (Math.round(bytes / KB) >= KB) return `${(bytes / MB).toFixed(1)} MB`;
  if (bytes >= KB) return `${Math.round(bytes / KB)} KB`;
  return `${bytes} B`;
}
