//! Languages of the pages this server renders itself: the browser sign-in
//! page (`/login`), the messages of its script and the single sign-on pages.
//! Russian, Kazakh and English, as in the web admin (apps/team-admin/src/i18n,
//! whose wording these texts reuse where the same phrase exists).
//!
//! The language: `?lang=ru|kk|en` on `/login`, else the best of the three in
//! `Accept-Language` (by `q`); a browser that names only other languages gets
//! English and a request without the header gets Russian, as the admin does
//! with `navigator.language` and without it.

use axum::http::{HeaderMap, header};
use serde_json::{Map, Value};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Lang {
    Ru,
    Kk,
    En,
}

impl Lang {
    pub const ALL: [Lang; 3] = [Lang::Ru, Lang::Kk, Lang::En];
    /// Without `Accept-Language`.
    pub const DEFAULT: Lang = Lang::Ru;
    /// `Accept-Language` without Russian, Kazakh or English.
    pub const OTHER: Lang = Lang::En;

    pub fn code(self) -> &'static str {
        match self {
            Lang::Ru => "ru",
            Lang::Kk => "kk",
            Lang::En => "en",
        }
    }

    /// `ru`, `ru-RU`, `KK-kz`, `en-GB` …: by the primary subtag.
    pub fn parse(tag: &str) -> Option<Lang> {
        let primary = tag.trim().split(['-', '_']).next()?;
        Lang::ALL
            .into_iter()
            .find(|l| primary.eq_ignore_ascii_case(l.code()))
    }

    /// The best match in an `Accept-Language` value; `None` when it names
    /// none of the three (or nothing at all).
    pub fn from_accept_language(value: &str) -> Option<Lang> {
        let mut best: Option<(Lang, f32)> = None;
        for item in value.split(',') {
            let mut parts = item.split(';');
            let Some(lang) = parts.next().and_then(Lang::parse) else {
                continue;
            };
            let q = parts
                .filter_map(|p| p.trim().strip_prefix("q="))
                .find_map(|q| q.trim().parse::<f32>().ok())
                .unwrap_or(1.0);
            // Earlier entries win ties, as the header lists them by preference.
            if q > 0.0 && best.is_none_or(|(_, b)| q > b) {
                best = Some((lang, q));
            }
        }
        best.map(|(l, _)| l)
    }

    /// The language of a page: `?lang=` first, then the browser's.
    pub fn pick(query: Option<&str>, headers: &HeaderMap) -> Lang {
        if let Some(l) = query.and_then(Lang::parse) {
            return l;
        }
        match headers
            .get(header::ACCEPT_LANGUAGE)
            .and_then(|v| v.to_str().ok())
            .filter(|v| !v.trim().is_empty())
        {
            Some(v) => Lang::from_accept_language(v).unwrap_or(Lang::OTHER),
            None => Lang::DEFAULT,
        }
    }

    pub fn t(self, msg: Msg) -> &'static str {
        let [ru, kk, en] = msg.texts();
        match self {
            Lang::Ru => ru,
            Lang::Kk => kk,
            Lang::En => en,
        }
    }

    /// The script's messages (`Msg::SCRIPT`) as a JSON object by key, for
    /// the page's `data-msg` attribute (the CSP allows no inline script).
    pub fn script_messages(self) -> String {
        let map: Map<String, Value> = Msg::SCRIPT
            .iter()
            .map(|&(key, msg)| (key.to_owned(), Value::from(self.t(msg))))
            .collect();
        Value::Object(map).to_string()
    }
}

macro_rules! messages {
    ($($name:ident => [$ru:expr, $kk:expr, $en:expr $(,)?],)*) => {
        /// Every text of these pages; `{name}` marks a value filled in by the code.
        #[derive(Clone, Copy, Debug, PartialEq, Eq)]
        pub enum Msg {
            $($name,)*
        }

        impl Msg {
            pub const ALL: &'static [Msg] = &[$(Msg::$name,)*];

            /// Russian, Kazakh, English.
            pub fn texts(self) -> [&'static str; 3] {
                match self {
                    $(Msg::$name => [$ru, $kk, $en],)*
                }
            }
        }
    };
}

