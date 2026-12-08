// UI-рефакторинг v3, агент Docker. Разворачивается в ru.ts одним блоком.

export const ui3DockerRu = {
  // ── общая шапка ──
  'ui3.docker.info': 'Docker {version} · запущено {running} из {total}',
  'ui3.docker.info.counts':
    'Контейнеры: работают {running}, на паузе {paused}, остановлены {stopped} · образы: {images}',
  'ui3.docker.info.storage': 'Хранилище: {driver}, {root}',
  'ui3.docker.noCompose': 'Docker Compose v2 не установлен',
  'ui3.docker.priv.label': 'Режим прав Docker',
  'ui3.docker.priv.none': 'без sudo',
  'ui3.docker.priv.sudo': 'sudo',
  'ui3.docker.priv.root': 'root',
  'ui3.docker.priv.noneHint':
    'Команды Docker выполняются от пользователя сессии через сокет демона. Доступ к демону Docker сам по себе равносилен правам root на этом сервере: «без sudo» не значит «без повышенных прав».',
  'ui3.docker.priv.sudoHint':
    'Команды Docker выполняются через sudo, то есть с правами root. Пароль sudo, если он нужен, хранится только в памяти до закрытия сессии.',
  'ui3.docker.priv.rootHint':
    'Сессия открыта под root: команды Docker выполняются с полными правами на сервере.',
  'ui3.docker.andMore': 'и ещё {n}',
  'ui3.docker.noMatch': 'Ничего не найдено',
  'ui3.docker.detailsPanel': 'Панель сведений',
  'ui3.docker.details': 'Сведения',
  'ui3.docker.groupCompose': 'Группировать по Compose-проектам',
  'ui3.docker.yes': 'да',
  'ui3.docker.no': 'нет',

  // ── контейнеры ──
  'ui3.docker.c.filter': 'Имя, образ, статус, порт, проект',
  'ui3.docker.c.group': 'Compose: {project}',
  'ui3.docker.c.command': 'Команда',
  'ui3.docker.c.created': 'Создан',
  'ui3.docker.c.imageId': 'ID образа',
  'ui3.docker.c.mounts': 'Монтирования',
  'ui3.docker.c.liveStats': 'Живая нагрузка (docker stats)',
  'ui3.docker.c.load': 'Нагрузка',
  'ui3.docker.c.pick': 'Выберите контейнер, чтобы увидеть сведения',
  'ui3.docker.c.many': 'Выбрано контейнеров: {n}',
  'ui3.docker.c.noStats.notRunning': 'контейнер не запущен',
  'ui3.docker.c.noStats.off': 'сбор нагрузки выключен',
  'ui3.docker.c.noStats.waiting': 'ждём первого замера docker stats',
  'ui3.docker.c.note.stop':
    'Контейнеры {names} получат SIGTERM и остановятся; их сервисы станут недоступны.',
  'ui3.docker.c.note.restart':
    'Контейнеры {names} будут остановлены и запущены снова; во время перезапуска сервисы недоступны.',
  'ui3.docker.c.note.pause':
    'Все процессы в контейнерах {names} будут заморожены до возобновления; сервисы перестанут отвечать.',
  'ui3.docker.c.note.kill':
    'Процессы в контейнерах {names} получат SIGKILL без корректного завершения — несохранённые данные пропадут.',
  'ui3.docker.c.note.remove':
    'Контейнеры {names} будут удалены вместе с их файловой системой и журналом — это необратимо. Именованные тома останутся.',
  'ui3.docker.c.note.removeForce':
    'Работающие контейнеры будут сначала принудительно остановлены (SIGKILL).',
  'ui3.docker.c.note.removeVolumes':
    'Анонимные тома этих контейнеров тоже будут удалены — данные в них не восстановить.',

  // ── образы ──
  'ui3.docker.i.toolbar': 'Действия с образами',
  'ui3.docker.i.filter': 'Репозиторий, тег, ID, контейнер',
  'ui3.docker.i.id': 'ID образа',
  'ui3.docker.i.state': 'Состояние',
  'ui3.docker.i.inUse': 'используется',
  'ui3.docker.i.dangling': 'без тега',
  'ui3.docker.i.untagged': 'Без репозитория и тега',
  'ui3.docker.i.groupRepo': 'Группировать по репозиториям',
  'ui3.docker.i.copyRef': 'Копировать имя:тег',
  'ui3.docker.i.unusedNote':
    'Показаны образы, из которых не создан ни один контейнер ({n}). Неиспользуемый — не значит ненужный: такой образ может понадобиться для отката или следующего запуска.',
  'ui3.docker.i.note.remove':
    'Будут сняты теги {refs}. Слои образа удаляются, только если на них больше не ссылаются другие теги и контейнеры.',
  'ui3.docker.i.note.used':
    'Образ {ref} используют контейнеры: {containers}. Пока они существуют, Docker откажет в удалении.',
  'ui3.docker.i.note.usedForce':
    'Образ {ref} используют контейнеры: {containers}. С --force тег будет снят, а контейнеры останутся без имени образа — пересоздать их без повторной загрузки не получится.',
  'ui3.docker.i.note.push':
    'Образ {ref} будет опубликован в реестре и станет доступен всем, у кого есть доступ к этому реестру.',

  // ── тома ──
  'ui3.docker.v.toolbar': 'Действия с томами',
  'ui3.docker.v.filter': 'Имя, контейнер, проект',
  'ui3.docker.v.copyName': 'Копировать имя',
  'ui3.docker.v.attached': 'подключён',
  'ui3.docker.v.detached': 'не подключён',
  'ui3.docker.v.detachedHint':
    'Ни один контейнер не монтирует том — это не значит, что данные в нём не нужны.',
  'ui3.docker.v.sizeUnknown':
    'Размер не считался: нажмите «Посчитать размеры» (docker system df -v)',
  'ui3.docker.v.sizeUnknownShort': 'не считался',
  'ui3.docker.v.sizesNote':
    'Размеры томов не считаются сами: «Посчитать размеры» запускает docker system df -v, на больших томах это занимает время.',
  'ui3.docker.v.pick': 'Выберите том, чтобы увидеть сведения',
  'ui3.docker.v.many': 'Выбрано томов: {n}',
  'ui3.docker.v.kind': 'Вид',
  'ui3.docker.v.named': 'именованный',
  'ui3.docker.v.note.remove':
    'Тома {names} будут удалены вместе со всеми данными — это необратимо. Сделайте резервную копию, если данные могут понадобиться.',
  'ui3.docker.v.note.inUse':
    'Том {name} подключён к контейнерам: {containers}. Пока они существуют, Docker откажет в удалении.',

  // ── сети ──
  'ui3.docker.n.toolbar': 'Действия с сетями',
  'ui3.docker.n.filter': 'Имя, подсеть, контейнер, тип',
  'ui3.docker.n.type': 'Тип',
  'ui3.docker.n.kind.system': 'системная',
  'ui3.docker.n.kind.compose': 'Compose',
  'ui3.docker.n.kind.user': 'пользовательская',
  'ui3.docker.n.systemHint':
    'Встроенная сеть Docker (bridge, host, none): её нельзя удалить, к host и none нельзя подключить контейнер.',
  'ui3.docker.n.attached': 'Подключены',
  'ui3.docker.n.running': 'запущен',
  'ui3.docker.n.runningOnly': 'Docker сообщает только о запущенных контейнерах сети.',
  'ui3.docker.n.configured': 'Настроены, но остановлены',
  'ui3.docker.n.pick': 'Выберите сеть, чтобы увидеть сведения',
  'ui3.docker.n.many': 'Выбрано сетей: {n}',
  'ui3.docker.n.note.remove':
    'Сети {names} будут удалены; контейнеры, настроенные на них, не смогут запуститься, пока сеть не создана заново.',
  'ui3.docker.n.note.inUse':
    'К сети {name} подключены контейнеры: {containers}. Пока они подключены, Docker откажет в удалении.',
  'ui3.docker.n.note.compose':
    'Сеть {name} создана проектом Compose {project}: следующий docker compose up создаст её снова.',
  'ui3.docker.n.note.connect':
    'Контейнер {container} получит адрес в сети {network} и станет доступен её участникам.',
  'ui3.docker.n.note.disconnect':
    'Контейнер {container} потеряет связь с участниками сети {network}.',

  // ── Compose ──
  'ui3.docker.p.search': 'Поиск проекта',
  'ui3.docker.p.running': '{running}/{total}',
  'ui3.docker.p.file': 'Файл',
  'ui3.docker.p.noDeps': 'Сервисы не зависят друг от друга (depends_on не задан).',
  'ui3.docker.p.note.up':
    'Проект {project}: недостающие контейнеры будут созданы, изменённые — пересозданы; на время пересоздания сервисы недоступны.',
  'ui3.docker.p.note.down': 'Контейнеры и сети проекта {project} будут остановлены и удалены.',
  'ui3.docker.p.note.downKeepsVolumes':
    'Тома останутся (down без -v), но данные в файловых системах контейнеров пропадут.',
  'ui3.docker.p.note.downVolumes': 'Тома проекта тоже будут удалены — данные не восстановить.',
  'ui3.docker.p.note.restart':
    'Все сервисы проекта {project} будут перезапущены; на время перезапуска они недоступны.',
  'ui3.docker.p.note.stop':
    'Все сервисы проекта {project} будут остановлены; контейнеры сохранятся и их можно запустить снова.',
  'ui3.docker.p.note.pull':
    'Будут загружены новые версии образов проекта {project}; работающие контейнеры не изменятся до следующего up.',
  'ui3.docker.p.note.build':
    'Образы проекта {project} будут собраны заново; работающие контейнеры не изменятся до следующего up.',

  // ── очистка ──
  'ui3.docker.cl.safe': 'Низкий риск',
  'ui3.docker.cl.dangerous': 'Осторожно: удаляются данные или то, что придётся восстанавливать',
  'ui3.docker.cl.risk.low': 'низкий риск',
  'ui3.docker.cl.risk.medium': 'средний риск',
  'ui3.docker.cl.risk.high': 'высокий риск',
  'ui3.docker.cl.estimate': 'Освободится ≈ {size} (оценка Docker)',
  'ui3.docker.cl.estimateNote':
    'Оценки места — со слов Docker (docker system df); фактический результат может отличаться.',
  'ui3.docker.cl.reclaim.imagesTogether':
    'Docker оценивает только все неиспользуемые образы вместе',
  'ui3.docker.cl.reclaim.networks': 'сети не занимают место на диске',
  'ui3.docker.cl.reclaim.volumes': 'оценка для всех неподключённых томов',
  'ui3.docker.cl.changed':
    '«{group}»: список изменился после анализа. Ничего не удалено — проверьте новый список.',
  'ui3.docker.cl.note.items': 'Будет удалено объектов: {n} ({names}).',
  'ui3.docker.cl.cond.dangling':
    'docker image prune: образы без тега, из которых не создан ни один контейнер.',
  'ui3.docker.cl.cond.cache':
    'docker builder prune: неиспользуемый кэш сборки. Следующие сборки будут дольше.',
  'ui3.docker.cl.cond.cacheAll':
    'docker builder prune --all: весь кэш сборки. Следующие сборки пойдут с нуля.',
  'ui3.docker.cl.cond.networks':
    'docker network prune: пользовательские сети без подключённых контейнеров. Системные сети не трогаются.',
  'ui3.docker.cl.cond.containers':
    'docker container prune: все остановленные контейнеры вместе с их файловыми системами и журналами. Именованные тома останутся.',
  'ui3.docker.cl.cond.images':
    'docker image prune --all: все образы, из которых не создан ни один контейнер, включая образы без тега. Понадобится загрузить их снова.',
  'ui3.docker.cl.cond.volumes':
    'docker volume prune: анонимные тома, не подключённые ни к одному контейнеру.',
  'ui3.docker.cl.cond.volumesAll':
    'docker volume prune --all: все тома, не подключённые ни к одному контейнеру, включая именованные.',
  'ui3.docker.cl.cond.volumesOld':
    'docker volume prune: на Docker {version} удаляются все неподключённые тома, включая именованные.',
} as const;
