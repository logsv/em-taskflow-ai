/**
 * Episodic memory rows (chat_memories, migration 009, ADR-014).
 * Methods are mixed into DatabaseService (src/db/postgres.js); `this` is the service.
 * Every method needs PostgreSQL: there is no in-memory fallback for memories.
 */

const COLUMNS = `id, kind, subject_type, subject_id, content, embedding_model, source_thread_id,
  source_message_id, created_at, invalidated_at, superseded_by`;
const iso = (v) => (v instanceof Date ? v.toISOString() : v ?? null);

function mapMemoryRow(row) {
  return {
    id: Number(row.id),
    kind: row.kind,
    subjectType: row.subject_type,
    subjectId: row.subject_id ?? null,
    content: row.content,
    embeddingModel: row.embedding_model ?? null,
    sourceThreadId: row.source_thread_id ?? null,
    sourceMessageId: row.source_message_id == null ? null : Number(row.source_message_id),
    createdAt: iso(row.created_at),
    invalidatedAt: iso(row.invalidated_at),
    supersededBy: row.superseded_by == null ? null : Number(row.superseded_by),
    ...(row.score == null ? {} : { score: Number(row.score) }),
  };
}

/** pgvector text literal for a numeric array. */
function toVector(embedding) {
  return Array.isArray(embedding) && embedding.length > 0 ? `[${embedding.map(Number).join(',')}]` : null;
}

async function insertWith(q, m) {
  const res = await q.query(
    `
      INSERT INTO chat_memories (kind, subject_type, subject_id, content, embedding, embedding_model,
                                 source_thread_id, source_message_id)
      VALUES ($1, $2, $3, $4, $5::vector, $6, $7, $8)
      RETURNING ${COLUMNS}
    `,
    [m.kind, m.subjectType, m.subjectId ?? null, m.content, toVector(m.embedding), m.embedding ? m.embeddingModel : null,
      m.sourceThreadId ?? null, m.sourceMessageId ?? null],
  );
  return mapMemoryRow(res.rows[0]);
}

const STATUS_FILTER = {
  active: 'invalidated_at IS NULL',
  inactive: 'invalidated_at IS NOT NULL',
  all: 'TRUE',
};

export class MemoryRepository {
  /**
   * @param {{kind, subjectType, subjectId?, content, embedding?, embeddingModel?, sourceThreadId?, sourceMessageId?}} memory
   */
  async insertMemory(memory) {
    await this.ensureInitialized();
    return insertWith(this.pool, memory);
  }

  /** Replace an active memory with a corrected one; the old row stays, marked superseded. */
  async supersedeMemory(oldId, memory) {
    await this.ensureInitialized();
    return this.withTransaction(async (client) => {
      const created = await insertWith(client, memory);
      const res = await client.query(
        'UPDATE chat_memories SET invalidated_at = NOW(), superseded_by = $2 WHERE id = $1 AND invalidated_at IS NULL',
        [oldId, created.id],
      );
      if (res.rowCount === 0) throw new Error(`Memory ${oldId} is not active; nothing superseded`);
      return created;
    });
  }

  /** Mark an active memory as no longer true. Returns true when a row changed. */
  async invalidateMemory(id) {
    await this.ensureInitialized();
    const res = await this.pool.query(
      'UPDATE chat_memories SET invalidated_at = NOW() WHERE id = $1 AND invalidated_at IS NULL',
      [id],
    );
    return res.rowCount > 0;
  }

  /** Active memories nearest to `embedding` (cosine), only among rows embedded with `model`. */
  async searchMemoriesByVector(embedding, model, limit = 20) {
    await this.ensureInitialized();
    const res = await this.pool.query(
      `
        SELECT ${COLUMNS}, 1 - (embedding <=> $1::vector) AS score FROM chat_memories
        WHERE invalidated_at IS NULL AND embedding IS NOT NULL AND embedding_model = $2
        ORDER BY embedding <=> $1::vector
        LIMIT $3
      `,
      [toVector(embedding), model, limit],
    );
    return res.rows.map(mapMemoryRow);
  }

  /**
   * Active memories sharing any stemmed word with `query` (English full-text, OR of the words;
   * an AND query would almost never match a whole question), most matches first.
   */
  async searchMemoriesByText(query, limit = 20) {
    await this.ensureInitialized();
    const res = await this.pool.query(
      `
        SELECT ${COLUMNS}, ts_rank_cd(content_tsv, words.q) AS score
        FROM chat_memories,
             (SELECT CAST(NULLIF(replace(plainto_tsquery('english', $1)::text, '&', '|'), '') AS tsquery) AS q) words
        WHERE invalidated_at IS NULL AND content_tsv @@ words.q
        ORDER BY score DESC
        LIMIT $2
      `,
      [String(query || ''), limit],
    );
    return res.rows.map(mapMemoryRow);
  }

