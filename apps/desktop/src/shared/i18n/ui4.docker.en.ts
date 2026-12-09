// Унификация UI v4, агент «docker». Разворачивается в en.ts одним блоком.

export const ui4DockerEn = {
  'ui4.docker.resetFilter': 'Reset filter',
  'ui4.docker.noMatchHint': 'No row matches the search and filters.',
  'ui4.docker.err.missing': 'Docker is not installed on the server',
  'ui4.docker.err.missingHint':
    'The docker command was not found. Install Docker Engine or check the user’s PATH.',
  'ui4.docker.err.daemonDown': 'The Docker daemon is not running',
  'ui4.docker.err.daemonDownHint':
    'The docker client is there, but the service does not answer. Start it (systemctl start docker) and retry.',
  'ui4.docker.err.composeMissing': 'Docker Compose v2 is not installed',
  'ui4.docker.err.composeMissingHint':
    'The docker compose command is not available: install the Compose v2 plugin.',
  'ui4.docker.err.permission': 'No access to Docker',
  'ui4.docker.cl.analyzing': 'Analysing what each cleanup would remove…',
};
