export const BINARY_HEADER_BYTES = 9;
export const MEDIA_FRAME_HEADER_BYTES = 24;
export const MAX_MEDIA_FRAME_BYTES = 4 * 1024 * 1024;
export const MEDIA_FRAME_PROTOCOL_VERSION = 1;

export const BINARY_CHANNEL_KIND = {
  MEDIA_FRAME: 1,
  MEDIA_INPUT: 2,
  BINARY_BLOB: 3,
} as const;

export type BinaryChannelKindValue =
  (typeof BINARY_CHANNEL_KIND)[keyof typeof BINARY_CHANNEL_KIND];

export const MEDIA_CODEC = {
  JPEG: 1,
  WEBP: 2,
  PNG: 3,
} as const;

export type MediaCodecValue = (typeof MEDIA_CODEC)[keyof typeof MEDIA_CODEC];

export const MEDIA_FRAME_FLAG = {
  FULL_FRAME: 1 << 0,
  AI_CONTROLLING: 1 << 1,
  DEGRADED: 1 << 2,
  PREEMPTED: 1 << 3,
} as const;

export const MEDIA_INPUT_OP = {
  FRAME_ACK: 1,
  POINTER_MOVE: 2,
  WHEEL: 3,
} as const;

export type DecodedBinaryPacket = {
  kind: BinaryChannelKindValue;
  streamId: number;
  seq: number;
  payload: Uint8Array;
};

export type DecodedMediaFrame = {
  streamId: number;
  frameSeq: number;
  version: number;
  flags: number;
  fullFrame: boolean;
  aiControlling: boolean;
  degraded: boolean;
  preempted: boolean;
  codec: MediaCodecValue;
  mimeType: "image/jpeg" | "image/webp" | "image/png";
  dprX100: number;
  dpr: number;
  cssWidth: number;
  cssHeight: number;
  pixelWidth: number;
  pixelHeight: number;
  cdpSessionId: number;
  captureTsMs: number;
  imageBytes: Uint8Array;
};

export type FrameAckInput = {
  ackFrameSeq: number;
  cdpSessionId: number;
  clientDecodeMs: number;
  queuedMs: number;
};

export type PointerMoveInput = {
  buttons: number;
  modifiers: number;
  x: number;
  y: number;
};

export type WheelPacketInput = {
  modifiers: number;
  x: number;
  y: number;
  deltaX: number;
  deltaY: number;
};

export type DecodedMediaInput =
  | ({ op: typeof MEDIA_INPUT_OP.FRAME_ACK } & FrameAckInput)
  | ({ op: typeof MEDIA_INPUT_OP.POINTER_MOVE } & PointerMoveInput)
  | ({ op: typeof MEDIA_INPUT_OP.WHEEL } & WheelPacketInput);

export function toUint8Array(raw: unknown): Uint8Array | null {
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (Array.isArray(raw)) {
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) {
      out[i] = Number(raw[i]) & 0xff;
    }
    return out;
  }
  return null;
}

export function mediaCodecToMime(
  codec: number,
): "image/jpeg" | "image/webp" | "image/png" | null {
  switch (codec) {
    case MEDIA_CODEC.JPEG:
      return "image/jpeg";
    case MEDIA_CODEC.WEBP:
      return "image/webp";
    case MEDIA_CODEC.PNG:
      return "image/png";
    default:
      return null;
  }
}

function clampUint16(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(0xffff, Math.round(value));
}

function clampUint32(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(0xffffffff, Math.floor(value)) >>> 0;
}

