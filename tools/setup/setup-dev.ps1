# H-12: install the Rust toolchain on Windows and protect main.
# Usage: powershell -ExecutionPolicy Bypass -File tools\setup\setup-dev.ps1 [-Protect]
param([switch]$Protect, [string]$Repo = "<OWNER>/<REPO>")
$ErrorActionPreference = "Stop"

function Has($cmd) { [bool](Get-Command $cmd -ErrorAction SilentlyContinue) }

if (-not (Test-Path "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe")) {
    winget install --id Microsoft.VisualStudio.2022.BuildTools -e --override "--quiet --wait --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"
}
if (-not (Has "rustup")) {
    winget install --id Rustlang.Rustup -e
    $env:Path += ";$env:USERPROFILE\.cargo\bin"
}
rustup default stable
rustup component add clippy rustfmt
rustup target add aarch64-linux-android
cargo --version

git config core.hooksPath .githooks

# Branch protection needs GitHub Pro or a public repo (HTTP 403 on private free plans); opt in with -Protect.
if ($Protect) {
    $body = @{
        required_status_checks = @{ strict = $true; contexts = @() }
        enforce_admins = $false
        required_pull_request_reviews = @{ required_approving_review_count = 0 }
        restrictions = $null
        allow_force_pushes = $false
        allow_deletions = $false
    } | ConvertTo-Json -Depth 5
    $body | gh api -X PUT "repos/$Repo/branches/main/protection" --input -
}
Write-Host "done"
