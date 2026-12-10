//! In-memory side of [`GatewayTx`] (a child of `store::mem`).

use async_trait::async_trait;

use super::{MemTx, upsert};
use crate::store::gateway::{ChunkRow, GatewayTx, GwSessionFilter, GwSessionRow};
use crate::store::{StoreError, StoreResult};

#[async_trait]
impl GatewayTx for MemTx {
    async fn gw_session_put(&mut self, row: &GwSessionRow) -> StoreResult<()> {
        upsert(&mut self.work.gw_sessions, row, |r| r.id == row.id);
        Ok(())
    }

    async fn gw_session_get(&mut self, id: &str) -> StoreResult<Option<GwSessionRow>> {
        Ok(self.work.gw_sessions.iter().find(|r| r.id == id).cloned())
    }

    async fn gw_sessions(&mut self, f: &GwSessionFilter) -> StoreResult<Vec<GwSessionRow>> {
        let mut rows: Vec<GwSessionRow> = self
            .work
            .gw_sessions
            .iter()
            .filter(|r| f.matches(r))
            .cloned()
            .collect();
        rows.sort_by(|a, b| (b.started_at, &b.id).cmp(&(a.started_at, &a.id)));
        if f.ascending {
            rows.reverse();
        }
        Ok(rows
            .into_iter()
            .skip(usize::try_from(f.offset).unwrap_or(0))
            .take(usize::try_from(f.limit).unwrap_or(0))
            .collect())
    }

    async fn gw_sessions_count(&mut self, f: &GwSessionFilter) -> StoreResult<u64> {
        Ok(self
            .work
            .gw_sessions
            .iter()
            .filter(|r| f.matches(r))
            .count() as u64)
    }

    async fn gw_sessions_to_purge(
        &mut self,
        ended_before: i64,
        limit: i64,
    ) -> StoreResult<Vec<GwSessionRow>> {
        let mut rows: Vec<GwSessionRow> = self
            .work
            .gw_sessions
            .iter()
            .filter(|r| {
                r.recorded && r.purged_at.is_none() && r.ended_at.is_some_and(|t| t < ended_before)
            })
            .cloned()
            .collect();
        rows.sort_by_key(|r| r.ended_at);
        rows.truncate(usize::try_from(limit).unwrap_or(0));
        Ok(rows)
    }

    async fn gw_chunk_insert(
        &mut self,
        session_id: &str,
        chunk: &ChunkRow,
        _at: i64,
    ) -> StoreResult<()> {
        if self
            .work
            .gw_chunks
            .iter()
            .any(|(s, c)| s == session_id && c.seq == chunk.seq)
        {
            return Err(StoreError::Conflict("gateway_recording_chunks_pkey".into()));
        }
        self.work
            .gw_chunks
            .push((session_id.to_owned(), chunk.clone()));
        Ok(())
    }

    async fn gw_chunk_get(&mut self, session_id: &str, seq: i64) -> StoreResult<Option<ChunkRow>> {
        Ok(self
            .work
            .gw_chunks
            .iter()
            .find(|(s, c)| s == session_id && c.seq == seq)
            .map(|(_, c)| c.clone()))
    }

    async fn gw_chunks(
        &mut self,
        session_id: &str,
        after: i64,
        limit: i64,
    ) -> StoreResult<Vec<ChunkRow>> {
        let mut rows: Vec<ChunkRow> = self
            .work
            .gw_chunks
            .iter()
            .filter(|(s, c)| s == session_id && c.seq > after)
            .map(|(_, c)| c.clone())
            .collect();
        rows.sort_by_key(|c| c.seq);
        rows.truncate(usize::try_from(limit).unwrap_or(0));
        Ok(rows)
    }

    async fn gw_chunks_delete(&mut self, session_id: &str) -> StoreResult<()> {
        self.work.gw_chunks.retain(|(s, _)| s != session_id);
        Ok(())
    }
}