messages! {
    // The brand half of every page (the web admin's sign-in screen has the same).
    BrandSubtitle => [
        "Пространство команды: доступ к серверам, устройства участников и журнал событий.",
        "Команда кеңістігі: серверлерге қолжетімділік, қатысушылардың құрылғылары және оқиғалар \
         журналы.",
        "The team's space: server access, members' devices and the audit log.",
    ],
    BrandPointCerts => [
        "Доступ к серверам по SSH-сертификатам",
        "Серверлерге SSH-сертификаттар арқылы қолжетімділік",
        "Server access with SSH certificates",
    ],
    BrandPointApprovals => [
        "Запросы доступа и подтверждение изменений",
        "Қолжетімділік сұраулары және өзгерістерді растау",
        "Access requests and change approvals",
    ],
    BrandPointAudit => [
        "Журнал событий и записи сессий",
        "Оқиғалар журналы және сеанс жазбалары",
        "The audit log and session recordings",
    ],
    // The sign-in page.
    TitleSignIn => ["Вход · {space}", "Кіру · {space}", "Sign in · {space}"],
    SignInTo => ["Вход в {space}", "{space} кеңістігіне кіру", "Sign in to {space}"],
    Intro => [
        "Приложение просит войти в это пространство. Сначала войдите, затем подтвердите запрос \
         кодом, который показывает приложение.",
        "Қосымша осы кеңістікке кіруді сұрайды. Алдымен кіріңіз, содан кейін сұрауды қосымша \
         көрсететін кодпен растаңыз.",
        "An app asks to sign in to this space. Sign in first; you will then be asked to confirm \
         the request with the code your app shows.",
    ],
    SignInSso => ["Войти через SSO", "SSO арқылы кіру", "Sign in with SSO"],
    Email => ["Электронная почта", "Электрондық пошта", "Email"],
    Password => ["Пароль", "Құпиясөз", "Password"],
    EnrollLead => [
        "Локальным учётным записям нужен второй фактор. Добавьте этот ключ в \
         приложение-аутентификатор (TOTP) и введите 6-значный код из него.",
        "Жергілікті есептік жазбаларға екінші фактор қажет. Осы кілтті аутентификатор \
         қосымшасына (TOTP) қосып, ондағы 6 таңбалы кодты енгізіңіз.",
        "Local accounts need a second factor. Add this key to an authenticator app (TOTP), then \
         enter the 6-digit code it shows.",
    ],
    TotpCode => ["Код из приложения-аутентификатора", "Аутентификатор коды", "Authenticator code"],
    UseSecurityKey => [
        "Войти с ключом безопасности",
        "Қауіпсіздік кілтімен кіру",
        "Sign in with a security key",
    ],
    SignIn => ["Войти", "Кіру", "Sign in"],
    NewPasswordLead => [
        "Это начальный пароль от администратора. Прежде чем продолжить, задайте свой: не короче \
         12 символов.",
        "Бұл — әкімші берген бастапқы құпиясөз. Жалғастыру алдында өз құпиясөзіңізді \
         орнатыңыз: кемінде 12 таңба.",
        "This is an initial password from your administrator. Choose your own (at least 12 \
         characters) before you continue.",
    ],
    NewPassword => ["Новый пароль", "Жаңа құпиясөз", "New password"],
    RepeatPassword => [
        "Повторите новый пароль",
        "Жаңа құпиясөзді қайталаңыз",
        "Repeat the new password",
    ],
    ChangePassword => ["Сменить пароль", "Құпиясөзді ауыстыру", "Change password"],
    SignedInAs => ["Вы вошли как {email}.", "Сіз {email} ретінде кірдіңіз.", "You are signed in as {email}."],
    SignOut => ["Выйти", "Шығу", "Sign out"],
    // Approving a pending Terminal/CLI login.
    ApproveTitle => [
        "Подтвердить вход в {space}?",
        "{space} кеңістігіне кіруді растайсыз ба?",
        "Approve sign-in to {space}?",
    ],
    Program => ["Программа", "Бағдарлама", "Program"],
    RequestedFrom => ["Адрес запроса", "Сұрау мекенжайы", "Requested from"],
    Started => ["Начат", "Басталды", "Started"],
    UnknownAddress => ["неизвестный адрес", "белгісіз мекенжай", "an unknown address"],
    LessThanMinuteAgo => ["меньше минуты назад", "бір минуттан аз уақыт бұрын", "less than a minute ago"],
    MinutesAgo => ["примерно {n} мин назад", "шамамен {n} минут бұрын", "about {n} minutes ago"],
    // «Approve only a sign-in <strong>you started yourself, just now</strong>. …»
    ApproveOnlyBefore => [
        "Подтверждайте только вход, который ",
        "Тек ",
        "Approve only a sign-in ",
    ],
    ApproveOnlyStrong => [
        "вы начали сами и только что",
        "өзіңіз дәл қазір бастаған",
        "you started yourself, just now",
    ],
    ApproveOnlyAfter => [
        ". Приложение показывает код: введите его здесь. Если вы не начинали вход или кто-то \
         прислал вам эту ссылку или код, нажмите «Отклонить».",
        " кіруді ғана растаңыз. Қосымша кодты көрсетеді: оны осында енгізіңіз. Егер кіруді \
         бастамасаңыз немесе біреу сізге осы сілтемені не кодты жіберсе, «Қабылдамау» түймесін \
         басыңыз.",
        ". Your app shows a code: type it here. If you did not start a sign-in, or somebody sent \
         you this link or a code, choose Deny.",
    ],
    CodeFromApp => ["Код из приложения", "Қосымшадағы код", "Code from your app"],
    Approve => ["Подтвердить", "Растау", "Approve"],
    Deny => ["Отклонить", "Қабылдамау", "Deny"],
    RequestExpiredTitle => [
        "Срок запроса на вход истёк",
        "Кіру сұрауының мерзімі өтті",
        "This sign-in request has expired",
    ],
    RequestExpiredText => [
        "Начните вход в приложении заново.",
        "Қосымшада кіруді қайта бастаңыз.",
        "Start signing in again from the app.",
    ],
    // Single sign-on.
    SsoUnavailableTitle => [
        "Вход через SSO недоступен",
        "SSO арқылы кіру қолжетімсіз",
        "Single sign-on is unavailable",
    ],
    SsoUnavailableText => [
        "Провайдер входа не отвечает. Повторите позже.",
        "Кіру провайдері жауап бермейді. Кейінірек қайталаңыз.",
        "The identity provider could not be reached. Try again later.",
    ],
    SignInFailedTitle => ["Войти не удалось", "Кіру сәтсіз аяқталды", "Sign-in failed"],
    SignedInTitle => ["Вход выполнен", "Кіру орындалды", "Signed in"],
    Continue => ["Продолжить", "Жалғастыру", "Continue"],
    SsoMisconfigured => [
        "Вход через SSO настроен неверно.",
        "SSO арқылы кіру дұрыс бапталмаған.",
        "Single sign-on is misconfigured.",
    ],
    ProviderUnreachable => [
        "Провайдер входа не отвечает.",
        "Кіру провайдері жауап бермейді.",
        "The identity provider could not be reached.",
    ],
    ProviderRejected => [
        "Провайдер входа не принял вход.",
        "Кіру провайдері кіруді қабылдамады.",
        "The identity provider did not accept the sign-in.",
    ],
    ProviderOddAnswer => [
        "Провайдер входа ответил неожиданно.",
        "Кіру провайдері күтпеген жауап берді.",
        "The identity provider answered unexpectedly.",
    ],
    ProviderNoIdentity => [
        "Провайдер входа не прислал данные пользователя.",
        "Кіру провайдері пайдаланушы деректерін жібермеді.",
        "The identity provider sent no identity.",
    ],
    ProviderUnverified => [
        "Ответ провайдера входа не удалось проверить.",
        "Кіру провайдерінің жауабын тексеру мүмкін болмады.",
        "The identity provider's answer could not be verified.",
    ],
    ProviderNoEmail => [
        "Провайдер входа не сообщил ваш адрес почты.",
        "Кіру провайдері сіздің пошта мекенжайыңызды бермеді.",
        "The identity provider did not share your email address.",
    ],
    EmailUnverified => [
        "Ваш адрес почты не подтверждён у провайдера входа.",
        "Пошта мекенжайыңыз кіру провайдерінде расталмаған.",
        "Your email address is not verified at the identity provider.",
    ],
    EmailTaken => [
        "Этот адрес почты принадлежит другой учётной записи SSO.",
        "Бұл пошта мекенжайы басқа SSO есептік жазбасына тиесілі.",
        "This email address belongs to another single sign-on identity.",
    ],
    NotInvited => [
        "У вас нет учётной записи в этом пространстве. Попросите администратора добавить вас.",
        "Бұл кеңістікте сіздің есептік жазбаңыз жоқ. Әкімшіден сізді қосуды сұраңыз.",
        "You have no account in this space. Ask an administrator to add you.",
    ],
    AccountDisabled => [
        "Ваша учётная запись в этом пространстве отключена.",
        "Бұл кеңістіктегі есептік жазбаңыз өшірілген.",
        "Your account in this space is disabled.",
    ],
    AttemptExpired => [
        "Срок этой попытки входа истёк. Начните заново.",
        "Бұл кіру әрекетінің мерзімі өтті. Қайта бастаңыз.",
        "This sign-in attempt has expired. Start again.",
    ],
    ProviderError => [
        "Провайдер входа сообщил об ошибке.",
        "Кіру провайдері қате туралы хабарлады.",
        "The identity provider reported an error.",
    ],
    ProviderNoCode => [
        "Провайдер входа не прислал код входа.",
        "Кіру провайдері кіру кодын жібермеді.",
        "The identity provider sent no sign-in code.",
    ],
    // The script (assets/login.js), by `Msg::SCRIPT` key.
    JsSignInFailed => ["Войти не удалось.", "Кіру сәтсіз аяқталды.", "Sign-in failed."],
    JsBadCredentials => [
        "Неверная почта, пароль или код.",
        "Пошта, құпиясөз немесе код қате.",
        "Wrong email, password or code.",
    ],
    JsRateLimited => [
        "Слишком много попыток. Повторите позже.",
        "Әрекеттер тым көп. Кейінірек қайталаңыз.",
        "Too many attempts. Try again later.",
    ],
    JsUnreachable => [
        "Team Server не отвечает. Проверьте сеть и повторите.",
        "Team Server жауап бермейді. Желіні тексеріп, қайталаңыз.",
        "Team Server is not responding. Check the network and try again.",
    ],
    JsKeyRejected => [
        "Ключ безопасности не принят.",
        "Қауіпсіздік кілті қабылданбады.",
        "The security key was not accepted.",
    ],
    JsKeyNoAnswer => [
        "Ключ безопасности не ответил. Войдите снова или введите код из приложения-аутентификатора.",
        "Қауіпсіздік кілті жауап бермеді. Қайта кіріңіз немесе аутентификатор кодын енгізіңіз.",
        "The security key did not answer. Sign in again, or type the authenticator code.",
    ],
    JsPasswordsDiffer => [
        "Пароли не совпадают.",
        "Құпиясөздер сәйкес келмейді.",
        "The passwords do not match.",
    ],
    JsPasswordNotChanged => [
        "Пароль не изменён.",
        "Құпиясөз өзгертілмеді.",
        "The password was not changed.",
    ],
    JsTypeCode => [
        "Введите код, который показывает приложение.",
        "Қосымша көрсететін кодты енгізіңіз.",
        "Type the code your app shows.",
    ],
    JsAnswerFailed => [
        "Не удалось ответить на запрос.",
        "Сұрауға жауап беру мүмкін болмады.",
        "The request could not be answered.",
    ],
    JsRequestGone => [
        "Срок запроса на вход истёк, или на него уже ответили.",
        "Кіру сұрауының мерзімі өтті немесе оған жауап берілген.",
        "This sign-in request has expired or was already answered.",
    ],
    JsApprovedTitle => ["Вход подтверждён", "Кіру расталды", "Approved"],
    JsApprovedText => [
        "Можно закрыть вкладку и вернуться в приложение.",
        "Бұл қойындыны жауып, қосымшаға оралуға болады.",
        "You can close this tab and return to the app.",
    ],
    JsDeniedTitle => ["Вход отклонён", "Кіру қабылданбады", "Denied"],
    JsDeniedText => [
        "Запрос на вход отклонён. Вкладку можно закрыть.",
        "Кіру сұрауы қабылданбады. Бұл қойындыны жабуға болады.",
        "The sign-in request was refused. You can close this tab.",
    ],
}

