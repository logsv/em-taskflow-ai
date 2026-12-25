"""
Python RAG Database Service
Owns PostgreSQL pdf_chunks table vector & full-text persistence, hybrid search, document listing, and deletion.
A failed read or write raises, so callers never mistake an outage for "saved" or "no documents".
"""

import os
import logging
from typing import List, Dict, Any, Optional
from app.telemetry.tracer import trace_observation
from app.telemetry.safe import log_handled

logger = logging.getLogger(__name__)

# Columns added after the first release; ADD COLUMN IF NOT EXISTS keeps older tables working.
_ADDED_COLUMNS = (
    "document_id VARCHAR(255)",
    "token_count INT DEFAULT 0",
    "parent_content TEXT",
    "embedding_json TEXT",
    "embedding vector(768)",
)


class RAGDatabaseService:
    """PostgreSQL RAG Vector & Full-Text Persistence Service."""

    def __init__(self):
        self.host = os.getenv("POSTGRES_HOST", "postgres")
        self.port = int(os.getenv("POSTGRES_PORT", "5432"))
        self.dbname = os.getenv("POSTGRES_DB", "taskflow_ai")
        self.user = os.getenv("POSTGRES_USER", "taskflow")
        self.password = os.getenv("POSTGRES_PASSWORD", "taskflow")
        self._ensure_table_exists()

    def _get_connection(self, autocommit: bool = False):
        """Establish connection to PostgreSQL DB."""
        import psycopg
        from psycopg.rows import dict_row

        conn_str = f"host={self.host} port={self.port} dbname={self.dbname} user={self.user} password={self.password} connect_timeout=3"
        return psycopg.connect(conn_str, row_factory=dict_row, autocommit=autocommit)

    def _ensure_table_exists(self) -> bool:
        """Create the pdf_chunks table and search indexes if they do not exist. Safe to repeat."""
        try:
            # autocommit: one optional step that fails must not undo the steps before it.
            with self._get_connection(autocommit=True) as conn:
                conn.execute("CREATE EXTENSION IF NOT EXISTS vector;")
                conn.execute("""
                    CREATE TABLE IF NOT EXISTS pdf_chunks (
                        id VARCHAR(255) PRIMARY KEY,
                        document_id VARCHAR(255),
                        filename VARCHAR(255) NOT NULL,
                        chunk_index INT NOT NULL,
                        content TEXT NOT NULL,
                        parent_content TEXT,
                        token_count INT DEFAULT 0,
                        embedding_json TEXT,
                        embedding vector(768),
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                    );
                """)
                for column in _ADDED_COLUMNS:
                    conn.execute(f"ALTER TABLE pdf_chunks ADD COLUMN IF NOT EXISTS {column};")
                conn.execute("ALTER TABLE pdf_chunks ALTER COLUMN document_id DROP NOT NULL;")
                conn.execute("ALTER TABLE pdf_chunks ALTER COLUMN parent_content DROP NOT NULL;")
                conn.execute("CREATE INDEX IF NOT EXISTS idx_pdf_chunks_filename ON pdf_chunks(filename);")
                conn.execute("CREATE INDEX IF NOT EXISTS idx_pdf_chunks_fts ON pdf_chunks USING gin(to_tsvector('english', content));")
                conn.execute("CREATE INDEX IF NOT EXISTS idx_pdf_chunks_embedding ON pdf_chunks USING hnsw (embedding vector_cosine_ops);")
                conn.execute("UPDATE pdf_chunks SET embedding = embedding_json::vector WHERE embedding IS NULL AND embedding_json IS NOT NULL;")
            logger.info("PostgreSQL pdf_chunks table and indexes are ready.")
            return True
        except Exception as e:
            # Startup goes on without the database; the next upload tries again.
            logger.error(f"PostgreSQL pdf_chunks setup failed: {e}")
            return False

    def _fetch_ollama_embedding(self, text: str, cached_url: Optional[str] = None) -> tuple[Optional[str], Optional[str]]:
        """Optionally compute Ollama nomic-embed-text vector embedding for embedding_json column."""
        import httpx
        import json
        urls_to_try = [cached_url] if (cached_url and cached_url.startswith("http")) else [
            os.getenv("OLLAMA_BASE_URL", "http://host.docker.internal:11434"),
            "http://host.docker.internal:11434",
            "http://localhost:11434",
            "http://127.0.0.1:11434",
        ]
        model_name = os.getenv("RAG_EMBEDDING_MODEL", "nomic-embed-text")
        for url in urls_to_try:
            if not url or not url.startswith("http"):
                continue
            try:
                res = httpx.post(
                    f"{url}/api/embeddings",
                    json={"model": model_name, "prompt": text[:2000]},
                    timeout=20.0
                )
                if res.status_code == 200:
                    emb = res.json().get("embedding")
                    if emb and isinstance(emb, list):
                        return json.dumps(emb), url
            except Exception as exc:
                log_handled("app.services.rag_processor.database._fetch_ollama_embedding", exc)
        return None, cached_url

    def upsert_chunks(self, filename: str, chunks: List[Dict[str, Any]]) -> bool:
        """Replace a document's chunks in one transaction. Raises if they were not stored."""
        if not chunks:
            return True

        self._ensure_table_exists()
        # Embed first, so a slow model does not hold the transaction open.
        rows = []
        ollama_url = None
        for c in chunks:
            content = c.get("content", "")
            embedding, ollama_url = self._fetch_ollama_embedding(content, ollama_url)
            index = c.get("chunk_index", 0)
            rows.append((
                f"{filename}-chunk-{index}", filename, filename, index, content,
                c.get("parent_content") or content, c.get("token_count", 0), embedding, embedding,
            ))
        missing = sum(1 for r in rows if r[-1] is None)
        if missing:
            logger.warning(f"{missing} of {len(rows)} chunks of {filename} have no embedding; they are found by keyword only.")

        with self._get_connection() as conn:
            with conn.cursor() as cur:
                cur.execute("DELETE FROM pdf_chunks WHERE filename = %s;", (filename,))
                cur.executemany("""
                    INSERT INTO pdf_chunks (id, document_id, filename, chunk_index, content, parent_content, token_count, embedding_json, embedding)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s::vector);
                """, rows)
        return True

    def get_document_chunks(self, filename: str, top_k: int = 500) -> List[Dict[str, Any]]:
        """Fetch all chunks for a specific document ordered by chunk_index."""
        with self._get_connection() as conn:
            rows = conn.execute("""
                SELECT id, filename, chunk_index, content, COALESCE(parent_content, content) AS parent_content,
                       COALESCE(token_count, 0) AS token_count
                FROM pdf_chunks
                WHERE filename = %s
                ORDER BY chunk_index ASC
                LIMIT %s;
            """, (filename, top_k)).fetchall()
        return [{**r, "score": 1.0} for r in rows]

    @trace_observation("hybrid_search")
    def hybrid_search(self, query_text: str, top_k: int = 5, filter_filename: str = "") -> List[Dict[str, Any]]:
        """
        Hybrid search: full-text and vector ranks combined with RRF. Full-text only when the
        question cannot be embedded.
        """
        if not query_text or not query_text.strip():
            if filter_filename:
                return self.get_document_chunks(filter_filename, top_k=top_k)
            return []

        query_emb_json, _ = self._fetch_ollama_embedding(query_text)
        with self._get_connection() as conn:
            with conn.cursor() as cur:
                if query_emb_json:
                    # Full RRF Hybrid Search
                    query_sql = """
                        WITH sparse AS (
                            SELECT id, row_number() over(order by ts_rank_cd(to_tsvector('english', content), websearch_to_tsquery('english', %s)) DESC) as rank
                            FROM pdf_chunks
                            WHERE to_tsvector('english', content) @@ websearch_to_tsquery('english', %s)
                    """
                    params = [query_text, query_text]
                    if filter_filename:
                        query_sql += " AND filename = %s"
                        params.append(filter_filename)
                    query_sql += """
                            LIMIT 60
                        ),
                        dense AS (
                            SELECT id, row_number() over(order by embedding <=> %s::vector) as rank
                            FROM pdf_chunks
                            WHERE embedding IS NOT NULL
                    """
                    params.append(query_emb_json)
                    if filter_filename:
                        query_sql += " AND filename = %s"
                        params.append(filter_filename)
                    query_sql += """
                            LIMIT 60
                        )
                        SELECT p.id, p.filename, p.chunk_index, p.content, COALESCE(p.parent_content, p.content) AS parent_content, COALESCE(p.token_count, 0) AS token_count,
                               COALESCE(1.0 / (60 + s.rank), 0.0) + COALESCE(1.0 / (60 + d.rank), 0.0) AS rrf_score,
                               1 - (p.embedding <=> %s::vector) AS similarity
                        FROM pdf_chunks p
                        LEFT JOIN sparse s ON p.id = s.id
                        LEFT JOIN dense d ON p.id = d.id
                        WHERE s.id IS NOT NULL OR d.id IS NOT NULL
                        ORDER BY rrf_score DESC
                        LIMIT %s;
                    """
                    params.extend([query_emb_json, top_k])
                else:
                    # Fallback to sparse only if embedding fails
                    query_sql = """
                        SELECT id, filename, chunk_index, content, COALESCE(parent_content, content) AS parent_content, COALESCE(token_count, 0) AS token_count,
                               ts_rank_cd(to_tsvector('english', content), websearch_to_tsquery('english', %s)) AS rrf_score
                        FROM pdf_chunks
                        WHERE to_tsvector('english', content) @@ websearch_to_tsquery('english', %s)
                    """
                    params = [query_text, query_text]

                    if filter_filename:
                        query_sql += " AND filename = %s"
                        params.append(filter_filename)

                    query_sql += " ORDER BY rrf_score DESC LIMIT %s;"
                    params.append(top_k)

                cur.execute(query_sql, params)
                rows = cur.fetchall()

                results = []
                for r in rows:
                    results.append({
                        "id": r["id"],
                        "filename": r["filename"],
                        "chunk_index": r["chunk_index"],
                        "content": r["content"],
                        "parent_content": r["parent_content"] or "",
                        "token_count": r["token_count"] or 0,
                        "score": float(r["rrf_score"]),
                        "similarity": r.get("similarity"),  # None: not embedded
                    })
                return results

    def list_documents(self) -> List[Dict[str, Any]]:
        """List distinct ingested documents from pdf_chunks table."""
        with self._get_connection() as conn:
            rows = conn.execute("""
                SELECT filename, COUNT(*) AS total_chunks, MIN(created_at) AS created_at
                FROM pdf_chunks
                GROUP BY filename
                ORDER BY MIN(created_at) DESC;
            """).fetchall()
        return [{
            "filename": r["filename"],
            "total_chunks": int(r["total_chunks"]),
            "created_at": str(r["created_at"]),
        } for r in rows]

    def delete_document(self, filename: str) -> int:
        """Delete a document's chunks. Returns how many were deleted."""
        with self._get_connection() as conn:
            return conn.execute("DELETE FROM pdf_chunks WHERE filename = %s;", (filename,)).rowcount
