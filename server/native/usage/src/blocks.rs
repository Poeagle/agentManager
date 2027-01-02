use anyhow::Result;
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use flate2::{write::DeflateEncoder, Compression};
use napi_derive::napi;
use std::io::Write;

fn error(e: impl std::fmt::Display) -> napi::Error {
    napi::Error::from_reason(e.to_string())
}
fn compress(data: &[u8]) -> Result<Vec<u8>> {
    let mut writer = DeflateEncoder::new(Vec::new(), Compression::fast());
    writer.write_all(data)?;
    Ok(writer.finish()?)
}
#[napi]
pub fn pack_block(text: String) -> napi::Result<String> {
    super::cache::reuse(0, 0, &text, || {
        Ok(B64.encode(compress(text.as_bytes()).map_err(error)?))
    })
}
