import { describe, expect, it } from 'vitest';

import { parseLine } from './lexer';
import {
  matchCommandLine,
  normalizePath,
  resolvePath,
  unitName,
  VIZ_EXAMPLES,
  VIZ_KINDS,
} from './match';

const at = (cwd: string | null) => ({ cwd });
const m = (line: string, cwd: string | null = null) => matchCommandLine(line, at(cwd));

describe('lexer', () => {
  it('splits pipelines and lists, removes quotes', () => {
    const p = parseLine(
      `FOO='a b' docker ps --format "{{.Names}}" | grep -v x && echo 'ok' ; ls &`,
    )!;
    expect(p.map((x) => x.op)).toEqual([null, '&&', ';']);
    expect(p[0]!.commands).toHaveLength(2);
    expect(p[0]!.commands[0]!.assigns).toEqual([
      { name: 'FOO', value: { text: 'a b', dynamic: false, glob: false, tilde: false } },
    ]);
    expect(p[0]!.commands[0]!.words.map((w) => w.text)).toEqual([
      'docker',
      'ps',
      '--format',
      '{{.Names}}',
    ]);
  });

  it('drops redirections and their targets', () => {
    const p = parseLine('docker ps 2>/dev/null >out.txt 2>&1 </dev/null &>all')!;
    expect(p[0]!.commands[0]!.words.map((w) => w.text)).toEqual(['docker', 'ps']);
  });

  it('marks expansions, globs and tildes', () => {
    const w = parseLine('ls $HOME "$X" *.log ~/x \\*')![0]!.commands[0]!.words;
    expect(w.map((x) => [x.dynamic, x.glob, x.tilde])).toEqual([
      [false, false, false],
      [true, false, false],
      [true, false, false],
      [false, true, false],
      [false, false, true],
      [false, false, false],
    ]);
    expect(w[5]!.text).toBe('*');
  });

  it('gives up on what it cannot read for sure', () => {
    for (const bad of [
      'docker ps $(cat x)',
      'echo `id`',
      "echo 'unterminated",
      'echo "unterminated',
      'cat <<EOF',
      'diff <(ls a) <(ls b)',
      '(cd /tmp && ls -la)',
      '{ ls -la; }',
      'echo a{b,c}',
      'docker ps \\',
      'docker ps |',
      'docker ps &&',
      '&& docker ps',
      'case x in a) ;; esac',
      "echo $'\\x41'",
    ])
      expect(parseLine(bad), bad).toBeNull();
  });

  it('keeps comments out and reads escapes', () => {
    const p = parseLine('docker\\ ps # list them')!;
    expect(p[0]!.commands[0]!.words.map((w) => w.text)).toEqual(['docker ps']);
    expect(parseLine('# only a comment')).toEqual([]);
  });
});

describe('paths and units', () => {
  it('normalises and resolves', () => {
    expect(normalizePath('/a//b/./c/../d/')).toBe('/a/b/d');
    expect(normalizePath('/../..')).toBe('/');
    expect(resolvePath('logs', '/var')).toBe('/var/logs');
    expect(resolvePath('../etc', '/var')).toBe('/etc');
    expect(resolvePath('logs', null)).toBeNull();
    expect(resolvePath('/etc/nginx/', null)).toBe('/etc/nginx');
  });

  it('names units as systemd does', () => {
    expect(unitName('nginx')).toBe('nginx.service');
    expect(unitName('getty@tty1')).toBe('getty@tty1.service');
    expect(unitName('docker.socket')).toBe('docker.socket');
    expect(unitName('systemd-fsck@dev-disk-by\\x2duuid.service')).toBe(
      'systemd-fsck@dev-disk-by\\x2duuid.service',
    );
    expect(unitName('1234')).toBeNull();
    expect(unitName('nginx*')).toBeNull();
    expect(unitName('a b')).toBeNull();
  });
});