  /**
   * Memories for the Admin view, newest first.
   * @param {{status?: 'active'|'inactive'|'all', subjectType?: string, search?: string, limit?: number, offset?: number}} filters
   * @returns {Promise<{memories: Array, total: number}>}
   */
  async listMemories({ status = 'active', subjectType = null, search = '', limit = 50, offset = 0 } = {}) {
    await this.ensureInitialized();
    const where = [STATUS_FILTER[status] || STATUS_FILTER.active];
    const params = [];
    if (subjectType) {
      params.push(subjectType);
      where.push(`subject_type = $${params.length}`);
    }
    if (search) {
      params.push(`%${String(search).replace(/[\\%_]/g, '\\$&')}%`);
      where.push(`(content ILIKE $${params.length} OR subject_id ILIKE $${params.length})`);
    }
    params.push(Math.max(1, Math.min(200, Number(limit) || 50)), Math.max(0, Number(offset) || 0));
    const res = await this.pool.query(
      `
        SELECT ${COLUMNS}, COUNT(*) OVER () AS total FROM chat_memories
        WHERE ${where.join(' AND ')}
        ORDER BY created_at DESC, id DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}
      `,
      params,
    );
    return { memories: res.rows.map(mapMemoryRow), total: res.rows.length > 0 ? Number(res.rows[0].total) : 0 };
  }

  /** Active memory counts for the Admin view: total, and how many lack a vector from `model`. */
  async getMemoryStats(model) {
    await this.ensureInitialized();
    const res = await this.pool.query(
      `
        SELECT COUNT(*) FILTER (WHERE invalidated_at IS NULL) AS active,
               COUNT(*) FILTER (WHERE invalidated_at IS NOT NULL) AS inactive,
               COUNT(*) FILTER (WHERE invalidated_at IS NULL
                                  AND (embedding IS NULL OR embedding_model IS DISTINCT FROM $1)) AS needs_embedding
        FROM chat_memories
      `,
      [model],
    );
    const row = res.rows[0];
    return { active: Number(row.active), inactive: Number(row.inactive), needsEmbedding: Number(row.needs_embedding) };
  }

  /**
   * Correct an active memory in place (Admin edit): new content, and the vector for it, or no
   * vector when embedding was unavailable. Returns the row, or null when it is not active.
   */
  async editMemory(id, { kind, content, embedding = null, embeddingModel = null }) {
    await this.ensureInitialized();
    const res = await this.pool.query(
      `
        UPDATE chat_memories
        SET kind = COALESCE($2, kind), content = $3, embedding = $4::vector, embedding_model = $5
        WHERE id = $1 AND invalidated_at IS NULL
        RETURNING ${COLUMNS}
      `,
      [id, kind || null, content, toVector(embedding), embedding ? embeddingModel : null],
    );
    return res.rows[0] ? mapMemoryRow(res.rows[0]) : null;
  }

  /**
   * Delete a memory and every earlier version it superseded. Returns the deleted ids
   * (empty when the memory does not exist).
   */
  async deleteMemory(id) {
    await this.ensureInitialized();
    const res = await this.pool.query(
      `
        WITH RECURSIVE chain AS (
          SELECT id FROM chat_memories WHERE id = $1
          UNION
          SELECT m.id FROM chat_memories m JOIN chain c ON m.superseded_by = c.id
        )
        DELETE FROM chat_memories WHERE id IN (SELECT id FROM chain)
        RETURNING id
      `,
      [id],
    );
    return res.rows.map((r) => Number(r.id));
  }

  /**
   * Retention: delete active memories created more than `retentionDays` ago, and superseded or
   * invalidated versions invalidated more than `historyDays` ago.
   */
  async purgeExpiredMemories({ retentionDays, historyDays }) {
    await this.ensureInitialized();
    return this.withTransaction(async (client) => {
      const expired = await client.query(
        `DELETE FROM chat_memories WHERE invalidated_at IS NULL AND created_at < NOW() - make_interval(days => $1::int)`,
        [retentionDays],
      );
      const history = await client.query(
        `DELETE FROM chat_memories WHERE invalidated_at IS NOT NULL AND invalidated_at < NOW() - make_interval(days => $1::int)`,
        [historyDays],
      );
      return { expired: expired.rowCount, history: history.rowCount };
    });
  }

  /** Active memories with no vector, or a vector from another model than `model`; oldest first. */
  async listMemoriesNeedingEmbedding(model, limit = 32) {
    await this.ensureInitialized();
    const res = await this.pool.query(
      `
        SELECT ${COLUMNS} FROM chat_memories
        WHERE invalidated_at IS NULL AND (embedding IS NULL OR embedding_model IS DISTINCT FROM $1)
        ORDER BY id
        LIMIT $2
      `,
      [model, limit],
    );
    return res.rows.map(mapMemoryRow);
  }

  /** Store a re-computed vector, only if the content is still what was embedded. */
  async setMemoryEmbedding(id, content, embedding, model) {
    await this.ensureInitialized();
    const res = await this.pool.query(
      'UPDATE chat_memories SET embedding = $3::vector, embedding_model = $4 WHERE id = $1 AND content = $2',
      [id, content, toVector(embedding), model],
    );
    return res.rowCount > 0;
  }
}
