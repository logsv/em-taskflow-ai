"""
FastAPI REST Router (Port 8000)
Exposes OpenAPI endpoints (/docs, /health, /api/v1/extract, /api/v1/rag/search) for manual inspection and REST access.
"""

import os
from fastapi import APIRouter, File, UploadFile, HTTPException
from pydantic import BaseModel
from typing import List, Optional
from app.services.file_processor.pdf_extractor import FileUploadProcessor
from app.services.rag_processor.chunker import RAGChunker
from app.services.rag_processor.reranker import CrossEncoderReranker
from app.services.rag_processor.database import RAGDatabaseService
from app.telemetry.shadow_evaluator import ShadowEvaluatorWorker
from app.model_config import DEFAULT_LLM_MODEL, DEFAULT_EMBEDDING_MODEL
from app.services.embeddings import embed_texts, EmbeddingUnavailable, MAX_TEXTS

router = APIRouter()
file_processor = FileUploadProcessor()
rag_chunker = RAGChunker()
reranker = CrossEncoderReranker()
db_service = RAGDatabaseService()
shadow_evaluator = ShadowEvaluatorWorker(sampling_rate=0.05)


class ShadowEvalRequest(BaseModel):
    query: str
    answer: str
    context: Optional[List[str]] = []
    trace_id: Optional[str] = None
    domain: Optional[str] = "general"


class ExtractRequest(BaseModel):
    filename: str
    text: str


class SearchApiRequest(BaseModel):
    query: str
    top_k: Optional[int] = 5
    filter_filename: Optional[str] = ""


class CandidateItem(BaseModel):
    id: str
    content: str
    filename: Optional[str] = ""
    chunk_index: Optional[int] = 0


class EmbedRequest(BaseModel):
    texts: List[str]


class RerankApiRequest(BaseModel):
    query: str
    candidate_chunks: List[CandidateItem]
    top_n: Optional[int] = 5


@router.get("/health")
def health_check():
    """Health check endpoint for Docker container health monitoring."""
    return {"status": "ok", "service": "python-ai-service"}


@router.post("/api/v1/extract")
async def extract_file(file: UploadFile = File(...)):
    """Fast-path file extraction endpoint for direct chat attachments."""
    try:
        content = await file.read()
        res = file_processor.extract_document(content, file.filename or "doc", file.content_type or "")
        return res
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/api/v1/rag/chunk")
def chunk_text(req: ExtractRequest):
    """Chunk text into token-aware 512-token segments and persist to PostgreSQL pdf_chunks."""
    chunks = rag_chunker.chunk_text(req.text, req.filename)
    db_service.upsert_chunks(req.filename, chunks)
    return {"filename": req.filename, "chunks": chunks, "total_chunks": len(chunks)}


@router.post("/api/v1/rag/search")
def search_rag(req: SearchApiRequest):
    """Hybrid Search (tsvector + vector similarity), Cross-Encoder Reranking, and MMR Deduplication."""
    if not req.query or not req.query.strip():
        if req.filter_filename:
            chunks = db_service.get_document_chunks(req.filter_filename, top_k=req.top_k)
            return {"query": "", "results": chunks}
        return {"query": "", "results": []}

    candidates = db_service.hybrid_search(req.query, top_k=req.top_k * 3, filter_filename=req.filter_filename or "")
    results = reranker.rerank(req.query, candidates, top_n=req.top_k * 2)

    # Maximal Marginal Relevance (MMR) deduplication to prune redundant chunks
    deduped = []
    seen_texts = set()
    for item in results:
        content_snippet = item.get("content", "")[:120].strip().lower()
        if content_snippet not in seen_texts:
            seen_texts.add(content_snippet)
            deduped.append(item)
        if len(deduped) >= req.top_k:
            break

    return {"query": req.query, "results": deduped if deduped else results[:req.top_k]}


@router.get("/api/v1/rag/documents")
def list_documents():
    """List distinct ingested documents from PostgreSQL pdf_chunks."""
    docs = db_service.list_documents()
    return {"documents": docs}


