/**
 * Which highlighting a file gets in the editor, by its name. Pure, so the
 * rules are tested apart from CodeMirror (which loads only with the editor).
 */
export type EditorLanguage =
  | 'json'
  | 'yaml'
  | 'xml'
  | 'sql'
  | 'shell'
  | 'nginx'
  | 'toml'
  | 'properties'
  | 'dockerfile'
  | 'plain';

const BY_EXT: Record<string, EditorLanguage> = {
  json: 'json',
  jsonc: 'json',
  json5: 'json',
  geojson: 'json',
  yml: 'yaml',
  yaml: 'yaml',
  xml: 'xml',
  xsd: 'xml',
  xsl: 'xml',
  svg: 'xml',
  plist: 'xml',
  csproj: 'xml',
  pom: 'xml',
  sql: 'sql',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  ksh: 'shell',
  toml: 'toml',
  ini: 'properties',
  cfg: 'properties',
  cnf: 'properties',
  conf: 'properties',
  properties: 'properties',
  env: 'properties',
  service: 'properties',
  timer: 'properties',
  socket: 'properties',
  desktop: 'properties',
};

const BY_NAME: Record<string, EditorLanguage> = {
  '.bashrc': 'shell',
  '.bash_profile': 'shell',
  '.bash_logout': 'shell',
  '.profile': 'shell',
  '.zshrc': 'shell',
  '.zprofile': 'shell',
  '.env': 'properties',
  '.gitconfig': 'properties',
  '.editorconfig': 'properties',
  'nginx.conf': 'nginx',
  dockerfile: 'dockerfile',
  containerfile: 'dockerfile',
  'docker-compose.yml': 'yaml',
};

/** The file's highlighting; `plain` when unknown. */
export function languageOf(fileName: string, path = ''): EditorLanguage {
  const name = fileName.toLowerCase();
  if (BY_NAME[name]) return BY_NAME[name];
  if (name.startsWith('dockerfile.') || name.endsWith('.dockerfile')) return 'dockerfile';
  // Anything under an nginx config folder is nginx syntax, whatever its extension.
  if (/\/nginx\/.*\.conf$/.test(path.toLowerCase())) return 'nginx';
  if (name.startsWith('.env.')) return 'properties';
  const dot = name.lastIndexOf('.');
  if (dot > 0) return BY_EXT[name.slice(dot + 1)] ?? 'plain';
  return 'plain';
}

export const LANGUAGE_LABELS: Record<EditorLanguage, string> = {
  json: 'JSON',
  yaml: 'YAML',
  xml: 'XML',
  sql: 'SQL',
  shell: 'Shell',
  nginx: 'nginx',
  toml: 'TOML',
  properties: 'INI / conf',
  dockerfile: 'Dockerfile',
  plain: 'Текст',
};

/** CRLF if the text uses it (the editor keeps the file's line endings). */
export function lineSeparatorOf(text: string): '\r\n' | '\n' {
  const crlf = text.indexOf('\r\n');
  if (crlf < 0) return '\n';
  const lf = text.indexOf('\n');
  return lf === crlf + 1 ? '\r\n' : '\n';
}