describe('the §23 table', () => {
  it.each([
    ['docker ps', 'docker.ps', { section: 'docker', tab: 'containers' }],
    ['docker ps -a --filter status=exited', 'docker.ps', { section: 'docker', tab: 'containers' }],
    ['docker container ls -a', 'docker.ps', { section: 'docker', tab: 'containers' }],
    ['docker images', 'docker.images', { section: 'docker', tab: 'images' }],
    ['docker image ls --digests', 'docker.images', { section: 'docker', tab: 'images' }],
    ['docker stats', 'docker.stats', { section: 'docker', tab: 'containers', stats: true }],
    [
      'docker stats --no-stream web',
      'docker.stats',
      { section: 'docker', tab: 'containers', stats: true, container: 'web' },
    ],
    ['htop', 'proc.top', { section: 'processes' }],
    ['top -o %MEM', 'proc.top', { section: 'processes', sort: 'memory' }],
    ['htop -s PERCENT_CPU', 'proc.top', { section: 'processes', sort: 'cpu' }],
    ['htop -p 4242', 'proc.top', { section: 'processes', pid: 4242 }],
    ['free -h', 'mem.free', { section: 'overview' }],
    ['free', 'mem.free', { section: 'overview' }],
    ['df -h', 'disk.df', { section: 'storage', tab: 'overview' }],
    ['df -hT /var', 'disk.df', { section: 'storage', tab: 'overview' }],
    ['ls -la /etc', 'files.ls', { section: 'files', path: '/etc' }],
    ['ss -tulpn', 'net.ports', { section: 'network', tab: 'ports' }],
    ['netstat -tulpn', 'net.ports', { section: 'network', tab: 'ports' }],
    ['systemctl list-units', 'svc.list', { section: 'services' }],
    ['systemctl list-units --type=service --state=running', 'svc.list', { section: 'services' }],
    ['systemctl', 'svc.list', { section: 'services' }],
    ['journalctl -f', 'logs.journal', { section: 'logs', source: { type: 'journal', unit: null } }],
    ['git diff', 'git.diff', { section: 'git', view: 'diff' }],
    [
      'openssl x509 -in /etc/ssl/certs/site.pem -noout -text',
      'certs.file',
      {
        section: 'certs',
        path: '/etc/ssl/certs/site.pem',
      },
    ],
    ['kubectl get pods', 'k8s.get', { section: 'k8s', kind: 'pods' }],
    ['crontab -l', 'sched.cron', { section: 'scheduler', tab: 'cron' }],
    ['ip addr', 'net.ip', { section: 'network', tab: 'overview' }],
  ])('%s', (line, kind, intent) => {
    expect(m(line)).toEqual(expect.objectContaining({ kind, intent }));
  });
});

