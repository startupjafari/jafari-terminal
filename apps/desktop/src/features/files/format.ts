export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} Б`;
  const units = ['КиБ', 'МиБ', 'ГиБ', 'ТиБ'];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

export function formatMode(mode: number | null | undefined): string {
  if (mode == null) return '';
  const bits = 'rwxrwxrwx';
  return [...bits].map((c, i) => (mode & (1 << (8 - i)) ? c : '-')).join('');
}

export function formatTime(secs: number | null | undefined): string {
  if (secs == null) return '';
  return new Date(secs * 1000).toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** Parses "755" / "0755" / "rwxr-xr-x" into mode bits; null if invalid. */
export function parseMode(input: string): number | null {
  const t = input.trim();
  if (/^0?[0-7]{3,4}$/.test(t)) return parseInt(t, 8) & 0o7777;
  if (/^[r-][w-][xsS-][r-][w-][xsS-][r-][w-][xtT-]$/.test(t)) {
    return [...t].reduce(
      (m, c, i) => (c !== '-' && c !== 'S' && c !== 'T' ? m | (1 << (8 - i)) : m),
      0,
    );
  }
  return null;
}

/**
 * Time left of a transfer at its current speed: «12 с», «3 мин», «1 ч 05 мин»;
 * empty when unknown (no speed yet, nothing left).
 */
export function formatEta(left: number, bytesPerSec: number): string {
  if (!(bytesPerSec > 0) || !(left > 0)) return '';
  const secs = Math.ceil(left / bytesPerSec);
  if (secs < 60) return `${secs} с`;
  const min = Math.round(secs / 60);
  if (min < 60) return `${min} мин`;
  const h = Math.floor(min / 60);
  return `${h} ч ${String(min % 60).padStart(2, '0')} мин`;
}
