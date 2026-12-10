/**
 * Kazakh strings for the keys of `ru-phase3.ts`. The record type keeps the two files
 * in step: a key missing here, or one the Russian file does not have, fails the build.
 */
import type { ruPhase3 } from './ru-phase3';

export const kkPhase3: Record<keyof typeof ruPhase3, string> = {
  // ── sign-in with a security key ──
  'login.key.use': 'Войти с ключом безопасности',
  'login.key.waiting': 'Коснитесь ключа или подтвердите вход на устройстве…',
  'login.key.failed':
    'Ключ не ответил или вход отменён. Введите код из приложения или начните заново: каждый запрос к ключу действует один раз.',
  'login.key.refused': 'Ключ не подошёл. Введите код из приложения или начните заново.',

  // ── my security keys ──
  'nav.myKeys': 'Ключи безопасности',
  'myKeys.subtitle':
    'Аппаратные ключи и passkeys — второй фактор вместо кода из приложения. Код из приложения продолжает работать.',
  'myKeys.add': 'Добавить ключ',
  'myKeys.empty.title': 'Ключей пока нет',
  'myKeys.empty.description':
    'Добавьте YubiKey, ключ Titan или passkey устройства: вход станет устойчив к фишингу.',
  'myKeys.col.name': 'Название',
  'myKeys.col.algorithm': 'Алгоритм',
  'myKeys.col.added': 'Добавлен',
  'myKeys.col.lastUsed': 'Последний вход',
  'myKeys.col.verification': 'Проверка владельца',
  'myKeys.verified': 'PIN или биометрия',
  'myKeys.presence': 'только касание',
  'myKeys.never': 'не использовался',
  'myKeys.remove': 'Удалить',
  'myKeys.remove.title': 'Удалить ключ «{name}»?',
  'myKeys.remove.effect':
    'Войти этим ключом больше не получится. Код из приложения и другие ключи останутся.',
  'myKeys.remove.confirm': 'Удалить ключ',
  'myKeys.removed': 'Ключ «{name}» удалён',
  'myKeys.added': 'Ключ «{name}» добавлен',
  'myKeys.dialog.title': 'Новый ключ безопасности',
  'myKeys.dialog.lead':
    'Подтвердите, что это вы, кодом из приложения, затем коснитесь ключа, когда браузер попросит.',
  'myKeys.dialog.name': 'Название ключа',
  'myKeys.dialog.nameHint': 'Например, «YubiKey 5C на связке». До 64 символов.',
  'myKeys.dialog.submit': 'Добавить',
  'myKeys.dialog.nameRequired': 'Назовите ключ.',
  'myKeys.dialog.waiting': 'Коснитесь ключа или подтвердите на устройстве…',
  'myKeys.dialog.cancelled': 'Ключ не ответил или добавление отменено. Попробуйте ещё раз.',
  'myKeys.unsupported':
    'Этот браузер не умеет работать с ключами безопасности (WebAuthn). Откройте консоль в актуальном Chrome, Firefox, Safari или Edge.',
  'myKeys.handoff':
    'Ключи добавляются в браузерном входе по паролю. Сессия, открытая из Jafari Terminal, их не меняет.',
  'myKeys.localOnly':
    'Ключи безопасности — для локальных учётных записей. При входе через SSO второй фактор настраивается у провайдера.',
  'myKeys.limit': 'Не больше 10 ключей на участника.',
} as const;
