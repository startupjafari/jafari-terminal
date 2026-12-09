//! Structural check of an OpenSSH KRL (PROTOCOL.krl, format 1) before it
//! becomes sshd's `RevokedKeys`: sshd refuses **every** public-key login
//! when that file is unreadable, so garbage must never reach it.

const MAGIC: [u8; 8] = *b"SSHKRL\n\0";
const SECTION_SIGNATURE: u8 = 4;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct KrlInfo {
    /// `krl_version` of the header.
    pub version: u64,
    pub sections: usize,
}

struct Reader<'a>(&'a [u8]);

impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8], String> {
        if self.0.len() < n {
            return Err("truncated".into());
        }
        let (head, tail) = self.0.split_at(n);
        self.0 = tail;
        Ok(head)
    }
    fn u8(&mut self) -> Result<u8, String> {
        Ok(self.take(1)?[0])
    }
    fn u32(&mut self) -> Result<u32, String> {
        let b = self.take(4)?;
        Ok(u32::from_be_bytes([b[0], b[1], b[2], b[3]]))
    }
    fn u64(&mut self) -> Result<u64, String> {
        let b = self.take(8)?;
        let mut a = [0u8; 8];
        a.copy_from_slice(b);
        Ok(u64::from_be_bytes(a))
    }
    fn string(&mut self) -> Result<&'a [u8], String> {
        let len = usize::try_from(self.u32()?).map_err(|_| "length overflow".to_owned())?;
        self.take(len)
    }
}

/// Walks the header and every section; the file must end exactly at a
/// section boundary.
pub fn check(bytes: &[u8]) -> Result<KrlInfo, String> {
    let mut r = Reader(bytes);
    if r.take(8)
        .map_err(|_| "shorter than a KRL header".to_owned())?
        != MAGIC
    {
        return Err("not an OpenSSH KRL (bad magic)".into());
    }
    let format = r.u32()?;
    if format != 1 {
        return Err(format!("unsupported KRL format version {format}"));
    }
    let version = r.u64()?;
    let _generated = r.u64()?;
    let _flags = r.u64()?;
    let _reserved = r.string()?;
    let _comment = r.string()?;
    let mut sections = 0;
    while !r.0.is_empty() {
        let kind = r.u8()?;
        match kind {
            1..=3 | 5 => {
                r.string()?;
            }
            SECTION_SIGNATURE => {
                r.string()?;
                r.string()?;
            }
            other => return Err(format!("unknown KRL section type {other}")),
        }
        sections += 1;
    }
    Ok(KrlInfo { version, sections })
}

#[cfg(test)]
mod tests {
    use super::*;
    use jafari_team_ca::{CaRevocations, Krl};

    #[test]
    fn accepts_what_the_team_ca_encodes() {
        let empty = Krl {
            version: 7,
            comment: "acme".into(),
            ..Default::default()
        };
        assert_eq!(
            check(&empty.encode(1_700_000_000)).unwrap(),
            KrlInfo {
                version: 7,
                sections: 0
            }
        );
        let full = Krl {
            version: 9,
            comment: String::new(),
            cas: vec![CaRevocations {
                ca_key: vec![1, 2, 3],
                serials: vec![1001, 5],
                key_ids: vec!["bob@acme/laptop/3".into()],
            }],
            keys: vec![vec![9; 51]],
        };
        assert_eq!(
            check(&full.encode(0)).unwrap(),
            KrlInfo {
                version: 9,
                sections: 2
            }
        );
    }

    #[test]
    fn refuses_garbage_truncation_and_trailing_bytes() {
        assert!(check(b"").is_err());
        assert!(check(b"not a krl at all, definitely").is_err());
        let good = Krl {
            version: 1,
            cas: vec![CaRevocations {
                ca_key: vec![1],
                serials: vec![1],
                key_ids: vec![],
            }],
            ..Default::default()
        }
        .encode(0);
        assert!(check(&good[..good.len() - 1]).is_err());
        let mut trailing = good.clone();
        trailing.push(0xff);
        assert!(check(&trailing).is_err());
        let mut format2 = good;
        format2[11] = 2;
        assert!(check(&format2).is_err());
    }
}
