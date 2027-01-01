use super::*;
pub const SAFE: u64 = 9_007_199_254_740_991;
pub fn check(ok: bool) -> Result<()> {
    if ok { Ok(()) } else { Err(Invalid) }
}
pub fn hex(s: &str, n: usize) -> bool {
    s.len() == n && s.bytes().all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}
pub fn uuid(s: &str) -> bool {
    s.len() == 36
        && s.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_digit() || matches!(b, b'a'..=b'f')
            }
        })
}
pub fn id(v: &Value) -> Result<&str> {
    v.as_str().filter(|s| uuid(s)).ok_or(Invalid)
}
pub fn decimal(s: &str, min: u64) -> Result<u64> {
    check(
        !s.is_empty()
            && s.len() <= 16
            && (!s.starts_with('0') || s == "0")
            && s.bytes().all(|b| b.is_ascii_digit()),
    )?;
    s.parse().ok().filter(|n| (min..=SAFE).contains(n)).ok_or(Invalid)
}
pub fn integer(v: &Value, min: u64, max: u64) -> Result<u64> {
    v.as_u64().filter(|n| (min..=max).contains(n)).ok_or(Invalid)
}
pub fn positive(v: &Value) -> Result<u64> {
    integer(v, 1, SAFE)
}
pub fn count(v: &Value) -> Result<u64> {
    integer(v, 0, SAFE)
}
pub fn text(v: &Value, max: usize) -> Result<&str> {
    v.as_str().filter(|s| s.encode_utf16().count() <= max).ok_or(Invalid)
}
pub fn one<'a>(v: &'a Value, choices: &str) -> Result<&'a str> {
    v.as_str().filter(|s| choices.split_ascii_whitespace().any(|key| key == *s)).ok_or(Invalid)
}
pub fn flag(v: &Value) -> Result<bool> {
    v.as_bool().ok_or(Invalid)
}
pub fn keys(v: &Value, names: &str) -> Result<()> {
    check(
        v.as_object()
            .ok_or(Invalid)?
            .keys()
            .all(|k| names.split_ascii_whitespace().any(|key| key == k)),
    )
}
pub fn project(v: &mut Value, names: &str) -> Result<()> {
    v.as_object_mut()
        .ok_or(Invalid)?
        .retain(|k, _| names.split_ascii_whitespace().any(|key| key == k));
    Ok(())
}
pub fn list(v: &mut Value, limit: usize) -> Result<&mut Vec<Value>> {
    v.as_array_mut().filter(|a| a.len() <= limit).ok_or(Invalid)
}
pub fn size(v: &Value) -> Result<()> {
    keys(v, "cols rows")?;
    integer(&v["cols"], 2, 500)?;
    integer(&v["rows"], 1, 300)?;
    Ok(())
}
pub fn base64_bytes(s: &str, limit: usize) -> Result<usize> {
    use base64::{Engine, prelude::BASE64_STANDARD};
    check(s.len() <= limit.div_ceil(3) * 4)?;
    let n = BASE64_STANDARD.decode(s).map_err(|_| Invalid)?.len();
    check(n <= limit)?;
    Ok(n)
}
