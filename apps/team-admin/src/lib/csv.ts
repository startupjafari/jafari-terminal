import type { AuditRecord } from '@jafari-terminal/shared-types/team';

import { isoTime } from './format';

/**
 * One CSV cell. Besides quoting, a leading `=`, `+`, `-`, `@`, tab or CR is
 * prefixed with an apostrophe: audit fields contain text typed by other people
 * (command previews, reasons) and the file will be opened in a spreadsheet.
 */
export function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export const AUDIT_CSV_HEADER = [
  'seq',
  'at',
  'source',
  'kind',
  'memberId',
  'memberLogin',
  'deviceId',
  'serverId',
  'serverName',
  'environment',
  'details',
  'hash',
] as const;

export function auditToCsv(records: readonly AuditRecord[]): string {
  const lines = [AUDIT_CSV_HEADER.join(',')];
  for (const r of records) {
    lines.push(
      [
        r.seq,
        isoTime(r.at),
        r.source,
        r.kind,
        r.memberId,
        r.memberLogin,
        r.deviceId,
        r.serverId,
        r.serverName,
        r.environment,
        JSON.stringify(r.details ?? {}),
        r.hash,
      ]
        .map(csvCell)
        .join(','),
    );
  }
  return lines.join('\r\n') + '\r\n';
}

/** Hands a text file to the browser's download flow (no network involved). */
export function downloadText(filename: string, text: string, mime = 'text/csv;charset=utf-8') {
  // BOM: spreadsheet apps otherwise guess a legacy code page for Cyrillic.
  const blob = new Blob(['﻿', text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