describe('prefixes, pipes and lists', () => {
  it.each([
    ['sudo docker ps', 'docker.ps'],
    ['sudo -u deploy docker ps', 'docker.ps'],
    ['sudo -E -n docker ps', 'docker.ps'],
    ['sudo -- docker ps', 'docker.ps'],
    ['doas docker ps', 'docker.ps'],
    ['LANG=C df -h', 'disk.df'],
    ['env LC_ALL=C free -m', 'mem.free'],
    ['env -i PATHX=1 free', 'mem.free'],
    ['time docker images', 'docker.images'],
    ['nice -n 10 htop', 'proc.top'],
    ['nohup journalctl -f', 'logs.journal'],
    ['watch -n 1 docker ps', 'docker.ps'],
    ["watch -n1 'docker ps -a'", 'docker.ps'],
    ['timeout 5 docker stats', 'docker.stats'],
    ['stdbuf -oL journalctl -f -u nginx', 'logs.journal'],
    ['exec htop', 'proc.top'],
    ['command docker ps', 'docker.ps'],
    ['\\docker ps', 'docker.ps'],
    ['/usr/bin/docker ps', 'docker.ps'],
    ['docker ps | grep web', 'docker.ps'],
    ['docker ps -a | wc -l', 'docker.ps'],
    ['docker ps > /tmp/list.txt', 'docker.ps'],
    ['docker ps 2>&1 | less', 'docker.ps'],
    ['docker ps &', 'docker.ps'],
    ['echo start; docker ps', 'docker.ps'],
    ['clear && free -h', 'mem.free'],
    ['docker ps # what runs', 'docker.ps'],
    ['! docker ps', 'docker.ps'],
    ['sudo -i docker ps', 'docker.ps'],
  ])('%s', (line, kind) => {
    expect(m(line)?.kind).toBe(kind);
  });

  it('takes the first matching command of a list', () => {
    expect(m('df -h; free -h')?.kind).toBe('disk.df');
    expect(m('grep x y | docker ps')).toBeNull();
  });

  it.each([
    // aliases are not resolved
    'll',
    'k get pods',
    'dps',
    // a program of the same name elsewhere
    './docker ps',
    'bin/docker ps',
    // values we cannot know
    'docker ps $FILTER',
    'ls -la $DIR',
    'ls -la ~/projects',
    'ls -la *.log',
    'sudo -h host docker ps',
    'sudo -l',
    'env -C /srv docker ps',
    'env -S "docker ps"',
    'command -v docker',
    // retargeting environment
    'DOCKER_HOST=ssh://other docker ps',
    'KUBECONFIG=/tmp/k kubectl get pods',
    'env DOCKER_CONTEXT=x docker ps',
    'GIT_DIR=/x/.git git log',
    // not the commands we know
    'echo docker ps',
    'man docker',
    'docker',
    'docker run -it ubuntu',
    'docker rm -f web',
    'ps',
    'ls',
    'ls /etc',
    'top-secret',
    '',
    '   ',
  ])('no suggestion for %j', (line) => {
    expect(m(line)).toBeNull();
  });
});

describe('docker', () => {
  it('refuses another daemon', () => {
    expect(m('docker -H tcp://192.0.2.2:2375 ps')).toBeNull();
    expect(m('docker --host=unix:///x ps')).toBeNull();
    expect(m('docker --context prod ps')).toBeNull();
    expect(m('docker -c prod images')).toBeNull();
    expect(m('docker --log-level debug ps')?.kind).toBe('docker.ps');
    expect(m('docker --config /etc/docker ps')?.kind).toBe('docker.ps');
  });

  it('opens the container logs, details and the other tabs', () => {
    expect(m('docker logs -f --tail 100 web')).toEqual({
      kind: 'docker.logs',
      intent: { section: 'logs', source: { type: 'container', id: 'web' } },
      detail: 'web',
    });
    expect(m('docker logs -n 50 -f 3f2a9c1d')?.intent).toEqual({
      section: 'logs',
      source: { type: 'container', id: '3f2a9c1d' },
    });
    expect(m('docker logs')).toBeNull();
    expect(m('docker logs a b')).toBeNull();
    expect(m('docker container inspect web')?.intent).toEqual({
      section: 'docker',
      tab: 'containers',
      container: 'web',
    });
    // `docker inspect x` may be an image or a volume.
    expect(m('docker inspect web')).toBeNull();
    expect(m('docker top web')?.kind).toBe('docker.container');
    expect(m('docker volume ls')?.intent).toEqual({ section: 'docker', tab: 'volumes' });
    expect(m('docker network ls')?.intent).toEqual({ section: 'docker', tab: 'networks' });
    expect(m('docker system df -v')?.intent).toEqual({ section: 'docker', tab: 'cleanup' });
    expect(m('docker system prune')).toBeNull();
    expect(m('docker compose ps')?.intent).toEqual({ section: 'docker', tab: 'compose' });
    expect(m('docker compose -f prod.yml -p shop ps')?.kind).toBe('docker.compose');
    expect(m('docker-compose ls')?.kind).toBe('docker.compose');
    expect(m('docker compose up -d')).toBeNull();
    expect(m('docker stats a b')?.intent).toEqual({
      section: 'docker',
      tab: 'containers',
      stats: true,
    });
  });
});

