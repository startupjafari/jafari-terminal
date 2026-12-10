//! PostgreSQL side of [`GatewayTx`] (a child of `store::pg`, so it reaches
//! the transaction it runs in).

use async_trait::async_trait;
use sqlx::Row;

use super::{PgTx, e, jp, js};
use crate::store::StoreResult;
use crate::store::gateway::{ChunkRow, GatewayTx, GwSessionFilter, GwSessionRow, status_str};

fn rows_from(data: Vec<String>) -> StoreResult<Vec<GwSessionRow>> {
    data.iter().map(|d| jp(d)).collect()
}

/// The filters of a session listing, binds `$1`–`$9` (`bind_session_filter`).
const SESSIONS_WHERE: &str = "($1::text IS NULL OR member_id = $1) \
     AND ($2::text IS NULL OR server_id = $2) AND ($3::text IS NULL OR gateway_id = $3) \
     AND ($4::text IS NULL OR status = $4) AND ($5::boolean IS NULL OR recorded = $5) \
     AND ($6::bigint IS NULL OR started_at >= $6) AND ($7::bigint IS NULL OR started_at < $7) \
     AND ($8::bigint IS NULL OR (started_at, id) < ($8, $9::text))";

type PgQuery<'q> = sqlx::query::Query<'q, sqlx::Postgres, sqlx::postgres::PgArguments>;

/// Binds `$1`–`$9` of [`SESSIONS_WHERE`]: the listing and its count share them.
fn bind_session_filter<'q>(query: PgQuery<'q>, f: &GwSessionFilter) -> PgQuery<'q> {
    let (before_at, before_id) = match &f.before {
        Some((at, id)) => (Some(*at), Some(id.clone())),
        None => (None, None),
    };
    query
        .bind(f.member_id.as_deref())
        .bind(f.server_id.as_deref())
        .bind(f.gateway_id.as_deref())
        .bind(f.status.map(status_str))
        .bind(f.recorded)
        .bind(f.from)
        .bind(f.to)
        .bind(before_at)
        .bind(before_id)
}

#[async_trait]
impl GatewayTx for PgTx {
    async fn gw_session_put(&mut self, row: &GwSessionRow) -> StoreResult<()> {
        sqlx::query(
            "INSERT INTO gateway_sessions \
             (id, gateway_id, member_id, server_id, started_at, ended_at, status, recorded, \
             purged, data) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) \
             ON CONFLICT (id) DO UPDATE SET ended_at = EXCLUDED.ended_at, \
             status = EXCLUDED.status, purged = EXCLUDED.purged, data = EXCLUDED.data",
        )
        .bind(&row.id)
        .bind(&row.gateway_id)
        .bind(&row.member_id)
        .bind(&row.server_id)
        .bind(row.started_at)
        .bind(row.ended_at)
        .bind(status_str(row.status))
        .bind(row.recorded)
        .bind(row.purged_at.is_some())
        .bind(js(row)?)
        .execute(&mut *self.tx)
        .await
        .map_err(e)?;
        Ok(())
    }

    async fn gw_session_get(&mut self, id: &str) -> StoreResult<Option<GwSessionRow>> {
        let data: Option<String> =
            sqlx::query_scalar("SELECT data FROM gateway_sessions WHERE id = $1 FOR UPDATE")
                .bind(id)
                .fetch_optional(&mut *self.tx)
                .await
                .map_err(e)?;
        data.as_deref().map(jp).transpose()
    }

    async fn gw_sessions(&mut self, f: &GwSessionFilter) -> StoreResult<Vec<GwSessionRow>> {
        let order = if f.ascending { "ASC" } else { "DESC" };
        let sql = format!(
            "SELECT data FROM gateway_sessions WHERE {SESSIONS_WHERE} \
             ORDER BY started_at {order}, id {order} LIMIT $10 OFFSET $11"
        );
        let data: Vec<String> = bind_session_filter(sqlx::query(sqlx::AssertSqlSafe(sql)), f)
            .bind(f.limit)
            .bind(f.offset.max(0))
            .fetch_all(&mut *self.tx)
            .await
            .map_err(e)?
            .iter()
            .map(|row| row.try_get(0))
            .collect::<Result<_, _>>()
            .map_err(e)?;
        rows_from(data)
    }

    async fn gw_sessions_count(&mut self, f: &GwSessionFilter) -> StoreResult<u64> {
        let sql = format!("SELECT COUNT(*) FROM gateway_sessions WHERE {SESSIONS_WHERE}");
        let n: i64 = bind_session_filter(sqlx::query(sqlx::AssertSqlSafe(sql)), f)
            .fetch_one(&mut *self.tx)
            .await
            .map_err(e)?
            .try_get(0)
            .map_err(e)?;
        Ok(u64::try_from(n).unwrap_or(0))
    }

    async fn gw_sessions_to_purge(
        &mut self,
        ended_before: i64,
        limit: i64,
    ) -> StoreResult<Vec<GwSessionRow>> {
        let data: Vec<String> = sqlx::query_scalar(
            "SELECT data FROM gateway_sessions WHERE recorded AND NOT purged \
             AND ended_at < $1 ORDER BY ended_at LIMIT $2",
        )
        .bind(ended_before)
        .bind(limit)
        .fetch_all(&mut *self.tx)
        .await
        .map_err(e)?;
        rows_from(data)
    }

    async fn gw_chunk_insert(
        &mut self,
        session_id: &str,
        chunk: &ChunkRow,
        at: i64,
    ) -> StoreResult<()> {
        sqlx::query(
            "INSERT INTO gateway_recording_chunks (session_id, seq, data, chain, at) \
             VALUES ($1,$2,$3,$4,$5)",
        )
        .bind(session_id)
        .bind(chunk.seq)
        .bind(&chunk.data)
        .bind(&chunk.chain)
        .bind(at)
        .execute(&mut *self.tx)
        .await
        .map_err(e)?;
        Ok(())
    }

    async fn gw_chunk_get(&mut self, session_id: &str, seq: i64) -> StoreResult<Option<ChunkRow>> {
        let row: Option<(Vec<u8>, String)> = sqlx::query_as(
            "SELECT data, chain FROM gateway_recording_chunks WHERE session_id = $1 AND seq = $2",
        )
        .bind(session_id)
        .bind(seq)
        .fetch_optional(&mut *self.tx)
        .await
        .map_err(e)?;
        Ok(row.map(|(data, chain)| ChunkRow { seq, data, chain }))
    }

    async fn gw_chunks(
        &mut self,
        session_id: &str,
        after: i64,
        limit: i64,
    ) -> StoreResult<Vec<ChunkRow>> {
        let rows: Vec<(i64, Vec<u8>, String)> = sqlx::query_as(
            "SELECT seq, data, chain FROM gateway_recording_chunks \
             WHERE session_id = $1 AND seq > $2 ORDER BY seq LIMIT $3",
        )
        .bind(session_id)
        .bind(after)
        .bind(limit)
        .fetch_all(&mut *self.tx)
        .await
        .map_err(e)?;
        Ok(rows
            .into_iter()
            .map(|(seq, data, chain)| ChunkRow { seq, data, chain })
            .collect())
    }

    async fn gw_chunks_delete(&mut self, session_id: &str) -> StoreResult<()> {
        sqlx::query("DELETE FROM gateway_recording_chunks WHERE session_id = $1")
            .bind(session_id)
            .execute(&mut *self.tx)
            .await
            .map_err(e)?;
        Ok(())
    }
}
