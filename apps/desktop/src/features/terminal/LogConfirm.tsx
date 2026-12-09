import { useState } from 'react';

import { Dialog, DialogActions } from '../../components/Dialog';
import { acknowledgeLogWarning, setLogging, useLogConfirm } from './logging';
import { Checkbox } from '../../shared/ui/checkbox';

export function LogConfirm() {
  const sessionId = useLogConfirm((s) => s.sessionId);
  const [dontAsk, setDontAsk] = useState(false);
  const close = () => useLogConfirm.setState({ sessionId: null });
  return (
    <Dialog
      open={sessionId !== null}
      title="Записывать лог сессии?"
      onClose={close}
      width={500}
      footer={
        <DialogActions
          primary={{
            label: 'Начать запись',
            onClick: () => {
              acknowledgeLogWarning(dontAsk);
              if (sessionId) void setLogging(sessionId, true);
              close();
            },
          }}
          cancel={close}
        />
      }
    >
      <div className="flex flex-col gap-2 text-body">
        <p>
          В файл пишется всё, что сессия <b>выводит</b> на экран.
        </p>
        <ul className="list-disc space-y-1 pl-5 text-caption text-muted-foreground">
          <li>
            Ввод с клавиатуры не записывается — пароль, набранный в ответ на запрос (без эха), в лог
            не попадёт.
          </li>
          <li>
            Но если команда <b>сама выводит</b> секрет (например <code>cat .env</code>), он окажется
            в файле.
          </li>
          <li>
            Файлы лежат локально в данных приложения (доступ только у вашей учётной записи), с
            ротацией по размеру — см. «Настройки → Логи сессий».
          </li>
        </ul>
        <label className="mt-1 flex items-center gap-2 text-body">
          <Checkbox checked={dontAsk} onCheckedChange={(c) => setDontAsk(c === true)} />
          Больше не предупреждать
        </label>
      </div>
    </Dialog>
  );
}
