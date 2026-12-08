import { useEffect, useState } from 'react';
import { KeyRound, Lock, LockOpen, ShieldCheck, ShieldOff } from 'lucide-react';

import { OS } from '../../app/platform';
import { Button } from '../../components/Button';
import { api } from '../../ipc/api';
import { describeError } from '../../ipc/errors';
import { Badge } from '../../shared/ui/badge';
import { useProfiles } from '../../stores/profiles';
import { toast } from '../../stores/toasts';
import { VaultDialog } from '../security/VaultDialog';
import { ErrorNote } from './controls';
import { Row, Section } from './SettingsView';

/** The system keychain's name, as the user knows it on this OS. */
const keychainName = () =>
  OS === 'macos'
    ? 'Связка ключей macOS'
    : OS === 'windows'
      ? 'Диспетчер учётных данных Windows'
      : 'Secret Service (GNOME Keyring, KWallet)';

/** Loads what the core knows of the keychain and the vault (once per Security pane). */
export function useSecretsLoaded() {
  useEffect(() => {
    useProfiles
      .getState()
      .loadSecrets()
      .catch((e) => toast.error(describeError(e)));
  }, []);
  return useProfiles((s) => s.secrets);
}

/**
 * «Хранение паролей»: the system keychain (whether it can be used, and why
 * not, in plain words) and where a password saved now goes.
 */
export function PasswordStorageSection() {
  const secrets = useProfiles((s) => s.secrets);
  if (!secrets) return null;
  const KEYCHAIN_NAME = keychainName();
  return (
    <Section title="Хранение паролей" subtitle="Где Jafari Terminal хранит сохранённые пароли SSH">
      <Row
        id="keychain"
        label="Системное хранилище"
        hint={
          secrets.keychainAvailable ? (
            `Пароли хранятся в «${KEYCHAIN_NAME}» и защищены вашей учётной записью`
          ) : (
            <ErrorNote
              message={`«${KEYCHAIN_NAME}» сейчас недоступно — пароли можно хранить в зашифрованном хранилище ниже`}
              detail={secrets.keychainError}
            />
          )
        }
      >
        <Badge variant={secrets.keychainAvailable ? 'success' : 'secondary'}>
          {secrets.keychainAvailable ? <ShieldCheck size={12} /> : <ShieldOff size={12} />}
          {secrets.keychainAvailable ? 'используется' : 'недоступно'}
        </Badge>
      </Row>
      <Row
        id="passwordTarget"
        label="Куда сохраняются новые пароли"
        hint="Пароли никогда не пишутся в базу, журналы или файлы конфигурации"
      >
        <Badge variant={secrets.active ? 'default' : 'warning'}>
          <KeyRound size={12} />
          {secrets.active === 'keychain'
            ? 'системное хранилище'
            : secrets.active === 'vault'
              ? 'зашифрованное хранилище'
              : 'никуда — спрашивается каждый раз'}
        </Badge>
      </Row>
    </Section>
  );
}

/**
 * «Защита приложения»: the encrypted vault under a master password —
 * created, locked and unlocked here.
 */
export function ProtectionSection() {
  const secrets = useProfiles((s) => s.secrets);
  const [dialog, setDialog] = useState<'create' | 'unlock' | null>(null);
  const [busy, setBusy] = useState(false);
  if (!secrets) return null;
  const lock = async () => {
    setBusy(true);
    try {
      useProfiles.setState({ secrets: await api.vaultLock() });
    } catch (e) {
      toast.error(`Не удалось заблокировать хранилище: ${describeError(e)}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section
      title="Защита приложения"
      subtitle="Зашифрованное хранилище паролей под мастер-паролем"
    >
      <Row
        id="vault"
        label="Зашифрованное хранилище"
        hint={
          !secrets.vaultExists
            ? 'Пароли шифруются ключом из мастер-пароля (Argon2id + XChaCha20-Poly1305); мастер-пароль нигде не сохраняется'
            : secrets.vaultUnlocked
              ? 'Разблокировано до выхода из приложения или до блокировки'
              : 'Заблокировано — сохранённые в нём пароли недоступны, пока его не разблокировать'
        }
      >
        {!secrets.vaultExists ? (
          <Button variant="primary" onClick={() => setDialog('create')}>
            Создать хранилище
          </Button>
        ) : secrets.vaultUnlocked ? (
          <Button icon={<Lock size={16} />} busy={busy} onClick={lock}>
            Заблокировать
          </Button>
        ) : (
          <Button icon={<LockOpen size={16} />} onClick={() => setDialog('unlock')}>
            Разблокировать
          </Button>
        )}
      </Row>
      <VaultDialog
        open={dialog !== null}
        mode={dialog ?? 'unlock'}
        onClose={() => setDialog(null)}
      />
    </Section>
  );
}
