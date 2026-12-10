/**
 * Russian strings of the «people» redesign agent (merged into `ru`, the key type
 * source). Only this agent edits this file and `en-rd-people.ts`; nobody edits
 * ru.ts / en.ts / index.ts during the redesign, so branches merge without conflicts.
 * Keys are flat and must not repeat a key of another catalog.
 */
export const ruRdPeople = {
  'members.kpi.total': 'Участники',
  'members.kpi.totalHint': 'активных: {n}',
  'members.kpi.privileged': 'Администраторы',
  'members.kpi.privilegedHint': 'из них владельцев: {n}',
  'members.kpi.never': 'Ещё не были в сети',
  'members.kpi.neverHint': 'среди активных участников',
  'members.kpi.inactive': 'Отключены',
  'members.kpi.inactiveHint': 'доступ отозван',
  'members.search': 'Имя, логин, почта или группа',
  'members.filter.allRoles': 'Все роли',
  'members.count': 'Показано {shown} из {total}',
  'members.groups.all': 'Группы IdP: {list}',
  'members.details.open': 'Сведения об участнике {name}',
  'members.details.created': 'Добавлен',
  'members.details.id': 'Идентификатор',
  'devices.kpi.total': 'Устройства',
  'devices.kpi.totalHint': 'ключей в пространстве',
  'devices.kpi.active': 'Активны',
  'devices.kpi.activeHint': 'получают сертификаты',
  'devices.kpi.pending': 'Ждут подтверждения',
  'devices.kpi.pendingHint': 'нужно решение администратора',
  'devices.kpi.disabled': 'Отключены',
  'devices.kpi.disabledHint': 'ключ в списке отзыва',
  'devices.search': 'Устройство, участник или отпечаток',
  'devices.count': 'Показано {shown} из {total}',
  'devices.col.certificate': 'Сертификат',
  'devices.cert.none': 'ещё не выдавался',
  'devices.registeredAgo': 'зарегистрировано {time}',
  'myDevices.guide.title': 'Как устройство получает доступ',
  'myDevices.guide.subtitle': 'Три шага от входа до сертификата',
  'myDevices.guide.signIn.title': 'Вход из Jafari Terminal',
  'myDevices.guide.signIn.text':
    'Устройство появляется в списке, когда вы входите с него в пространство.',
  'myDevices.guide.approve.title': 'Подтверждение',
  'myDevices.guide.approve.text':
    'Новое устройство подтверждает администратор пространства. До этого сертификаты ему не выдаются.',
  'myDevices.guide.cert.title': 'Сертификаты',
  'myDevices.guide.cert.text':
    'Активное устройство получает сертификаты для подключения к серверам команды.',
  'myKeys.guide.title': 'Как работают ключи',
  'myKeys.guide.subtitle': 'Второй фактор без кода из приложения',
  'myKeys.guide.signIn.title': 'Вход',
  'myKeys.guide.signIn.text':
    'После пароля можно коснуться ключа вместо ввода кода. Код из приложения продолжает работать.',
  'myKeys.guide.add.title': 'Добавление',
  'myKeys.guide.add.text': 'Нужен вход по паролю в этом браузере и текущий код из приложения.',
  'myKeys.guide.reset.title': 'Сброс',
  'myKeys.guide.reset.text': 'Если администратор сбросит второй фактор, все ключи будут удалены.',
  'myKeys.count': 'Ключей: {n} из {max}',
  'scim.kpi.statusOffHint': 'токен не создан',
  'scim.kpi.usersHint': 'с ролью «Участник»',
  'scim.kpi.groupsHint': 'доступны в политиках',
  'scim.kpi.neverHint': 'IdP ещё не обращался',
  'devices.details.open': 'Сведения об устройстве {name}',
  'devices.details.platform': 'Платформа',
  'scim.setup.subtitle': 'Настройка в консоли IdP',
};
