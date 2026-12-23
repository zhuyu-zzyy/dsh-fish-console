# PowerShell 7 x64, uv 0.8.20. No global installation.
param([Parameter(Mandatory)][string]$Work,[switch]$Offline)
$ErrorActionPreference='Stop'
$root=(Resolve-Path "$PSScriptRoot\..\..").Path
$Work=[IO.Path]::GetFullPath($Work)
if($Work.StartsWith($root,[StringComparison]::OrdinalIgnoreCase)){throw 'Choose a work directory outside source'}
$d="$Work\deps"
foreach($p in @($d,"$Work\evidence","$Work\uv-cache")){
    [void][IO.Directory]::CreateDirectory($p)
}
$env:UV_CACHE_DIR="$Work\uv-cache"
$env:UV_PYTHON_INSTALL_DIR="$Work\uv-python"
$env:UV_NO_PROGRESS='1'
if($Offline){$env:UV_OFFLINE='1'}
$lock=Get-Content -Raw -LiteralPath "$PSScriptRoot\deps.json"|ConvertFrom-Json -AsHashtable
foreach($file in $lock.Keys){
    $path=Join-Path $d $file
    if(!(Test-Path -LiteralPath $path)){
        if($Offline){throw "Missing offline input $file"}
        Invoke-WebRequest -Uri $lock[$file].url -OutFile "$path.partial"
        if((Get-FileHash "$path.partial").Hash -ne $lock[$file].sha256){throw "Input changed, check publisher and pinned digest for $file"}
        Move-Item -LiteralPath "$path.partial" -Destination $path
    }
    if((Get-FileHash -LiteralPath $path).Hash -ne $lock[$file].sha256){throw "Bad input $file"}
}
foreach($pair in @(@('sdk.zip','dotnet'),@('py.zip','py'),@('pg.zip','pg'),@('web.nupkg','web'))){
    $dest=Join-Path $d $pair[1]
    if(!(Test-Path -LiteralPath $dest)){[IO.Compression.ZipFile]::ExtractToDirectory((Join-Path $d $pair[0]),$dest)}
}
if(!(Test-Path "$d\node-v24.13.1-win-x64\node.exe")){[IO.Compression.ZipFile]::ExtractToDirectory("$d\node.zip",$d)}
if(!(Test-Path "$d\is\ISCC.exe")){
    $tool=Start-Process -FilePath "$d\inno.exe" -WindowStyle Hidden -PassThru -Wait -ArgumentList "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /PORTABLE=1 /DIR=""$d\is"""
    if($tool.ExitCode -or !(Test-Path "$d\is\ISCC.exe")){throw 'Inno compiler not ready'}
}
function Invoke-FishUv {
    & uv @args
    if($LASTEXITCODE){throw "uv failed $LASTEXITCODE"}
}
Invoke-FishUv export --project "$root\backend" --frozen --no-emit-project --no-dev --format requirements-txt --output-file "$d\requirements.txt" | Out-Null
if(!(Test-Path "$d\py\site\fastapi")){
    Invoke-FishUv pip install --python-version 3.13 --target "$d\py\site" --only-binary=:all: --require-hashes -r "$d\requirements.txt"
}
if(!(Test-Path "$Work\venv\Scripts\python.exe")){Invoke-FishUv venv --python 3.12.11 "$Work\venv"}
$py="$Work\venv\Scripts\python.exe"
Invoke-FishUv export --project "$root\backend" --frozen --no-emit-project --extra test --no-dev --format requirements-txt --output-file "$d\testing.txt" | Out-Null
Invoke-FishUv pip install --python $py --only-binary=:all: --require-hashes -r "$d\testing.txt"
if(!(Test-Path "$Work\browser\playwright")){
    Invoke-FishUv pip install --python $py --target "$Work\browser" --only-binary=:all: playwright==1.56.0
}
Write-Output 'Verified cache and local tools. Run Build.ps1 with the same -Work.'