describe('processes, memory, disks', () => {
  it('ps lists every process only with -e/-A/ax', () => {
    expect(m('ps aux')?.kind).toBe('proc.ps');
    expect(m('ps -ef')?.kind).toBe('proc.ps');
    expect(m('ps -eo pid,comm,%cpu --sort=-%cpu')?.kind).toBe('proc.ps');
    expect(m('ps axjf')?.kind).toBe('proc.ps');
    expect(m('ps -A')?.kind).toBe('proc.ps');
    expect(m('ps -p 1')?.intent).toEqual({ section: 'processes', pid: 1 });
    expect(m('ps -p 1,2')).toBeNull();
    expect(m('ps -u www-data')).toBeNull();
    expect(m('vmstat 1')?.kind).toBe('mem.free');
    expect(m('lsblk -f')?.kind).toBe('disk.df');
  });

  it('du needs a directory it can name', () => {
    expect(m('du -sh /var/log')?.intent).toEqual({
      section: 'storage',
      tab: 'analyze',
      path: '/var/log',
    });
    expect(m('du -h -d 1 /srv')?.intent).toMatchObject({ path: '/srv' });
    expect(m('du -sh')).toBeNull();
    expect(m('du -sh', '/home/me')?.intent).toMatchObject({ path: '/home/me' });
    expect(m('du -sh /var/*')).toBeNull();
    expect(m('ncdu /')?.intent).toMatchObject({ path: '/' });
    expect(m('ncdu -f scan.json')).toBeNull();
  });
});

describe('files', () => {
  it('a long listing of one known directory', () => {
    expect(m('ls -la', '/var/www')?.intent).toEqual({ section: 'files', path: '/var/www' });
    expect(m('ls -l -a ..', '/var/www')?.intent).toEqual({ section: 'files', path: '/var' });
    expect(m('ls -lah --color=auto /etc/nginx/')?.intent).toEqual({
      section: 'files',
      path: '/etc/nginx',
    });
    expect(m("ls -la '/srv/my site'")?.intent).toEqual({ section: 'files', path: '/srv/my site' });
    expect(m('ls -la "/srv/my site"')?.detail).toBe('/srv/my site');
    expect(m('ls --format=long /opt')?.intent).toEqual({ section: 'files', path: '/opt' });
    expect(m('ls -la -I "*.tmp" /opt')?.intent).toEqual({ section: 'files', path: '/opt' });
    expect(m('ls -ld /etc/nginx')?.intent).toEqual({
      section: 'files',
      path: '/etc',
      select: 'nginx',
    });
    // Unknown directory, several operands, a glob: nothing.
    expect(m('ls -la')).toBeNull();
    expect(m('ls -la src')).toBeNull();
    expect(m('ls -la /etc /var')).toBeNull();
  });

  it('follows cd only when the next step depends on it', () => {
    expect(m('cd /srv/app && ls -la')?.intent).toEqual({ section: 'files', path: '/srv/app' });
    expect(m('cd releases && ls -la', '/srv')?.intent).toEqual({
      section: 'files',
      path: '/srv/releases',
    });
    // `;`: the cd may have failed.
    expect(m('cd /srv/app; ls -la')).toBeNull();
    expect(m('cd /srv/app; ls -la', '/home')).toBeNull();
    expect(m('cd ~/app && ls -la')).toBeNull();
    expect(m('cd - && ls -la', '/x')).toBeNull();
    // Something else ran first: it may have changed the directory.
    expect(m('source .env && ls -la', '/srv')).toBeNull();
    expect(m('proj && git status', '/srv')?.intent).toEqual({ section: 'git', view: 'changes' });
    expect(m('cd $APP && ls -la', '/srv')).toBeNull();
    expect(m('sudo --chdir=/x ls -la /etc')).toBeNull();
    expect(m('sudo -D /x ls -la /etc')).toBeNull();
    expect(m('cd /a && cd b && git status')?.intent).toEqual({
      section: 'git',
      repo: '/a/b',
      view: 'changes',
    });
  });
});

