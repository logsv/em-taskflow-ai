/**
 * Episodic memory rows (chat_memories, migration 009, ADR-014).
 * Methods are mixed into DatabaseService (src/db/postgres.js); `this` is the service.
 * Every method needs PostgreSQL: there is no in-memory fallback for memories.
 */

const COLUMNS = `id, kind, subject_type, subject_id, content, embedding_model, source_thread_id,
  source_message_id, created_at`;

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
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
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
}
