/**
 * Kazakh strings for the keys of `ru-phase3.ts`. The record type keeps the two files
 * in step: a key missing here, or one the Russian file does not have, fails the build.
 */
import type { ruPhase3 } from './ru-phase3';

export const kkPhase3: Record<keyof typeof ruPhase3, string> = {
  // ── sign-in with a security key ──
  'login.key.use': 'Қауіпсіздік кілтімен кіру',
  'login.key.waiting': 'Кілтке тиіңіз немесе құрылғыда кіруді растаңыз…',
  'login.key.failed':
    'Кілт жауап бермеді немесе кіру болдырылмады. Қолданбадағы кодты енгізіңіз немесе қайта бастаңыз: кілтке жасалатын әр сұрау бір рет қана жарамды.',
  'login.key.refused': 'Кілт сәйкес келмеді. Қолданбадағы кодты енгізіңіз немесе қайта бастаңыз.',

  // ── my security keys ──
  'nav.myKeys': 'Қауіпсіздік кілттері',
  'myKeys.subtitle':
    'Аппараттық кілттер мен passkey — қолданба кодының орнына екінші фактор. Қолданбадағы код жұмысын жалғастырады.',
  'myKeys.add': 'Кілт қосу',
  'myKeys.empty.title': 'Әзірге кілт жоқ',
  'myKeys.empty.description':
    'YubiKey, Titan кілтін немесе құрылғыдағы passkey қосыңыз: кіру фишингке төзімді болады.',
  'myKeys.col.name': 'Атауы',
  'myKeys.col.algorithm': 'Алгоритм',
  'myKeys.col.added': 'Қосылған',
  'myKeys.col.lastUsed': 'Соңғы кіру',
  'myKeys.col.verification': 'Иесін тексеру',
  'myKeys.verified': 'PIN немесе биометрия',
  'myKeys.presence': 'тек тию',
  'myKeys.never': 'пайдаланылмаған',
  'myKeys.remove': 'Жою',
  'myKeys.remove.title': '«{name}» кілтін жоясыз ба?',
  'myKeys.remove.effect':
    'Бұл кілтпен енді кіру мүмкін болмайды. Қолданбадағы код пен басқа кілттер сақталады.',
  'myKeys.remove.confirm': 'Кілтті жою',
  'myKeys.removed': '«{name}» кілті жойылды',
  'myKeys.added': '«{name}» кілті қосылды',
  'myKeys.dialog.title': 'Жаңа қауіпсіздік кілті',
  'myKeys.dialog.lead':
    'Алдымен қолданбадағы кодпен жеке басыңызды растаңыз, содан кейін браузер сұрағанда кілтке тиіңіз.',
  'myKeys.dialog.name': 'Кілт атауы',
  'myKeys.dialog.nameHint': 'Мысалы, «Кілттер бауындағы YubiKey 5C». 64 таңбаға дейін.',
  'myKeys.dialog.submit': 'Қосу',
  'myKeys.dialog.nameRequired': 'Кілтке атау беріңіз.',
  'myKeys.dialog.waiting': 'Кілтке тиіңіз немесе құрылғыда растаңыз…',
  'myKeys.dialog.cancelled': 'Кілт жауап бермеді немесе қосу болдырылмады. Қайталап көріңіз.',
  'myKeys.unsupported':
    'Бұл браузер қауіпсіздік кілттерімен (WebAuthn) жұмыс істей алмайды. Консольді Chrome, Firefox, Safari немесе Edge браузерінің жаңа нұсқасында ашыңыз.',
  'myKeys.handoff':
    'Кілттер браузерде құпиясөзбен кіргенде қосылады. Jafari Terminal арқылы ашылған сеанс оларды өзгертпейді.',
  'myKeys.localOnly':
    'Қауіпсіздік кілттері жергілікті есептік жазбаларға арналған. SSO арқылы кірсеңіз, екінші фактор провайдер жағында бапталады.',
  'myKeys.limit': 'Бір қатысушыға ең көбі 10 кілт.',
} as const;
