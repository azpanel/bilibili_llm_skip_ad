param(
    [string]$RuntimeArchive,
    [string]$RuntimeDirectory,
    [string]$Proxy,
    [switch]$ModelsOnly
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$root = $PSScriptRoot
$local = Join-Path $root '.local'
$source = Join-Path $local 'amd-whisper'
$models = Join-Path $root 'local_transcriber\models'
$revision = 'b40e6c836b18f9cde1c9ea6eeed3efb98dd798a6'
New-Item -ItemType Directory -Force $local, $models | Out-Null

function Download-Model($repo, $commit, $name, $hash) {
    $target = Join-Path $models $name
    if ((Test-Path -LiteralPath $target) -and (Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash -eq $hash) {
        Write-Host "Verified $name"
        return
    }
    Write-Host "Downloading $name ..."
    $partial = "$target.part"
    if ((Test-Path -LiteralPath $partial) -and (Get-FileHash -LiteralPath $partial -Algorithm SHA256).Hash -eq $hash) {
        Move-Item -LiteralPath $partial -Destination $target -Force
        return
    }
    $proxyArgs = @()
    if ($Proxy) { $proxyArgs = @('--proxy', $Proxy) }
    for ($attempt = 1; $attempt -le 5; $attempt++) {
        # A new invocation recalculates the resume offset after an interrupted transfer.
        & curl.exe @proxyArgs --fail --location --silent --show-error --continue-at - --speed-time 45 --speed-limit 16384 --connect-timeout 30 --max-time 300 --output $partial "https://huggingface.co/$repo/resolve/$commit/${name}?download=true"
        if ($LASTEXITCODE -eq 0) { break }
        Write-Host "Download interrupted; resume attempt $attempt/5."
    }
    if ($LASTEXITCODE -ne 0) { throw "Download failed: $name. Run setup again to retry." }
    if ((Get-FileHash -LiteralPath $partial -Algorithm SHA256).Hash -ne $hash) {
        Remove-Item -LiteralPath $partial -Force
        throw "SHA256 mismatch: $name. Invalid partial file removed; rerun setup to download again."
    }
    Move-Item -LiteralPath $partial -Destination $target -Force
}

Download-Model 'ggerganov/whisper.cpp' '5359861c739e955e79d9a303bcbc70fb988958b1' 'ggml-small.bin' '1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b'
Download-Model 'amd/whisper-small-onnx-npu' '066b086723c5da7f18d4838e88448ec81321fd81' 'ggml-small-encoder-vitisai.rai' '03ee01732e2b6c46ebf3f5913703368b91eb3aef838b95babdc5a3ac98e1f161'
Download-Model 'ggml-org/whisper-vad' '9ffd54a1e1ee413ddf265af9913beaf518d1639b' 'ggml-silero-v6.2.0.bin' '2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987'
if ($ModelsOnly) { return }

if ($RuntimeArchive) {
    $archive = (Resolve-Path -LiteralPath $RuntimeArchive).Path
    Expand-Archive -LiteralPath $archive -DestinationPath (Join-Path $local 'runtime') -Force
}
if (-not $RuntimeDirectory) {
    $setups = @(Get-ChildItem (Join-Path $local 'runtime') -Filter setup.bat -Recurse -ErrorAction SilentlyContinue)
    if ($setups.Count -eq 1) { $RuntimeDirectory = $setups[0].DirectoryName }
}
if (-not $RuntimeDirectory -or -not (Test-Path -LiteralPath (Join-Path $RuntimeDirectory 'setup.bat'))) {
    throw @'
FlexML 1.7 runtime is required. Download flexmlrt1.7.0-win.zip from AMD:
https://account.amd.com/en/forms/downloads/ryzenai-eula-public-xef.html?filename=flexmlrt1.7.0-win.zip
Then run: .\SetupNPU.ps1 -RuntimeArchive 'C:\path\flexmlrt1.7.0-win.zip'
Or use:   .\SetupNPU.ps1 -RuntimeDirectory 'C:\path\flexmlrt'
Models already downloaded will be reused.
'@
}
$RuntimeDirectory = (Resolve-Path -LiteralPath $RuntimeDirectory).Path
if (-not (Test-Path -LiteralPath (Join-Path $source '.git'))) {
    if ($Proxy) { & git -c "http.proxy=$Proxy" clone https://github.com/amd/whisper.cpp.git $source }
    else { & git clone https://github.com/amd/whisper.cpp.git $source }
    if ($LASTEXITCODE -ne 0) { throw 'AMD whisper.cpp clone failed' }
}
$changes = & git -C $source status --porcelain
$patchFile = Join-Path $root 'local_transcriber\patches\amd-whisper-multi-output.patch'
if ($changes) {
    $head = & git -C $source rev-parse HEAD
    $actualDiff = (& git -C $source diff --no-ext-diff --binary --abbrev=8) -join "`n"
    $expectedDiff = (Get-Content -LiteralPath $patchFile -Raw).Replace("`r`n", "`n")
    $legacyPatch = Join-Path $root 'local_transcriber\patches\amd-whisper-multi-output-v1.patch'
    $legacyDiff = (Get-Content -LiteralPath $legacyPatch -Raw).Replace("`r`n", "`n")
    & git -C $source diff --cached --quiet
    $stagedChanges = $LASTEXITCODE -ne 0
    $untracked = & git -C $source ls-files --others --exclude-standard
    if ($head -ne $revision -or $stagedChanges -or $untracked) {
        throw "Unexpected local changes in $source; preserve them before rerunning setup."
    }
    if ($actualDiff.TrimEnd() -eq $legacyDiff.TrimEnd()) {
        & git -C $source apply --reverse --check $legacyPatch
        if ($LASTEXITCODE -ne 0) { throw 'Cannot safely upgrade the previous NPU patch.' }
        & git -C $source apply --reverse $legacyPatch
        if ($LASTEXITCODE -ne 0) { throw 'Cannot remove the previous NPU patch.' }
        & git -C $source apply $patchFile
        if ($LASTEXITCODE -ne 0) {
            & git -C $source apply $legacyPatch
            if ($LASTEXITCODE -ne 0) { throw 'NPU patch upgrade and restoration both failed; inspect the source checkout.' }
            throw 'NPU patch upgrade failed; the previous patch was restored.'
        }
        Write-Host 'Upgraded the previous NPU patch to the persistent worker.'
    } elseif ($actualDiff.TrimEnd() -ne $expectedDiff.TrimEnd()) {
        throw "Unexpected local changes in $source; preserve them before rerunning setup."
    } else {
        Write-Host 'Verified AMD encoder buffers and persistent worker patch.'
    }
} else {
    & git -C $source checkout $revision
    if ($LASTEXITCODE -ne 0) { throw 'Cannot check out the pinned AMD whisper.cpp revision' }
    & git -C $source apply --check $patchFile
    if ($LASTEXITCODE -ne 0) { throw 'AMD encoder compatibility patch does not apply.' }
    & git -C $source apply $patchFile
    if ($LASTEXITCODE -ne 0) { throw 'Failed to apply AMD encoder compatibility patch.' }
}

$cmake = (Get-Command cmake -ErrorAction SilentlyContinue).Source
if (-not $cmake) {
    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
    if (Test-Path -LiteralPath $vswhere) {
        $vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
        if ($vs) { $cmake = Join-Path $vs 'Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin\cmake.exe' }
    }
}
if (-not $cmake -or -not (Test-Path -LiteralPath $cmake)) { throw 'Install Visual Studio 2022 Desktop development with C++ and CMake.' }

# Escape percent expansion in generated batch files; quote every filesystem path.
$runtimeCmd = $RuntimeDirectory.Replace('%', '%%')
$sourceCmd = $source.Replace('%', '%%')
$cmakeCmd = $cmake.Replace('%', '%%')
$buildScript = Join-Path $local 'build-npu.cmd'
@"
@echo off
call "$runtimeCmd\setup.bat" >nul
if errorlevel 1 exit /b 1
"$cmakeCmd" -S "$sourceCmd" -B "$sourceCmd\build" -G "Visual Studio 17 2022" -A x64 -DWHISPER_VITISAI=ON -DWHISPER_BUILD_TESTS=OFF -DGGML_CUDA=OFF -DGGML_VULKAN=OFF
if errorlevel 1 exit /b 1
"$cmakeCmd" --build "$sourceCmd\build" --config Release --target whisper-cli -j 8
exit /b %errorlevel%
"@ | Set-Content -LiteralPath $buildScript -Encoding Default
& $buildScript
if ($LASTEXITCODE -ne 0) { throw 'NPU build failed; check the build output above.' }
@"
@echo off
call "$runtimeCmd\setup.bat" >nul
exit /b %errorlevel%
"@ | Set-Content -LiteralPath (Join-Path $local 'npu-env.cmd') -Encoding Default
Write-Host 'NPU files are ready. Launch StartAudioRecognitionNPU.bat, then verify an actual transcription.'
