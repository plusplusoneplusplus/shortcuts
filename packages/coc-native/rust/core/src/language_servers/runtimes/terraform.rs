//! Terraform: HashiCorp's `terraform-ls`, one executable per platform in a zip
//! on HashiCorp's release site.

macro_rules! release {
    ($target:literal, $sha256:literal) => {
        Some((
            concat!(
                "https://releases.hashicorp.com/terraform-ls/0.39.1/terraform-ls_0.39.1_",
                $target,
                ".zip"
            ),
            $sha256,
        ))
    };
}

/// The pinned release's URL and SHA-256 for a Node platform and a Rust
/// architecture name.
pub(super) fn release(platform: &str, arch: &str) -> Option<(&'static str, &'static str)> {
    match (platform, arch) {
        ("darwin", "x86_64") => release!(
            "darwin_amd64",
            "25814afdbec9163de4ad8db58960195b9fc65ddc5405a5df7163bbdbd08b5325"
        ),
        ("darwin", "aarch64") => release!(
            "darwin_arm64",
            "07748aa989fc3b9f6e4538ff83bc2e607ebc20c7587ce6556ae555d631e70b1b"
        ),
        ("linux", "x86_64") => release!(
            "linux_amd64",
            "fe2a158e4a1a8ec8047dae9e06c439b468412aa579929ba28b2e1258cedef9c0"
        ),
        ("linux", "aarch64") => release!(
            "linux_arm64",
            "a72a6d9f72580cfc30cc06d3c973fd5f55790f62e3ddb195998435070d9af36d"
        ),
        ("win32", "x86_64") => release!(
            "windows_amd64",
            "bb8523b2e109c2ad719dbf6245c4be035386e322cb44e8f01c74b1caa4680efb"
        ),
        ("win32", "aarch64") => release!(
            "windows_arm64",
            "0b6fe711414f29eeaaa09509fcb073e1f3269705e2de87a8b8ce7e77bc43fb6c"
        ),
        _ => None,
    }
}