export function encodeBinaryPacket(
  kind: BinaryChannelKindValue,
  streamId: number,
  seq: number,
  payload: Uint8Array,
): Uint8Array {
  const out = new Uint8Array(BINARY_HEADER_BYTES + payload.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint8(0, kind);
  view.setUint32(1, clampUint32(streamId), false);
  view.setUint32(5, clampUint32(seq), false);
  out.set(payload, BINARY_HEADER_BYTES);
  return out;
}

export function decodeBinaryPacket(raw: Uint8Array | ArrayBuffer): DecodedBinaryPacket | null {
  const bytes = toUint8Array(raw);
  if (!bytes || bytes.byteLength < BINARY_HEADER_BYTES) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const kind = view.getUint8(0);
  if (
    kind !== BINARY_CHANNEL_KIND.MEDIA_FRAME &&
    kind !== BINARY_CHANNEL_KIND.MEDIA_INPUT &&
    kind !== BINARY_CHANNEL_KIND.BINARY_BLOB
  ) {
    return null;
  }
  const streamId = view.getUint32(1, false);
  const seq = view.getUint32(5, false);
  const payload = bytes.subarray(BINARY_HEADER_BYTES);
  return {
    kind,
    streamId,
    seq,
    payload,
  };
}

export function encodeMediaFramePacket(params: {
  streamId: number;
  frameSeq: number;
  flags?: number;
  codec: MediaCodecValue;
  dpr: number;
  cssWidth: number;
  cssHeight: number;
  pixelWidth: number;
  pixelHeight: number;
  cdpSessionId: number;
  captureTsMs: number;
  imageBytes: Uint8Array;
}): Uint8Array {
  const payload = new Uint8Array(MEDIA_FRAME_HEADER_BYTES + params.imageBytes.byteLength);
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const flags = (params.flags ?? MEDIA_FRAME_FLAG.FULL_FRAME) & 0x0f;
  view.setUint8(0, ((MEDIA_FRAME_PROTOCOL_VERSION & 0x0f) << 4) | flags);
  view.setUint8(1, params.codec);
  view.setUint16(2, clampUint16(Math.round(params.dpr * 100)), false);
  view.setUint16(4, clampUint16(params.cssWidth), false);
  view.setUint16(6, clampUint16(params.cssHeight), false);
  view.setUint16(8, clampUint16(params.pixelWidth), false);
  view.setUint16(10, clampUint16(params.pixelHeight), false);
  view.setUint32(12, clampUint32(params.cdpSessionId), false);
  const ts = Math.max(0, Math.floor(Number.isFinite(params.captureTsMs) ? params.captureTsMs : 0));
  view.setBigUint64(16, BigInt(ts), false);
  payload.set(params.imageBytes, MEDIA_FRAME_HEADER_BYTES);
  return encodeBinaryPacket(
    BINARY_CHANNEL_KIND.MEDIA_FRAME,
    params.streamId,
    params.frameSeq,
    payload,
  );
}

export function decodeMediaFramePacket(
  raw: Uint8Array | ArrayBuffer,
): DecodedMediaFrame | null {
  const packet = decodeBinaryPacket(raw);
  if (!packet || packet.kind !== BINARY_CHANNEL_KIND.MEDIA_FRAME) return null;
  const payload = packet.payload;
  if (payload.byteLength < MEDIA_FRAME_HEADER_BYTES) return null;

  const imageLen = payload.byteLength - MEDIA_FRAME_HEADER_BYTES;
  if (imageLen > MAX_MEDIA_FRAME_BYTES) return null;

  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const verFlags = view.getUint8(0);
  const version = (verFlags >>> 4) & 0x0f;
  if (version !== MEDIA_FRAME_PROTOCOL_VERSION) return null;
  const flags = verFlags & 0x0f;

  const codec = view.getUint8(1);
  const mimeType = mediaCodecToMime(codec);
  if (!mimeType) return null;

  const dprX100 = view.getUint16(2, false);
  const cssWidth = view.getUint16(4, false);
  const cssHeight = view.getUint16(6, false);
  const pixelWidth = view.getUint16(8, false);
  const pixelHeight = view.getUint16(10, false);
  const cdpSessionId = view.getUint32(12, false);
  const captureTsMs = Number(view.getBigUint64(16, false));
  const imageBytes = payload.subarray(MEDIA_FRAME_HEADER_BYTES);

  return {
    streamId: packet.streamId,
    frameSeq: packet.seq,
    version,
    flags,
    fullFrame: (flags & MEDIA_FRAME_FLAG.FULL_FRAME) !== 0,
    aiControlling: (flags & MEDIA_FRAME_FLAG.AI_CONTROLLING) !== 0,
    degraded: (flags & MEDIA_FRAME_FLAG.DEGRADED) !== 0,
    preempted: (flags & MEDIA_FRAME_FLAG.PREEMPTED) !== 0,
    codec: codec as MediaCodecValue,
    mimeType,
    dprX100,
    dpr: dprX100 > 0 ? dprX100 / 100 : 1,
    cssWidth,
    cssHeight,
    pixelWidth,
    pixelHeight,
    cdpSessionId,
    captureTsMs,
    imageBytes,
  };
}

export function encodeFrameAckPayload(input: FrameAckInput): Uint8Array {
  const out = new Uint8Array(13);
  const view = new DataView(out.buffer);
  view.setUint8(0, MEDIA_INPUT_OP.FRAME_ACK);
  view.setUint32(1, clampUint32(input.ackFrameSeq), false);
  view.setUint32(5, clampUint32(input.cdpSessionId), false);
  view.setUint16(9, clampUint16(input.clientDecodeMs), false);
  view.setUint16(11, clampUint16(input.queuedMs), false);
  return out;
}

export function encodePointerMovePayload(input: PointerMoveInput): Uint8Array {
  const out = new Uint8Array(12);
  const view = new DataView(out.buffer);
  view.setUint8(0, MEDIA_INPUT_OP.POINTER_MOVE);
  view.setUint8(1, input.buttons & 0xff);
  view.setUint8(2, input.modifiers & 0xff);
  view.setUint8(3, 0);
  view.setFloat32(4, Number.isFinite(input.x) ? input.x : 0, false);
  view.setFloat32(8, Number.isFinite(input.y) ? input.y : 0, false);
  return out;
}

export function encodeWheelPayload(input: WheelPacketInput): Uint8Array {
  const out = new Uint8Array(20);
  const view = new DataView(out.buffer);
  view.setUint8(0, MEDIA_INPUT_OP.WHEEL);
  view.setUint8(1, input.modifiers & 0xff);
  view.setUint16(2, 0, false);
  view.setFloat32(4, Number.isFinite(input.x) ? input.x : 0, false);
  view.setFloat32(8, Number.isFinite(input.y) ? input.y : 0, false);
  view.setFloat32(12, Number.isFinite(input.deltaX) ? input.deltaX : 0, false);
  view.setFloat32(16, Number.isFinite(input.deltaY) ? input.deltaY : 0, false);
  return out;
}

export function decodeMediaInputPayload(payload: Uint8Array): DecodedMediaInput | null {
  if (payload.byteLength < 1) return null;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const op = view.getUint8(0);
  if (op === MEDIA_INPUT_OP.FRAME_ACK) {
    if (payload.byteLength !== 13) return null;
    return {
      op,
      ackFrameSeq: view.getUint32(1, false),
      cdpSessionId: view.getUint32(5, false),
      clientDecodeMs: view.getUint16(9, false),
      queuedMs: view.getUint16(11, false),
    };
  }
  if (op === MEDIA_INPUT_OP.POINTER_MOVE) {
    if (payload.byteLength !== 12) return null;
    return {
      op,
      buttons: view.getUint8(1),
      modifiers: view.getUint8(2),
      x: view.getFloat32(4, false),
      y: view.getFloat32(8, false),
    };
  }
  if (op === MEDIA_INPUT_OP.WHEEL) {
    if (payload.byteLength !== 20) return null;
    return {
      op,
      modifiers: view.getUint8(1),
      x: view.getFloat32(4, false),
      y: view.getFloat32(8, false),
      deltaX: view.getFloat32(12, false),
      deltaY: view.getFloat32(16, false),
    };
  }
  return null;
}
