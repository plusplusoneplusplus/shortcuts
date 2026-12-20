use std::cmp::Ordering;

use super::js_trim;

/// `Number(text)` for the strings a version component can be, as a finite
/// non-negative integer; `None` where the JS check `Number.isInteger(n) && n >= 0` fails.
fn component(text: &str) -> Option<f64> {
    let t = js_trim(text);
    if t.is_empty() {
        return Some(0.0);
    }
    let radix = |prefix: [&str; 2], radix: u32| {
        let digits = prefix.iter().find_map(|p| t.strip_prefix(p))?;
        if digits.is_empty() {
            return Some(None);
        }
        Some(
            digits
                .chars()
                .try_fold(0f64, |acc, c| Some(acc * radix as f64 + c.to_digit(radix)? as f64)),
        )
    };
    let value = if let Some(v) = radix(["0x", "0X"], 16)
        .or_else(|| radix(["0o", "0O"], 8))
        .or_else(|| radix(["0b", "0B"], 2))
    {
        v?
    } else {
        let body = t.strip_prefix(['+', '-']).unwrap_or(t);
        let mantissa_end = body.find(['e', 'E']).unwrap_or(body.len());
        let (mantissa, exponent) = body.split_at(mantissa_end);
        let digits = mantissa.chars().filter(|c| *c != '.').count();
        let mantissa_ok = mantissa.matches('.').count() <= 1
            && mantissa.chars().all(|c| c.is_ascii_digit() || c == '.')
            && digits > 0
            && mantissa.chars().filter(|c| c.is_ascii_digit()).count() > 0;
        let exponent_ok = exponent.is_empty() || {
            let e = exponent[1..].strip_prefix(['+', '-']).unwrap_or(&exponent[1..]);
            !e.is_empty() && e.chars().all(|c| c.is_ascii_digit())
        };
        if !mantissa_ok || !exponent_ok {
            return None;
        }
        t.parse::<f64>().ok()?
    };
    (value.is_finite() && value.fract() == 0.0 && value >= 0.0).then_some(value.abs())
}

fn parse(version: &str) -> Option<[f64; 3]> {
    if version.is_empty() {
        return None;
    }
    let parts: Vec<&str> = version.split('.').collect();
    if parts.len() > 3 {
        return None;
    }
    let mut out = [0.0; 3];
    for (slot, part) in out.iter_mut().zip(parts) {
        *slot = component(part)?;
    }
    Some(out)
}

/// -1, 0 or 1, or `None` when either side is not a `major[.minor[.patch]]` version.
pub fn compare_versions(a: &str, b: &str) -> Option<i32> {
    let (a, b) = (parse(a)?, parse(b)?);
    for (x, y) in a.iter().zip(b.iter()) {
        match x.partial_cmp(y)? {
            Ordering::Greater => return Some(1),
            Ordering::Less => return Some(-1),
            Ordering::Equal => {}
        }
    }
    Some(0)
}
