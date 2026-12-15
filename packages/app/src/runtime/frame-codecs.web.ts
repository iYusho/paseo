import type { FrameCodec } from "@iYusho/protocol/frame-transport";
import { createWebDeflateRawCodec } from "@iYusho/protocol/web-frame-codec";

let cached: readonly FrameCodec[] | null = null;

/** Browser / Electron host codecs via native Web CompressionStream("deflate-raw"). */
export function createAppFrameCodecs(): readonly FrameCodec[] {
  if (cached !== null) return cached;
  const deflate = createWebDeflateRawCodec();
  cached = deflate ? [deflate] : [];
  return cached;
}
