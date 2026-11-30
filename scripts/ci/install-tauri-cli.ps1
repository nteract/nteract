param(
  [string]$Version = $env:TAURI_CLI_VERSION
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

if (-not $Version) {
  $Version = "2.13.0"
}

$procArch = [Environment]::GetEnvironmentVariable("PROCESSOR_ARCHITECTURE", [EnvironmentVariableTarget]::Machine)
switch ($procArch) {
  "AMD64" { $target = "x86_64-pc-windows-msvc" }
  "ARM64" { $target = "aarch64-pc-windows-msvc" }
  default { throw "Unsupported Windows processor architecture: $procArch" }
}

# The release jobs run this binary next to the signing keys, so an upstream
# archive is installed only when its sha256 is listed here. A version without
# an entry is built from crates.io. To move the pin, add the new version's
# digests from the tauri-cli-v<version> release.
$releaseSha256 = @{
  "2.13.0/x86_64-pc-windows-msvc"  = "bc23ef46bd4fa12d8492a7b47c671b3da91aaff1599d127a39782d6fbd87d154"
  "2.13.0/aarch64-pc-windows-msvc" = "ef6f7ff4f6ebb97a70168318f50211d1d01b28741290f2a5ffc86cb671ee0174"
}
$expectedSha256 = $releaseSha256["$Version/$target"]

$cargoHome = if ($env:CARGO_HOME) { $env:CARGO_HOME } else { Join-Path $HOME ".cargo" }
$cargoBin = Join-Path $cargoHome "bin"
New-Item -ItemType Directory -Force -Path $cargoBin | Out-Null

if ($env:GITHUB_PATH) {
  Add-Content -Path $env:GITHUB_PATH -Value $cargoBin
}
$env:PATH = "$cargoBin;$env:PATH"

function Install-FromCrates {
  cargo install tauri-cli --version $Version --locked --force
  if ($LASTEXITCODE -ne 0) {
    throw "cargo install tauri-cli $Version failed with exit code $LASTEXITCODE"
  }
}

if ($expectedSha256) {
  $assetName = "cargo-tauri-$target.zip"
  $url = "https://github.com/tauri-apps/tauri/releases/download/tauri-cli-v$Version/$assetName"
  $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ([System.IO.Path]::GetRandomFileName())
  New-Item -ItemType Directory -Force -Path $tmp | Out-Null

  try {
    $zip = Join-Path $tmp $assetName
    Write-Host "Installing Tauri CLI v$Version for $target from $url"
    $downloaded = $false
    try {
      Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing
      $downloaded = $true
    } catch {
      Write-Warning "Tauri CLI download failed: $_"
    }

    if ($downloaded) {
      $actualSha256 = (Get-FileHash -Algorithm SHA256 -Path $zip).Hash.ToLowerInvariant()
      if ($actualSha256 -ne $expectedSha256) {
        throw "${assetName} sha256 is $actualSha256, expected $expectedSha256"
      }
      $extracted = Join-Path $tmp "extracted"
      Expand-Archive -Path $zip -DestinationPath $extracted -Force
      $cargoTauri = Get-ChildItem -Path $extracted -Filter "cargo-tauri.exe" -Recurse | Select-Object -First 1
      if (-not $cargoTauri) {
        throw "${assetName} did not contain cargo-tauri.exe"
      }
      Copy-Item -Path $cargoTauri.FullName -Destination (Join-Path $cargoBin "cargo-tauri.exe") -Force
      Write-Host "Installed cargo-tauri.exe to $cargoBin"
    } else {
      Write-Host "Building tauri-cli $Version from crates.io"
      Install-FromCrates
    }
  } finally {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
  }
} else {
  Write-Host "No checked Tauri CLI archive for v$Version on $target; building tauri-cli from crates.io"
  Install-FromCrates
}

# A failed replacement must not leave an older cargo-tauri.exe to do the build.
$reported = cargo tauri --version
if ($LASTEXITCODE -ne 0) {
  throw "cargo tauri --version failed with exit code $LASTEXITCODE"
}
if (("$reported" -split "\s+")[1] -ne $Version) {
  throw "cargo tauri reports '$reported', expected $Version"
}
Write-Host $reported
