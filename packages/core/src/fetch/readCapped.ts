export interface CappedText {
  /** At most `maxBytes` of the body, decoded as UTF-8. */
  text: string;
  /** The body had more bytes than that; the rest was not read. */
  truncated: boolean;
}

/**
 * Reads a body as text and stops as soon as it passes `maxBytes`. Decoded bytes
 * are counted as they arrive, so a missing or wrong Content-Length or a small
 * compressed body that expands enormously cannot get past the limit.
 */
export async function readTextCapped(
  response: Response,
  maxBytes: number,
): Promise<CappedText> {
  if (!response.body) return { text: "", truncated: false };
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const room = maxBytes - total;
    total += value.byteLength;
    if (total > maxBytes) {
      chunks.push(value.subarray(0, room));
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
  }
  return { text: new TextDecoder().decode(Buffer.concat(chunks)), truncated };
}
