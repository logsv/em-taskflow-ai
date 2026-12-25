"""
RAG Chunker Engine
Token-aware 512-token chunking with 64-token overlap and paragraph boundary cascades.
"""

import math
import re

# A shorter section (usually a title) is joined to the next one.
MIN_SECTION_CHARS = 80


def split_sections(text: str) -> list:
    """Split Markdown at its headings, so one passage covers one topic. Other text stays whole."""
    sections = []
    for part in re.split(r"\n(?=#{1,6} )", text):
        if sections and len(sections[-1]) < MIN_SECTION_CHARS:
            sections[-1] += "\n" + part
        else:
            sections.append(part)
    return sections


class RAGChunker:
    """Chunker implementing industry-standard 512-token chunk size and 64-token overlap."""

    def __init__(self, default_chunk_size: int = 512, default_chunk_overlap: int = 64):
        self.chunk_size = default_chunk_size
        self.chunk_overlap = default_chunk_overlap

    def chunk_text(self, text: str, filename: str, chunk_size: int = None, chunk_overlap: int = None, metadata: dict = None) -> list:
        """
        Chunk text into token-aware window segments with windowed parent context.
        Approximates ~4 characters per token.
        """
        c_size = chunk_size or self.chunk_size
        c_overlap = chunk_overlap or self.chunk_overlap

        # Target character counts (~4 chars per token)
        target_char_length = c_size * 4
        overlap_char_length = c_overlap * 4

        if not text or len(text.strip()) == 0:
            return []

        raw_chunks = []
        for section in split_sections(text.strip()):
            raw_chunks.extend(self._window(section, target_char_length, overlap_char_length))

        # Build output chunk objects with windowed parent content
        chunks = []
        header = f"[Document: {filename}]\n"

        for idx, child_text in enumerate(raw_chunks):
            prev_text = raw_chunks[idx - 1] if idx > 0 else ""
            next_text = raw_chunks[idx + 1] if idx < len(raw_chunks) - 1 else ""
            
            parent_parts = [p for p in [prev_text, child_text, next_text] if p]
            parent_text = "\n---\n".join(parent_parts)

            chunk_dict = {
                "chunk_index": idx,
                "content": f"{header}{child_text}",
                "parent_content": f"{header}{parent_text}",
                "token_count": math.ceil(len(child_text) / 4),
            }
            if metadata is not None:
                chunk_dict["metadata"] = dict(metadata)

            chunks.append(chunk_dict)

        return chunks

    @staticmethod
    def _window(clean_text: str, target_char_length: int, overlap: int) -> list:
        """Overlapping windows over one section, cut at a paragraph or sentence end."""
        raw_chunks = []
        start_idx = 0
        prev_end = 0

        while start_idx < len(clean_text):
            end_idx = min(len(clean_text), start_idx + target_char_length)

            # Snap to paragraph or sentence break if available
            if end_idx < len(clean_text):
                # Past the previous window's end, or the same break is found again and the
                # window only repeats the overlap.
                earliest = prev_end + 100
                break_point = clean_text.rfind("\n\n", earliest, end_idx)
                if break_point == -1:
                    break_point = clean_text.rfind("\n", earliest, end_idx)
                if break_point == -1:
                    break_point = clean_text.rfind(". ", earliest, end_idx)
                if break_point != -1:
                    end_idx = break_point + 1

            chunk_content = clean_text[start_idx:end_idx].strip()
            if chunk_content:
                raw_chunks.append(chunk_content)

            if end_idx == len(clean_text):
                break
            prev_end = end_idx
            # Go on from where this window ended, so no text is skipped.
            start_idx = end_idx - overlap if end_idx - overlap > start_idx else end_idx

        return raw_chunks
