import type { ArchiveFormat, ArchiveType, ServerCapabilities } from '@jafari-terminal/shared-types';

/**
 * Archive rules of the file manager (ТЗ §5), the same as the core's
 * (`remote::system::archive`): types by name, what the server can make.
 */

const SUFFIXES: [string, ArchiveType][] = [
  ['.tar.gz', 'tarGz'],
  ['.tgz', 'tarGz'],
  ['.tar.bz2', 'tarBz2'],
  ['.tbz2', 'tarBz2'],
  ['.tbz', 'tarBz2'],
  ['.tar.xz', 'tarXz'],
  ['.txz', 'tarXz'],
  ['.tar', 'tar'],
  ['.zip', 'zip'],
];

export function archiveTypeOf(name: string): ArchiveType | null {
  const n = name.toLowerCase();
  for (const [s, k] of SUFFIXES) if (n.endsWith(s) && n.length > s.length) return k;
  return null;
}

/** The name without its archive suffix: `site.tar.gz` → `site`. */
export function stem(name: string): string {
  const n = name.toLowerCase();
  for (const [s] of SUFFIXES)
    if (n.endsWith(s) && n.length > s.length) return name.slice(0, -s.length);
  return name;
}

const EXT: Record<ArchiveFormat, string> = { tarGz: '.tar.gz', tar: '.tar', zip: '.zip' };

/** Formats the server can create (tar.gz needs gzip; zip needs Info-ZIP zip). */
export function formatsOf(caps: ServerCapabilities): ArchiveFormat[] {
  const out: ArchiveFormat[] = [];
  if (caps.tools.includes('tar')) {
    if (caps.tools.includes('gzip')) out.push('tarGz');
    out.push('tar');
  }
  if (caps.tools.includes('zip')) out.push('zip');
  return out;
}

/** A default archive name: one item's own name, else `archive`. */
export function archiveName(names: readonly string[], format: ArchiveFormat): string {
  const base = names.length === 1 ? stem(names[0]!).replace(/^\.+/, '') || 'archive' : 'archive';
  return `${base}${EXT[format]}`;
}

export function joinPath(dir: string, name: string): string {
  return dir.endsWith('/') ? `${dir}${name}` : `${dir}/${name}`;
}

/** Where an archive unpacks by default: a folder named after it, beside it. */
export function extractDir(dir: string, name: string): string {
  return joinPath(dir, stem(name) || 'extracted');
}
