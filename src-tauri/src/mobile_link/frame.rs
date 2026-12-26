//! BaoCode Link v2 stream framing:
//! `[u32 BE body_len][u8 flags (bit 0 = raw deflate)][body]`.

use anyhow::{Result, bail};
use flate2::{Compression, read::DeflateDecoder, write::DeflateEncoder};
use iroh::endpoint::{ReadExactError, RecvStream, SendStream};
use std::io::{Read, Write};

pub const HEADER_BYTES: usize = 5;
pub const MAX_MESSAGE_BYTES: usize = 32 << 20;
const COMPRESS_MIN_BYTES: usize = 1024;
const COMPRESS_MIN_SAVINGS: usize = 16;
const FLAG_DEFLATED: u8 = 1;

pub fn encode_frame(payload: &[u8]) -> Result<Vec<u8>> {
    if payload.len() > MAX_MESSAGE_BYTES {
        bail!(
            "Message of {} bytes exceeds limit ({MAX_MESSAGE_BYTES})",
            payload.len()
        );
    }
    let (flags, body) = match deflate_if_smaller(payload) {
        Some(compressed) => (FLAG_DEFLATED, compressed),
        None => (0, payload.to_vec()),
    };
    let mut frame = Vec::with_capacity(HEADER_BYTES + body.len());
    frame.extend_from_slice(&(body.len() as u32).to_be_bytes());
    frame.push(flags);
    frame.extend_from_slice(&body);
    Ok(frame)
}

pub fn decode_header(bytes: &[u8; HEADER_BYTES]) -> Result<(usize, u8)> {
    let len = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize;
    if len > MAX_MESSAGE_BYTES {
        bail!("Frame of {len} bytes exceeds limit ({MAX_MESSAGE_BYTES})");
    }
    Ok((len, bytes[4]))
}

pub fn decode_body(flags: u8, body: Vec<u8>) -> Result<Vec<u8>> {
    if flags & FLAG_DEFLATED == 0 {
        if body.len() > MAX_MESSAGE_BYTES {
            bail!("Frame body exceeds limit ({MAX_MESSAGE_BYTES})");
        }
        return Ok(body);
    }
    let mut out = Vec::with_capacity(body.len().saturating_mul(4).min(MAX_MESSAGE_BYTES));
    DeflateDecoder::new(&body[..])
        .take(MAX_MESSAGE_BYTES as u64 + 1)
        .read_to_end(&mut out)
        .map_err(|err| anyhow::anyhow!("Invalid deflated frame: {err}"))?;
    if out.len() > MAX_MESSAGE_BYTES {
        bail!("Inflated frame exceeds limit ({MAX_MESSAGE_BYTES})");
    }
    Ok(out)
}

fn deflate_if_smaller(payload: &[u8]) -> Option<Vec<u8>> {
    if payload.len() < COMPRESS_MIN_BYTES {
        return None;
    }
    let mut encoder =
        DeflateEncoder::new(Vec::with_capacity(payload.len() / 3), Compression::new(3));
    encoder.write_all(payload).ok()?;
    let body = encoder.finish().ok()?;
    (body.len() + COMPRESS_MIN_SAVINGS < payload.len()).then_some(body)
}

pub async fn write_frame(send: &mut SendStream, payload: &[u8]) -> Result<()> {
    let frame = encode_frame(payload)?;
    send.write_all(&frame).await?;
    Ok(())
}

/// Writes a framed payload with `flags = 0` (explicitly bypassing deflate compression).
/// Used by Phase 4 browser `MediaFrame` streams where JPEG/WebP bytes are already compressed.
pub async fn write_raw_frame(send: &mut SendStream, payload: &[u8]) -> Result<()> {
    if payload.len() > MAX_MESSAGE_BYTES {
        bail!(
            "Message of {} bytes exceeds limit ({MAX_MESSAGE_BYTES})",
            payload.len()
        );
    }
    let mut hdr = [0u8; HEADER_BYTES];
    hdr[..4].copy_from_slice(&(payload.len() as u32).to_be_bytes());
    hdr[4] = 0;
    send.write_all(&hdr).await?;
    send.write_all(payload).await?;
    Ok(())
}

/// Reads the next framed message from `recv`. Returns `Ok(None)` on clean EOF.
pub async fn read_frame(recv: &mut RecvStream) -> Result<Option<Vec<u8>>> {
    let mut hdr = [0u8; HEADER_BYTES];
    match recv.read_exact(&mut hdr).await {
        Ok(()) => {}
        Err(ReadExactError::FinishedEarly(0)) => return Ok(None),
        Err(err) => return Err(err.into()),
    }
    let (len, flags) = decode_header(&hdr)?;
    let mut body = vec![0u8; len];
    if len > 0 {
        recv.read_exact(&mut body).await?;
    }
    let payload = decode_body(flags, body)?;
    Ok(Some(payload))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn short_and_compressible_frames_round_trip() {
        let short = b"{\"id\":1,\"m\":\"state\",\"p\":{}}";
        let f1 = encode_frame(short).unwrap();
        let (len1, flags1) = decode_header(f1[..HEADER_BYTES].try_into().unwrap()).unwrap();
        assert_eq!(flags1, 0);
        assert_eq!(len1, short.len());
        assert_eq!(decode_body(flags1, f1[HEADER_BYTES..].to_vec()).unwrap(), short);

        let long = format!(
            "{{\"items\":[{}]}}",
            "{\"t\":\"text\",\"text\":\"hello world\"},".repeat(200)
        );
        let f2 = encode_frame(long.as_bytes()).unwrap();
        let (len2, flags2) = decode_header(f2[..HEADER_BYTES].try_into().unwrap()).unwrap();
        assert_eq!(flags2, FLAG_DEFLATED);
        assert!(len2 < long.len());
        assert_eq!(
            decode_body(flags2, f2[HEADER_BYTES..].to_vec()).unwrap(),
            long.as_bytes()
        );
    }

    #[test]
    fn rejects_oversized_and_zip_bomb_frames() {
        let mut bad_hdr = [0u8; HEADER_BYTES];
        bad_hdr[..4].copy_from_slice(&((MAX_MESSAGE_BYTES as u32) + 1).to_be_bytes());
        assert!(decode_header(&bad_hdr).is_err());

        let mut enc = DeflateEncoder::new(Vec::new(), Compression::best());
        let zeros = vec![0u8; 1 << 20];
        for _ in 0..40 {
            enc.write_all(&zeros).unwrap();
        }
        let bomb = enc.finish().unwrap();
        assert!(decode_body(FLAG_DEFLATED, bomb).is_err());
    }
}
