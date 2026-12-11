import { describe, expect, it } from 'vitest';
import type { AuditRecord } from '@jafari-terminal/shared-types/team';

import { auditToCsv, csvCell } from './csv';

describe('audit CSV', () => {
  it('quotes cells and defuses spreadsheet formulas', () => {
    expect(csvCell('plain')).toBe('plain');
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('=HYPERLINK("http://x")')).toBe('"\'=HYPERLINK(""http://x"")"');
    expect(csvCell('-1+1')).toBe("'-1+1");
    expect(csvCell(null)).toBe('');
  });

  it('writes a header and one line per record', () => {
    const record: AuditRecord = {
      seq: 7,
      at: 1_800_000_000,
      source: 'client',
      kind: 'action',
      memberId: 'm1',
      memberLogin: 'alice',
      deviceId: null,
      serverId: 's1',
      serverName: 'web-1',
      environment: 'production',
      details: { preview: 'systemctl restart nginx', sudo: true },
      hash: 'ab12',
    };
    const lines = auditToCsv([record]).trimEnd().split('\r\n');
    expect(lines[0]).toBe(
      'seq,at,source,kind,memberId,memberLogin,deviceId,serverId,serverName,environment,details,hash',
    );
    expect(lines[1]).toBe(
      '7,2027-01-15T08:00:00.000Z,client,action,m1,alice,,s1,web-1,production,"{""preview"":""systemctl restart nginx"",""sudo"":true}",ab12',
    );
  });
});
