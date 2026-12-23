# Rebuild from a dedicated cache prepared with Prepare.ps1.
param([Parameter(Mandatory)][string]$Work,[switch]$Offline,[switch]$StageOnly,[switch]$SignaturesOnly)
$ErrorActionPreference='Stop'
$root=(Resolve-Path "$PSScriptRoot\..\..").Path
$Work=(Resolve-Path -LiteralPath $Work).Path
if($Work.StartsWith($root,[StringComparison]::OrdinalIgnoreCase)){throw 'Select a separate build directory'}
$env:DOTNET_CLI_HOME="$Work\dotnet-home"
$env:DOTNET_CLI_TELEMETRY_OPTOUT='1'
$env:DOTNET_SKIP_FIRST_TIME_EXPERIENCE='1'
$env:NUGET_PACKAGES="$Work\nuget"
$proj="$root\apps\windows\FishCompanion.csproj"
$dot="$Work\deps\dotnet\dotnet.exe"
$py="$Work\venv\Scripts\python.exe"
$ev="$Work\evidence"
$app="$Work\app"
[void][IO.Directory]::CreateDirectory($ev)
function Write-FishSignatures {
    $items=@(
        'artifacts\FishCompanion-1.2.0-win.rc1-x64-Setup.exe',
        'work\app\FishCompanion.exe',
        'work\app\WebView2Loader.dll',
        'work\app\Runtime\Node\node.exe',
        'work\app\Runtime\Python\python.exe',
        'work\app\Runtime\PostgreSQL\bin\postgres.exe',
        'work\app\Runtime\PostgreSQL\bin\msvcp140.dll',
        'work\app\Runtime\PostgreSQL\bin\vcruntime140.dll',
        'work\app\Runtime\PostgreSQL\bin\vcruntime140_1.dll',
        'work\deps\webview.exe',
        'work\deps\inno.exe',
        'work\deps\dotnet\dotnet.exe')
    $info=foreach($f in $items){
        $artifact=Join-Path (Split-Path $Work -Parent) ($f -replace '^work\\',((Split-Path $Work -Leaf)+'\'))
        $v=Get-AuthenticodeSignature -LiteralPath $artifact
        [pscustomobject]@{File=[IO.Path]::GetRelativePath((Split-Path $Work -Parent),$artifact);Signature="$($v.Status)";Publisher=$v.SignerCertificate.Subject;Version=(Get-Item -LiteralPath $artifact).VersionInfo.FileVersion;Sha256=(Get-FileHash -LiteralPath $artifact).Hash.ToLowerInvariant()}
    }
    $info|ConvertTo-Json|Set-Content -Encoding utf8 "$ev\signatures.json"
}
if($SignaturesOnly){Write-FishSignatures;return}
foreach($p in @($dot,$py,"$Work\deps\is\ISCC.exe","$Work\deps\webview.exe")){
    if(!(Test-Path -LiteralPath $p)){throw 'Prepare.ps1 required'}
}
if((Get-Process -Name FishCompanion -ErrorAction SilentlyContinue | Where-Object Path -eq "$app\FishCompanion.exe")){throw 'Exit development app before building'}
if(Test-Path -LiteralPath $app){
    if(!(Test-Path "$app\FishCompanion.exe") -or (Get-Item -LiteralPath $app).LinkType){throw 'Unknown staging area'}
    Rename-Item -LiteralPath $app -NewName ("previous-"+[guid]::NewGuid().ToString("N"))
}
& "$PSScriptRoot\Icon.ps1" -Work $Work
$source=if($Offline){$env:NUGET_PACKAGES}else{'https://api.nuget.org/v3/index.json'}
$params=@("-p:BaseIntermediateOutputPath=$Work\obj/","-p:BaseOutputPath=$Work\bin/",'-p:NuGetAudit=false')
& $dot restore $proj @params -r win-x64 --locked-mode --source $source *> "$ev\restore-build.log"
if($LASTEXITCODE){throw 'See restore-build.log'}
& $dot publish $proj @params -c Release -r win-x64 --self-contained true --no-restore -o $app "-p:FishIcon=$Work\fish.ico" -p:UseSharedCompilation=false *> "$ev\build.log"
if($LASTEXITCODE){throw 'See build.log'}
& $py -IB -X utf8 "$PSScriptRoot\stage.py" $Work
if($LASTEXITCODE){throw 'Stage or scan failed'}
& $py -IB -X utf8 "$PSScriptRoot\inspect_app.py" $Work
if($LASTEXITCODE){throw 'Independent delivery audit failed'}
if((Split-Path $Work -Leaf) -eq 'work'){
    Copy-Item -LiteralPath "$PSScriptRoot\启动小肥鱼-开发版.cmd" -Destination "$Work\..\启动小肥鱼-开发版.cmd" -Force
}
if($StageOnly){return}
& "$Work\deps\is\ISCC.exe" "/DWork=$Work" "$PSScriptRoot\setup.iss" *> "$ev\installer.log"
if($LASTEXITCODE){throw 'See installer.log'}
$installer=Get-Item -LiteralPath "$Work\..\artifacts\FishCompanion-1.2.0-win.rc1-x64-Setup.exe"
(Get-FileHash -LiteralPath $installer.FullName).Hash.ToLowerInvariant()+'  '+$installer.Name | Set-Content -Encoding ascii "$($installer.FullName).sha256"
Get-Content -LiteralPath "$($installer.FullName).sha256"
Write-FishSignatures

