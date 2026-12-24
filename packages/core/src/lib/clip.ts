const MAX_ERROR_CHARS = 2_000;

/** Error text can repeat what the caller sent, so it needs a size limit. */
export function clip(text: string): string {
  return text.length > MAX_ERROR_CHARS ? `${text.slice(0, MAX_ERROR_CHARS)}... (cut)` : text;
}
