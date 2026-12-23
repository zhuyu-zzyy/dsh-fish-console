# Run in a logged-in, ordinary Windows 11 x64 test account with PowerShell 7.
param([Parameter(Mandatory)][string]$Work,[switch]$Quick,[switch]$Install,[switch]$Fault,[switch]$Legacy)
$ErrorActionPreference='Stop'
$root=(Resolve-Path "$PSScriptRoot\..\..").Path
$Work=(Resolve-Path -LiteralPath $Work).Path
if($Work.StartsWith($root,[StringComparison]::OrdinalIgnoreCase)){throw 'Use a separate work directory'}
$ev=Join-Path $Work ('evidence\accept-'+(Get-Date -Format yyyyMMdd-HHmmss))
[void][IO.Directory]::CreateDirectory($ev)
$results=[Collections.Generic.List[object]]::new()
$env:PYTHONDONTWRITEBYTECODE='1'
$env:PYTHONUTF8='1'
Get-ChildItem Env: | Where-Object Name -Match '^(FISH_|QQ_|DSH_|PG|LLM_|KIMI_|MOONSHOT_|NODE_OPTIONS|DATABASE_URL)' | ForEach-Object {
    [Environment]::SetEnvironmentVariable($_.Name,$null,'Process')
}
$py="$Work\venv\Scripts\python.exe"
$pkg="$Work\app\Runtime\Python\python.exe"
$node="$Work\app\Runtime\Node\node.exe"
$exe="$Work\app\FishCompanion.exe"
$setup="$Work\..\artifacts\FishCompanion-1.2.0-win.rc1-x64-Setup.exe"
function Write-FishResult([string]$Name,[string]$State,[string]$Note=''){
    $results.Add([pscustomobject]@{test=$Name;result=$State;note=$Note})
    $results | ConvertTo-Json -AsArray | Set-Content "$ev\summary.json" -Encoding utf8
    Write-Output "$State $Name $Note"
}
function Invoke-FishCheck([string]$Name,[scriptblock]$Run,[bool]$Enabled=$true){
    if(!$Enabled){Write-FishResult $Name '未运行' '本轮未选择或缺少前置条件';return}
    try{
        $global:LASTEXITCODE=0
        & $Run *> "$ev\$Name.log"
        if($Name -eq 'voice' -and $LASTEXITCODE -eq 2){
            Write-FishResult $Name '未运行' '没有可用中文本机声音'
            return
        }
        if($LASTEXITCODE -ne 0){throw 'nonzero exit'}
        $detail=(Get-Content "$ev\$Name.log" | Where-Object {$_ -match '^\d+ passed|^ℹ pass \d+|^PASS |^suite cleanup OK'}|Select-Object -Last 2) -join ' / '
        if($Name -eq 'backend' -and (Select-String -Path "$ev\$Name.log" -Pattern '\d+ skipped' -Quiet)){
            Write-FishResult $Name '未运行' '部分用例跳过，见本地测试日志'
        }else{Write-FishResult $Name '通过' $detail}
    }catch{Write-FishResult $Name '失败' ("检查本地 "+$Name+".log 或补齐环境")}
}
Invoke-FishCheck 'environment' {
    if(![Environment]::Is64BitProcess -or [Environment]::OSVersion.Version.Build -lt 22000 -or
       [Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne 'X64'){throw 'Windows 11 x64'}
    foreach($f in @($py,$node,$pkg,$exe,$setup,"$Work\deps\dotnet\dotnet.exe","$Work\deps\pg\pgsql\bin\pg_ctl.exe",
                    "$Work\app\Runtime\PostgreSQL\bin\pg_ctl.exe","$Work\app\WebView2Loader.dll","$Work\evidence\files.json")){
        if(!(Test-Path -LiteralPath $f -PathType Leaf)){throw 'missing dependency'}
    }
    $expected=(Get-Content "$setup.sha256" -First 1).Split(' ')[0]
    if((Get-FileHash -LiteralPath $setup).Hash -ne $expected){throw 'setup checksum'}
    & $py -IB -X utf8 "$root\packaging\windows\inspect_app.py" $Work
}
$ok=$results[0].result -eq '通过'
Push-Location -LiteralPath $root
try{
    Invoke-FishCheck 'lifecycle' {& $py -IB -X utf8 "$PSScriptRoot\check.py" $Work} $ok
    Invoke-FishCheck 'pet' {& $node --test test/avatar.test.js test/avatar-preferences.test.js test/desktop-pet.test.js} $ok
    Invoke-FishCheck 'local-chat' {& $node --test tests/windows/local-chat.test.mjs} $ok
    Invoke-FishCheck 'voice' {& "$PSHOME\pwsh.exe" -NoProfile -File "$PSScriptRoot\Voice.ps1" -Work $Work} $ok
    foreach($test in @('gateway','private','conversation')){
        Invoke-FishCheck $test {& $pkg -IB -X utf8 "$PSScriptRoot\$test.py"} $ok
    }
    Invoke-FishCheck 'channels' {& $py -IB -X utf8 "$PSScriptRoot\check.py" $Work --suite --channels} $ok
    Invoke-FishCheck 'backend' {& $py -IB -X utf8 "$PSScriptRoot\check.py" $Work --suite} ($ok -and !$Quick)
    Invoke-FishCheck 'legacy' {
        $profileQA=Join-Path $ev 'synthetic-home'
        [void][IO.Directory]::CreateDirectory($profileQA)
        $before=@{}
        try{
            foreach($key in @('USERPROFILE','HOME','LOCALAPPDATA','APPDATA')){
                $before[$key]=[Environment]::GetEnvironmentVariable($key)
                [Environment]::SetEnvironmentVariable($key,$profileQA,'Process')
            }
            & $node --test 'test/*.test.js'
        }finally{foreach($key in $before.Keys){[Environment]::SetEnvironmentVariable($key,$before[$key],'Process')}}
    } ($ok -and $Legacy)
    Invoke-FishCheck 'fault' {
        if(Get-Process FishCompanion -ErrorAction SilentlyContinue){throw 'Close other test windows'}
        $t=Get-Date
        $proc=Start-Process -FilePath $exe -ArgumentList '--qa','--verify','--fault' -PassThru
        if(!$proc.WaitForExit(170000) -or $proc.ExitCode){throw 'QA fault timeout'}
        $lines=Get-Content "$env:LOCALAPPDATA\FishCompanion\Windows-QA\Logs\app.log" |Where-Object {[datetimeoffset]::Parse($_.Substring(0,33)).LocalDateTime -ge $t}
        $lines
        if(!($lines -match 'QA fault recovered') -or !($lines -match 'service exit 0')){throw 'Recovery failed'}
        'PASS QA child recovery'
    } ($ok -and $Fault)
    Invoke-FishCheck 'install' {
        & "$PSHOME\pwsh.exe" -NoProfile -File "$PSScriptRoot\Install.ps1" -Work $Work
    } ($ok -and $Install)
}finally{Pop-Location}
foreach($test in @('CleanWindows','MixedDPI','Mac','RealChannels')){Write-FishResult $test '未运行' '需要单独环境或授权'}
Write-Output "Summary $ev\summary.json"
if($results.result -contains '失败'){exit 1}
if(!$Quick -and ($results|Where-Object test -eq 'backend').result -ne '通过'){exit 2}