describe('network', () => {
  it('ports and interfaces', () => {
    expect(m('ss -ltn')?.kind).toBe('net.ports');
    expect(m('sudo ss -tulpn')?.kind).toBe('net.ports');
    expect(m('ss -N other -tl')).toBeNull();
    expect(m('netstat -rn')?.kind).toBe('net.ip');
    expect(m('lsof -i :8080')?.intent).toEqual({ section: 'network', tab: 'ports', port: 8080 });
    expect(m('lsof -i tcp:443 -P -n')?.intent).toEqual({
      section: 'network',
      tab: 'ports',
      port: 443,
    });
    expect(m('lsof -i')?.intent).toEqual({ section: 'network', tab: 'ports' });
    expect(m('lsof /var/log/syslog')).toBeNull();
    for (const l of [
      'ip a',
      'ip -br a',
      'ip -4 addr show dev eth0',
      'ip link',
      'ip ro',
      'ip -c route show',
      'ip r get 203.0.113.1',
      'ifconfig',
      'ifconfig eth0',
    ])
      expect(m(l)?.kind, l).toBe('net.ip');
    for (const l of [
      'ip netns exec x ip a',
      'ip -n blue a',
      'ip neigh',
      'ip addr add 192.0.2.2/24 dev eth0',
      'ip link set eth0 down',
      'ifconfig eth0 up',
      'ip',
    ])
      expect(m(l), l).toBeNull();
  });
});

describe('systemd and logs', () => {
  it('services and units', () => {
    expect(m('systemctl status nginx')).toEqual({
      kind: 'svc.unit',
      intent: { section: 'services', unit: 'nginx.service' },
      detail: 'nginx.service',
    });
    expect(m('sudo systemctl restart php8.3-fpm')?.intent).toEqual({
      section: 'services',
      unit: 'php8.3-fpm.service',
    });
    expect(m('systemctl status')?.intent).toEqual({ section: 'services' });
    expect(m('systemctl --failed')?.kind).toBe('svc.list');
    expect(m('systemctl list-unit-files --type=service')?.kind).toBe('svc.list');
    expect(m('systemctl list-timers --all')?.intent).toEqual({
      section: 'scheduler',
      tab: 'timers',
    });
    expect(m('systemctl list-units -t timer')?.intent).toEqual({
      section: 'scheduler',
      tab: 'timers',
    });
    expect(m('systemctl --user status app')).toBeNull();
    expect(m('systemctl -H web2 status nginx')).toBeNull();
    expect(m('systemctl status nginx mysql')).toBeNull();
    expect(m('systemctl status 1234')).toBeNull();
    expect(m('systemctl daemon-reload')).toBeNull();
    expect(m('systemctl reboot')).toBeNull();
  });

  it('journal', () => {
    expect(m('journalctl -fu nginx')?.intent).toEqual({
      section: 'logs',
      source: { type: 'journal', unit: 'nginx.service' },
    });
    expect(m('journalctl -u ssh -f -n 100')?.intent).toEqual({
      section: 'logs',
      source: { type: 'journal', unit: 'ssh.service' },
    });
    expect(m('journalctl --unit=cron.service --since today')?.detail).toBe('cron.service');
    expect(m('journalctl -n -f')?.intent).toEqual({
      section: 'logs',
      source: { type: 'journal', unit: null },
    });
    expect(m('journalctl -xe')?.kind).toBe('logs.journal');
    expect(m('journalctl _SYSTEMD_UNIT=nginx.service')?.detail).toBe('nginx.service');
    expect(m('journalctl -u a -u b')).toBeNull();
    expect(m('journalctl -k')).toBeNull();
    expect(m('journalctl --user -f')).toBeNull();
    expect(m('journalctl -D /var/log/journal/remote -f')).toBeNull();
    expect(m('journalctl -M container1 -f')).toBeNull();
    expect(m('journalctl _PID=1')).toBeNull();
    expect(m("journalctl -u 'nginx*'")).toBeNull();
  });

  it('tail -f', () => {
    expect(m('tail -f /var/log/nginx/error.log')?.intent).toEqual({
      section: 'logs',
      source: { type: 'file', path: '/var/log/nginx/error.log' },
    });
    expect(m('tail -n 200 -F app.log', '/srv/app/logs')?.intent).toEqual({
      section: 'logs',
      source: { type: 'file', path: '/srv/app/logs/app.log' },
    });
    expect(m('sudo tail --follow=name /var/log/syslog')?.kind).toBe('logs.tail');
    expect(m('tail /var/log/syslog')).toBeNull();
    expect(m('tail -f app.log')).toBeNull();
    expect(m('tail -f a.log b.log')).toBeNull();
  });
});

