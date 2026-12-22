"""
Unit & Integration Tests for RAGDatabaseService (database.py)
"""

import psycopg
import pytest

from app.services.rag_processor.database import RAGDatabaseService


def test_db_upsert_and_hybrid_search():
    db = RAGDatabaseService()
    filename = "test_policy.pdf"
    chunks = [
        {
            "chunk_index": 0,
            "content": "EM TaskFlow AI engineering guidelines and local LLM performance standards.",
            "parent_content": "Full section on engineering standards",
            "token_count": 15,
        },
        {
            "chunk_index": 1,
            "content": "Remote work policy allows team members to work flexibly from any location.",
            "parent_content": "Full section on remote work policy",
            "token_count": 14,
        },
    ]

    # Test upsert
    success = db.upsert_chunks(filename, chunks)
    assert success is True

    # Test hybrid search
    results = db.hybrid_search("engineering standards", top_k=2)
    assert len(results) > 0
    assert "TaskFlow AI" in results[0]["content"]

    # Test listing documents
    docs = db.list_documents()
    doc_filenames = [d["filename"] for d in docs]
    assert filename in doc_filenames

    # Test deleting document
    deleted_count = db.delete_document(filename)
    assert deleted_count >= 1

    # Verify deleted
    docs_after = db.list_documents()
    doc_filenames_after = [d["filename"] for d in docs_after]
    assert filename not in doc_filenames_after


@pytest.fixture
def fresh_db(monkeypatch):
    """A service on an empty schema, as on a first install. Only ever inside the test database."""
    db = RAGDatabaseService()
    assert db.dbname == "taskflow_ai_test"
    schema = "fresh_install_test"
    connect = RAGDatabaseService._get_connection

    def in_schema(self, autocommit=False):
        conn = connect(self, autocommit=True)
        conn.execute(f"SET search_path TO {schema}, public")
        conn.autocommit = autocommit
        return conn

    with connect(db, autocommit=True) as conn:
        conn.execute("CREATE EXTENSION IF NOT EXISTS vector")
        conn.execute(f"DROP SCHEMA IF EXISTS {schema} CASCADE")
        conn.execute(f"CREATE SCHEMA {schema}")
    monkeypatch.setattr(RAGDatabaseService, "_get_connection", in_schema)
    monkeypatch.setattr(RAGDatabaseService, "_fetch_ollama_embedding", lambda self, text, url=None: (None, url))
    yield RAGDatabaseService
    with connect(db, autocommit=True) as conn:
        conn.execute(f"DROP SCHEMA IF EXISTS {schema} CASCADE")


def _chunk(content, index=0):
    return {"chunk_index": index, "content": content, "token_count": 5}


def test_first_install_keeps_documents_after_a_restart(fresh_db):
    fresh_db().upsert_chunks("refunds.txt", [_chunk("Refunds need approval from the duty manager.")])

    after_restart = fresh_db()  # a new instance shares nothing but the database
    assert [d["filename"] for d in after_restart.list_documents()] == ["refunds.txt"]
    assert "duty manager" in after_restart.hybrid_search("refunds approval")[0]["content"]


def test_table_from_the_first_release_is_upgraded(fresh_db):
    db = fresh_db()
    with db._get_connection(autocommit=True) as conn:
        conn.execute("ALTER TABLE pdf_chunks DROP COLUMN document_id, DROP COLUMN embedding")
    assert fresh_db().upsert_chunks("a.txt", [_chunk("Alpha")]) is True


def test_failed_upload_keeps_the_previous_version(fresh_db):
    db = fresh_db()
    db.upsert_chunks("plan.txt", [_chunk("The old plan")])
    with pytest.raises(psycopg.Error):
        db.upsert_chunks("plan.txt", [_chunk("The new plan"), _chunk("Same index twice")])
    assert [c["content"] for c in db.get_document_chunks("plan.txt")] == ["The old plan"]


def test_an_unreachable_database_is_an_error(monkeypatch):
    monkeypatch.setenv("POSTGRES_PORT", "1")
    db = RAGDatabaseService()
    with pytest.raises(psycopg.Error):
        db.upsert_chunks("a.txt", [_chunk("Alpha")])
    for read in (db.list_documents, lambda: db.hybrid_search("alpha"), lambda: db.delete_document("a.txt")):
        with pytest.raises(psycopg.Error):
            read()
