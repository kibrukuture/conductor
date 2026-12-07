/** Hard and prompt limits for one merge review. */
export const MAX_DIFF_CHARS = 200_000;
export const MAX_PROMPT_DIFF_CHARS = 400_000;
export const CHUNK_CHARS = 360_000;
export const MAX_CHUNKS = 32;
/** Chunks are independent; this many in flight keeps the wall clock bounded. */
export const REVIEW_LIMIT = 6;
