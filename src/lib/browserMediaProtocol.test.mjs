import assert from "node:assert/strict";
import test from "node:test";
import {
  BINARY_CHANNEL_KIND,
  BINARY_HEADER_BYTES,
  MEDIA_CODEC,
  MEDIA_FRAME_FLAG,
  MEDIA_FRAME_HEADER_BYTES,
  MEDIA_INPUT_OP,
  decodeBinaryPacket,
  decodeMediaFramePacket,
  decodeMediaInputPayload,
  encodeBinaryPacket,
  encodeFrameAckPayload,
  encodeMediaFramePacket,
  encodePointerMovePayload,
  encodeWheelPayload,
  mediaCodecToMime,
} from "./browserMediaProtocol.ts";

test("BinaryPacket 9B header round-trips Big-Endian kind, streamId, seq, and payload", () => {
  const payload = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
  const encoded = encodeBinaryPacket(BINARY_CHANNEL_KIND.MEDIA_INPUT, 0x01020304, 0x0a0b0c0d, payload);
  assert.equal(encoded.byteLength, BINARY_HEADER_BYTES + 4);
  assert.equal(encoded[0], 2);
  assert.deepEqual([...encoded.slice(1, 5)], [0x01, 0x02, 0x03, 0x04]);
  assert.deepEqual([...encoded.slice(5, 9)], [0x0a, 0x0b, 0x0c, 0x0d]);

  const decoded = decodeBinaryPacket(encoded);
  assert.ok(decoded);
  assert.equal(decoded.kind, BINARY_CHANNEL_KIND.MEDIA_INPUT);
  assert.equal(decoded.streamId, 0x01020304);
  assert.equal(decoded.seq, 0x0a0b0c0d);
  assert.deepEqual([...decoded.payload], [0xde, 0xad, 0xbe, 0xef]);
});

test("MediaFrame 9B+24B Big-Endian header round-trips all metadata and flags accurately", () => {
  const img = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  const ts = 1766678901234;
  const raw = encodeMediaFramePacket({
    streamId: 7,
    frameSeq: 42,
    flags: MEDIA_FRAME_FLAG.FULL_FRAME | MEDIA_FRAME_FLAG.AI_CONTROLLING | MEDIA_FRAME_FLAG.DEGRADED,
    codec: MEDIA_CODEC.JPEG,
    dpr: 2.0,
    cssWidth: 1280,
    cssHeight: 800,
    pixelWidth: 1920,
    pixelHeight: 1200,
    cdpSessionId: 9981,
    captureTsMs: ts,
    imageBytes: img,
  });

  assert.equal(raw.byteLength, BINARY_HEADER_BYTES + MEDIA_FRAME_HEADER_BYTES + img.byteLength);
  const frame = decodeMediaFramePacket(raw.buffer);
  assert.ok(frame);
  assert.equal(frame.streamId, 7);
  assert.equal(frame.frameSeq, 42);
  assert.equal(frame.version, 1);
  assert.equal(frame.fullFrame, true);
  assert.equal(frame.aiControlling, true);
  assert.equal(frame.degraded, true);
  assert.equal(frame.preempted, false);
  assert.equal(frame.codec, MEDIA_CODEC.JPEG);
  assert.equal(frame.mimeType, "image/jpeg");
  assert.equal(frame.dprX100, 200);
  assert.equal(frame.dpr, 2);
  assert.equal(frame.cssWidth, 1280);
  assert.equal(frame.cssHeight, 800);
  assert.equal(frame.pixelWidth, 1920);
  assert.equal(frame.pixelHeight, 1200);
  assert.equal(frame.cdpSessionId, 9981);
  assert.equal(frame.captureTsMs, ts);
  assert.deepEqual([...frame.imageBytes], [...img]);
});

test("MediaFrame decoder rejects malformed version, codec, or truncated packets", () => {
  assert.equal(decodeMediaFramePacket(new Uint8Array(10)), null);
  assert.equal(mediaCodecToMime(99), null);

  const valid = encodeMediaFramePacket({
    streamId: 1,
    frameSeq: 1,
    codec: MEDIA_CODEC.WEBP,
    dpr: 1,
    cssWidth: 800,
    cssHeight: 600,
    pixelWidth: 800,
    pixelHeight: 600,
    cdpSessionId: 1,
    captureTsMs: 1000,
    imageBytes: new Uint8Array([1, 2, 3]),
  });
  // Corrupt version nibble
  const badVer = valid.slice();
  badVer[BINARY_HEADER_BYTES] = 0x21;
  assert.equal(decodeMediaFramePacket(badVer), null);

  // Corrupt codec
  const badCodec = valid.slice();
  badCodec[BINARY_HEADER_BYTES + 1] = 9;
  assert.equal(decodeMediaFramePacket(badCodec), null);
});

test("MediaInput payloads encode and decode FRAME_ACK (13B), POINTER_MOVE (12B), and WHEEL (20B)", () => {
  const ack = encodeFrameAckPayload({
    ackFrameSeq: 123456,
    cdpSessionId: 789,
    clientDecodeMs: 14,
    queuedMs: 6,
  });
  assert.equal(ack.byteLength, 13);
  assert.deepEqual(decodeMediaInputPayload(ack), {
    op: MEDIA_INPUT_OP.FRAME_ACK,
    ackFrameSeq: 123456,
    cdpSessionId: 789,
    clientDecodeMs: 14,
    queuedMs: 6,
  });

  const move = encodePointerMovePayload({
    buttons: 1,
    modifiers: 10,
    x: 512.5,
    y: 256.25,
  });
  assert.equal(move.byteLength, 12);
  assert.deepEqual(decodeMediaInputPayload(move), {
    op: MEDIA_INPUT_OP.POINTER_MOVE,
    buttons: 1,
    modifiers: 10,
    x: 512.5,
    y: 256.25,
  });

  const wheel = encodeWheelPayload({
    modifiers: 2,
    x: 100,
    y: 200,
    deltaX: -12.5,
    deltaY: 120.5,
  });
  assert.equal(wheel.byteLength, 20);
  assert.deepEqual(decodeMediaInputPayload(wheel), {
    op: MEDIA_INPUT_OP.WHEEL,
    modifiers: 2,
    x: 100,
    y: 200,
    deltaX: -12.5,
    deltaY: 120.5,
  });
});