impl Msg {
    /// The keys `assets/login.js` reads from `data-msg`.
    pub const SCRIPT: &'static [(&'static str, Msg)] = &[
        ("signInFailed", Msg::JsSignInFailed),
        ("badCredentials", Msg::JsBadCredentials),
        ("rateLimited", Msg::JsRateLimited),
        ("unreachable", Msg::JsUnreachable),
        ("keyRejected", Msg::JsKeyRejected),
        ("keyNoAnswer", Msg::JsKeyNoAnswer),
        ("passwordsDiffer", Msg::JsPasswordsDiffer),
        ("passwordNotChanged", Msg::JsPasswordNotChanged),
        ("typeCode", Msg::JsTypeCode),
        ("answerFailed", Msg::JsAnswerFailed),
        ("requestGone", Msg::JsRequestGone),
        ("approvedTitle", Msg::JsApprovedTitle),
        ("approvedText", Msg::JsApprovedText),
        ("deniedTitle", Msg::JsDeniedTitle),
        ("deniedText", Msg::JsDeniedText),
    ];
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    fn placeholders(text: &str) -> Vec<&str> {
        let mut out: Vec<&str> = text
            .match_indices('{')
            .filter_map(|(i, _)| text[i..].find('}').map(|j| &text[i..=i + j]))
            .collect();
        out.sort_unstable();
        out
    }

    #[test]
    fn every_text_is_there_in_all_three_languages() {
        for &msg in Msg::ALL {
            let [ru, kk, en] = msg.texts();
            for (lang, text) in [("ru", ru), ("kk", kk), ("en", en)] {
                assert!(!text.trim().is_empty(), "{msg:?} is empty in {lang}");
                assert!(
                    !text.contains("  "),
                    "{msg:?} has a double space in {lang}: {text:?}"
                );
            }
            // The same values are filled in whatever the language.
            assert_eq!(placeholders(ru), placeholders(en), "{msg:?}: ru vs en");
            assert_eq!(placeholders(kk), placeholders(en), "{msg:?}: kk vs en");
            // Translated, not copied.
            assert_ne!(ru, en, "{msg:?} is not translated to Russian");
            assert_ne!(kk, en, "{msg:?} is not translated to Kazakh");
        }
    }

    #[test]
    fn the_script_gets_each_key_once_in_every_language() {
        let script = include_str!("../../assets/login.js");
        let mut keys = std::collections::HashSet::new();
        for &(key, _) in Msg::SCRIPT {
            assert!(keys.insert(key), "{key} twice");
            assert!(
                script.contains(&format!("\"{key}\"")),
                "login.js never reads {key}"
            );
        }
        for lang in Lang::ALL {
            let v: Value = serde_json::from_str(&lang.script_messages()).unwrap();
            assert_eq!(v.as_object().unwrap().len(), Msg::SCRIPT.len());
        }
    }

    fn headers(accept: Option<&str>) -> HeaderMap {
        let mut h = HeaderMap::new();
        if let Some(a) = accept {
            h.insert(header::ACCEPT_LANGUAGE, HeaderValue::from_str(a).unwrap());
        }
        h
    }

    #[test]
    fn language_from_the_query_then_the_browser() {
        let pick = |q: Option<&str>, a: Option<&str>| Lang::pick(q, &headers(a));
        // Nothing said: Russian, the product's language.
        assert_eq!(pick(None, None), Lang::Ru);
        assert_eq!(pick(None, Some("  ")), Lang::Ru);
        // The browser's first choice among the three, by `q`.
        assert_eq!(pick(None, Some("kk-KZ,kk;q=0.9,ru;q=0.8")), Lang::Kk);
        assert_eq!(pick(None, Some("en-US,en;q=0.9")), Lang::En);
        assert_eq!(pick(None, Some("ru-RU,ru;q=0.9,en-US;q=0.8")), Lang::Ru);
        assert_eq!(
            pick(None, Some("de-DE,de;q=0.9,kk;q=0.5,ru;q=0.4")),
            Lang::Kk
        );
        assert_eq!(pick(None, Some("en;q=0.3, ru;q=0.7")), Lang::Ru);
        assert_eq!(pick(None, Some("RU")), Lang::Ru);
        // `q=0` means «not this one»; ties go to the earlier entry.
        assert_eq!(pick(None, Some("ru;q=0, en")), Lang::En);
        assert_eq!(pick(None, Some("en, ru")), Lang::En);
        // Only other languages, or nonsense: English, as the admin does.
        assert_eq!(pick(None, Some("de-DE,fr;q=0.8")), Lang::En);
        assert_eq!(pick(None, Some("*")), Lang::En);
        assert_eq!(pick(None, Some(";;,,q=")), Lang::En);
        // `?lang=` wins; an unknown value is ignored.
        assert_eq!(pick(Some("kk"), Some("en")), Lang::Kk);
        assert_eq!(pick(Some("EN"), None), Lang::En);
        assert_eq!(pick(Some("xx"), Some("kk")), Lang::Kk);
        assert_eq!(pick(Some(""), None), Lang::Ru);
    }
}