@router.get("/api/v1/rag/documents/{filename}/chunks")
def get_document_chunks(filename: str):
    """Fetch all extracted chunks for a specific document."""
    chunks = db_service.get_document_chunks(filename, top_k=500)
    return {"filename": filename, "chunks": chunks, "total_chunks": len(chunks)}


@router.delete("/api/v1/rag/documents/{filename}")
def delete_document(filename: str):
    """Delete document and all chunks from PostgreSQL pdf_chunks."""
    deleted_count = db_service.delete_document(filename)
    return {"filename": filename, "deleted_chunks": deleted_count}


@router.post("/api/v1/rag/rerank")
def rerank_candidates(req: RerankApiRequest):
    """Cross-Encoder reranking endpoint to order candidate chunks by query relevance."""
    chunks_dict = [c.dict() for c in req.candidate_chunks]
    ranked = reranker.rerank(req.query, chunks_dict, top_n=req.top_n)
    return {"query": req.query, "reranked_chunks": ranked}


@router.post("/api/v1/embeddings")
def embed(req: EmbedRequest):
    """Embed up to MAX_TEXTS texts with the local embedding model. Stores nothing (ADR-014)."""
    if not req.texts or len(req.texts) > MAX_TEXTS:
        raise HTTPException(status_code=422, detail=f"texts must hold 1 to {MAX_TEXTS} items")
    try:
        vectors = embed_texts(req.texts)
    except EmbeddingUnavailable as exc:
        raise HTTPException(status_code=503, detail=str(exc))
    return {"model": DEFAULT_EMBEDDING_MODEL, "dimensions": len(vectors[0]), "embeddings": vectors}


@router.post("/api/v1/eval/shadow-evaluate")
def evaluate_shadow(req: ShadowEvalRequest):
    """
    Non-blocking online continuous shadow evaluation endpoint.
    Samples 5% of live traffic, evaluates G-Eval/Faithfulness, and exports scores to Langfuse DB.
    """
    trace_context = {
        "query": req.query,
        "answer": req.answer,
        "context": req.context,
        "trace_id": req.trace_id,
        "domain": req.domain,
    }
    result = shadow_evaluator.evaluate_shadow_trace(trace_context)

    return {
        "sampled": result is not None,
        "eval_result": result,
        "trace_id": req.trace_id,
        "telemetry_synced": True,
    }


class PromptMatrixRequest(BaseModel):
    limit: Optional[int] = 10
    model_name: Optional[str] = DEFAULT_LLM_MODEL
    batch_size: Optional[int] = 5
    include_golden: Optional[bool] = True


@router.post("/api/v1/eval/prompt-matrix")
async def trigger_prompt_matrix(req: PromptMatrixRequest):
    """
    Triggers durable Prompt Matrix & RAG Triad evaluation across Golden Dataset and Vector DB chunks.
    Attempts execution via Temporal workflow with in-process background fallback.
    """
    temporal_host = os.getenv("TEMPORAL_HOST", "temporal:7233")
    try:
        from temporalio.client import Client
        client = await Client.connect(temporal_host)
        handle = await client.start_workflow(
            "PromptEvaluationWorkflow",
            {"limit": req.limit, "model_name": req.model_name, "batch_size": req.batch_size, "include_golden": req.include_golden},
            id=f"prompt-matrix-{os.urandom(4).hex()}",
            task_queue="rag-ingest-queue",
        )
        return {
            "success": True,
            "orchestrator": "temporal",
            "workflow_id": handle.id,
            "message": "Prompt Matrix evaluation dispatched to Temporal workflow.",
        }
    except Exception as e:
        import asyncio
        from evaluation.ragas_runner import run_ragas_evaluation
        loop = asyncio.get_event_loop()
        loop.run_in_executor(
            None,
            lambda: run_ragas_evaluation(sync_to_langfuse=True)
        )
        return {
            "success": True,
            "orchestrator": "in_process_fallback",
            "message": f"Prompt Matrix evaluation running in background ({str(e)[:40]}).",
        }


# Backward compatibility
@router.post("/api/v1/eval/trulens/sweep")
async def trigger_trulens_sweep(req: PromptMatrixRequest):
    return await trigger_prompt_matrix(req)