describe('git, certificates, kubernetes, cron, firewall, packages', () => {
  it('git', () => {
    expect(m('git status', '/srv/app')).toEqual({
      kind: 'git.status',
      intent: { section: 'git', repo: '/srv/app', view: 'changes' },
      detail: '/srv/app',
    });
    expect(m('git log --oneline -20')?.intent).toEqual({ section: 'git', view: 'log' });
    expect(m('git -C /srv/app diff --stat')?.intent).toEqual({
      section: 'git',
      repo: '/srv/app',
      view: 'diff',
    });
    expect(m('git --no-pager -c color.ui=never show HEAD')?.kind).toBe('git.log');
    expect(m('git --git-dir=/x/.git log')).toBeNull();
    expect(m('git -C rel status')).toBeNull();
    expect(m('git push')).toBeNull();
    expect(m('git commit -m "x"')).toBeNull();
  });

  it('openssl', () => {
    expect(m('openssl x509 -in cert.pem -noout -dates', '/etc/ssl')?.intent).toEqual({
      section: 'certs',
      path: '/etc/ssl/cert.pem',
    });
    expect(
      m('openssl x509 -noout -text -in /etc/letsencrypt/live/shop.example/cert.pem')?.detail,
    ).toBe('/etc/letsencrypt/live/shop.example/cert.pem');
    expect(m('openssl x509 -in cert.pem')).toBeNull();
    expect(m('openssl x509 -in /a.pem -out /b.der -outform DER')).toBeNull();
    expect(m('openssl x509 -req -in a.csr -signkey k.pem', '/x')).toBeNull();
    expect(m('openssl s_client -connect example.com:443 -servername example.com')).toEqual({
      kind: 'certs.remote',
      intent: { section: 'certs', host: 'example.com', port: 443 },
      detail: 'example.com:443',
    });
    // Unquoted, `[::1]` is a glob for the shell: quoted it is certain.
    expect(m('openssl s_client -connect [::1]:8443')).toBeNull();
    expect(m("openssl s_client -connect '[::1]:8443'")?.intent).toEqual({
      section: 'certs',
      host: '::1',
      port: 8443,
    });
    expect(m('openssl s_client -connect example.com')).toBeNull();
    expect(m('openssl s_client -connect example.com:99999')).toBeNull();
    expect(m('openssl genrsa 2048')).toBeNull();
  });

  it('kubectl', () => {
    expect(m('kubectl get po -n kube-system')).toEqual({
      kind: 'k8s.get',
      intent: { section: 'k8s', kind: 'pods', namespace: 'kube-system' },
      detail: 'kube-system · po',
    });
    expect(m('kubectl -n prod get deploy/web -o yaml')?.intent).toEqual({
      section: 'k8s',
      kind: 'deployments',
      namespace: 'prod',
      name: 'web',
    });
    expect(m('kubectl describe pod web-6d4cf56db6-abcde --namespace=shop')?.intent).toEqual({
      section: 'k8s',
      kind: 'pods',
      namespace: 'shop',
      name: 'web-6d4cf56db6-abcde',
    });
    expect(m('kubectl get pods -A -o wide')?.intent).toEqual({ section: 'k8s', kind: 'pods' });
    expect(m('kubectl get svc,ing -n web')?.intent).toEqual({ section: 'k8s', namespace: 'web' });
    expect(m('kubectl get all')?.intent).toEqual({ section: 'k8s' });
    expect(m('kubectl get nodes')?.intent).toEqual({ section: 'k8s', kind: 'nodes' });
    expect(m('kubectl get pvc')?.intent).toEqual({
      section: 'k8s',
      kind: 'persistentVolumeClaims',
    });
    expect(m('kubectl get statefulsets.apps')?.intent).toEqual({
      section: 'k8s',
      kind: 'statefulSets',
    });
    expect(m('kubectl top pods')?.intent).toEqual({ section: 'k8s', kind: 'pods' });
    expect(m('kubectl --context staging get cj')?.intent).toEqual({
      section: 'k8s',
      kind: 'cronJobs',
      context: 'staging',
    });
    expect(m('kubectl logs -f web-1 -c app -n prod')?.intent).toEqual({
      section: 'k8s',
      kind: 'pods',
      namespace: 'prod',
      name: 'web-1',
    });
    expect(m('kubectl logs deploy/api --tail=50')?.intent).toEqual({
      section: 'k8s',
      kind: 'deployments',
      name: 'api',
    });
    expect(m('kubectl --kubeconfig /tmp/k get pods')).toBeNull();
    expect(m('kubectl get pods --server https://x')).toBeNull();
    expect(m('kubectl get widgets')).toBeNull();
    expect(m('kubectl get')).toBeNull();
    expect(m('kubectl top deploy')).toBeNull();
    expect(m('kubectl delete pod web-1')).toBeNull();
    expect(m('kubectl get pods -n Bad_NS')).toBeNull();
  });

  it('crontab, firewall, packages', () => {
    expect(m('crontab -l')?.kind).toBe('sched.cron');
    expect(m('sudo crontab -u www-data -l')?.kind).toBe('sched.cron');
    expect(m('crontab -e')?.kind).toBe('sched.cron');
    expect(m('crontab -r')).toBeNull();
    expect(m('crontab mycron.txt')).toBeNull();
    for (const l of [
      'sudo ufw status verbose',
      'iptables -L -n -v',
      'iptables -t nat -S',
      'sudo nft list ruleset',
      'firewall-cmd --list-all',
      'iptables-save',
    ])
      expect(m(l)?.kind, l).toBe('fw.rules');
    for (const l of [
      'ufw allow 22',
      'iptables -A INPUT -j DROP',
      'nft -f rules.nft',
      'firewall-cmd --add-port=80/tcp',
    ])
      expect(m(l), l).toBeNull();
    expect(m('dpkg -l')?.intent).toEqual({ section: 'packages' });
    expect(m('dpkg -l nginx')?.intent).toEqual({ section: 'packages', name: 'nginx' });
    expect(m("dpkg -l 'nginx*'")).toBeNull();
    expect(m('apt list --upgradable')?.kind).toBe('pkg.list');
    expect(m('apt list --installed openssl')?.intent).toEqual({
      section: 'packages',
      name: 'openssl',
    });
    expect(m('rpm -qa')?.kind).toBe('pkg.list');
    expect(m('apk info')?.kind).toBe('pkg.list');
    expect(m('apt install nginx')).toBeNull();
  });
});

describe('kinds', () => {
  it('every kind has an example', () => {
    for (const k of VIZ_KINDS) expect(VIZ_EXAMPLES[k]).toBeTruthy();
    // Kinds are stored in the settings: [A-Za-z0-9._-], at most 40 (settings.rs).
    for (const k of VIZ_KINDS) expect(k).toMatch(/^[A-Za-z0-9._-]{1,40}$/);
  });

  it('long or odd lines do not throw', () => {
    expect(m('docker ps '.repeat(1000))).toBeNull();
    expect(() => m('\u0000\u001b[A docker ps')).not.toThrow();
  });
});
