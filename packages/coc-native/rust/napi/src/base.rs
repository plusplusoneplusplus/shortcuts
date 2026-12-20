//! Path-string helpers and error-code mapping from coc-base.

use coc_base::{errors, paths};
use napi::bindgen_prelude::Utf16String;
use napi_derive::napi;

// Encode each surrogate code unit outside the BMP, where no single JS code
// unit can collide. Path rules only inspect ASCII separators and whitespace.
fn path_text(p: &[u16]) -> String {
    p.iter()
        .map(|&unit| {
            char::from_u32(if (0xD800..=0xDFFF).contains(&unit) {
                0xF0000 + u32::from(unit - 0xD800)
            } else {
                u32::from(unit)
            })
            .expect("encoded UTF-16 code unit is a Unicode scalar")
        })
        .collect()
}

fn path_units(p: &str) -> Utf16String {
    p.chars()
        .map(|ch| {
            let scalar = ch as u32;
            if (0xF0000..=0xF07FF).contains(&scalar) {
                (scalar - 0xF0000 + 0xD800) as u16
            } else {
                scalar as u16
            }
        })
        .collect::<Vec<_>>()
        .into()
}

#[napi]
pub fn to_forward_slashes(p: Utf16String) -> Utf16String {
    path_units(&paths::to_forward_slashes(&path_text(&p)))
}

#[napi]
pub fn is_windows_drive_path(p: Utf16String) -> bool {
    paths::is_windows_drive_path(&path_text(&p))
}

#[napi]
pub fn is_linux_absolute_path(p: Utf16String) -> bool {
    paths::is_linux_absolute_path(&path_text(&p))
}

#[napi]
pub fn is_wsl_unc_path(p: Utf16String) -> bool {
    paths::is_wsl_unc_path(&path_text(&p))
}

#[napi]
pub fn get_wsl_unc_root(p: Utf16String) -> Option<Utf16String> {
    paths::get_wsl_unc_root(&path_text(&p)).map(|root| path_units(&root))
}

#[napi(object)]
pub struct WslUncPath {
    pub distro: Utf16String,
    pub linux_path: Utf16String,
}

#[napi]
pub fn parse_wsl_unc_path(p: Utf16String) -> Option<WslUncPath> {
    paths::parse_wsl_unc_path(&path_text(&p)).map(|parsed| WslUncPath {
        distro: path_units(&parsed.distro),
        linux_path: path_units(&parsed.linux_path),
    })
}

#[napi]
pub fn trim_trailing_path_separators(p: Utf16String) -> Utf16String {
    path_units(paths::trim_trailing_path_separators(&path_text(&p)))
}

#[napi]
pub fn windows_path_to_wsl_path(p: Utf16String) -> Option<Utf16String> {
    paths::windows_path_to_wsl_path(&path_text(&p)).map(|path| path_units(&path))
}

#[napi]
pub fn to_native_path(p: Utf16String) -> Utf16String {
    path_units(&paths::to_native_path(&path_text(&p)))
}

#[napi]
pub fn to_wsl_unc_path(p: Utf16String, distro: Option<Utf16String>) -> Utf16String {
    let distro = distro.as_ref().map(|distro| path_text(distro));
    path_units(&paths::to_wsl_unc_path(&path_text(&p), distro.as_deref()))
}

#[napi]
pub fn map_system_error_code(node_code: String) -> errors::ErrorCode {
    errors::map_system_error_code(&node_code)
}
