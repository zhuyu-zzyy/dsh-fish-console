param([Parameter(Mandatory)][string]$Work)
$ErrorActionPreference='Stop'
$Work=(Resolve-Path -LiteralPath $Work).Path
$base=Split-Path -Parent $Work
$setup="$base\artifacts\FishCompanion-1.2.0-win.rc1-x64-Setup.exe"
$qa="$env:LOCALAPPDATA\FishCompanion\Windows-QA"
$target=Join-Path $Work ("安装 测试 "+[guid]::NewGuid().ToString("N"))
$log="$Work\evidence"
$uninstall='HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\FishCompanion.Windows.RC1_is1'
$desktop=Join-Path ([Environment]::GetFolderPath('Desktop')) '小肥鱼.lnk'
$start=Join-Path ([Environment]::GetFolderPath('Programs')) '小肥鱼.lnk'
if ((Test-Path -LiteralPath $uninstall) -or (Test-Path -LiteralPath $desktop) -or (Test-Path -LiteralPath $start) -or
    (Test-Path -LiteralPath $target) -or (Test-Path -LiteralPath 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\FishCompanion.Windows.RC1_is1')) {
    throw 'Existing candidate or shortcut. Use a separate Windows test account.'
}
if ((Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name 'FishCompanion-RC1' -ErrorAction SilentlyContinue)) {
    throw 'Existing login item. Use a separate Windows test account.'
}
if (Get-Process -Name FishCompanion -ErrorAction SilentlyContinue) {throw 'Close other test windows first'}
function Invoke-FishSetup {
    $proc=Start-Process -FilePath $setup -ArgumentList "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /CURRENTUSER /DIR=""$target""" -PassThru -WindowStyle Hidden -Wait
    if($proc.ExitCode -ne 0){throw "Installer $($proc.ExitCode)"}
    foreach($f in @($desktop,$start,"$target\FishCompanion.exe","$target\unins000.exe")){
        if(!(Test-Path -LiteralPath $f)){ throw "Missing $([IO.Path]::GetFileName($f))" }
    }
    Write-Output 'PASS current user setup and shortcuts'
}
Invoke-FishSetup
$exe=Join-Path $target 'FishCompanion.exe'
$env:PATH=[Environment]::SystemDirectory
$time=Get-Date
$p=Start-Process -FilePath $exe -ArgumentList '--qa','--verify' -WorkingDirectory $target -PassThru
Start-Sleep -Seconds 14
$second=Start-Process -FilePath $exe -ArgumentList '--qa' -WorkingDirectory $target -PassThru
if(!$second.WaitForExit(9000) -or $second.ExitCode -or $p.HasExited){throw 'Single instance'}
Write-Output 'PASS repeated launch exits while first stays running'
if(!$p.WaitForExit(150000) -or $p.ExitCode){throw 'Desktop verification did not complete'}
$lines=Get-Content -LiteralPath "$qa\Logs\app.log" -Encoding UTF8
$lines=$lines | Where-Object { [datetimeoffset]::Parse($_.Substring(0,33)).LocalDateTime -ge $time }
$lines | Set-Content -LiteralPath "$log\installed.log" -Encoding UTF8
Get-ChildItem -LiteralPath $qa -Filter '*.png' | Where-Object LastWriteTime -ge $time | Copy-Item -Destination $log
$mark="$qa\Database\owner.dpapi"
$hash=(Get-FileHash -LiteralPath $mark).Hash
if(Test-Path -LiteralPath "$qa\Database\cluster\postmaster.pid"){throw 'QA database still running'}
Invoke-FishSetup
if((Get-FileHash -LiteralPath $mark).Hash -ne $hash){throw 'Profile changed'}
Write-Output 'PASS same-version reinstall preserves profile'
$remove=(Resolve-Path -LiteralPath "$target\unins000.exe").Path
if($remove -ne "$target\unins000.exe" -or !(Get-ItemProperty -LiteralPath $uninstall).InstallLocation.TrimEnd('\').Equals($target,[StringComparison]::OrdinalIgnoreCase)){throw 'Uninstaller ownership'}
$r=Start-Process -FilePath $remove -ArgumentList '/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART' -PassThru -Wait -WindowStyle Hidden
if($r.ExitCode -ne 0 -or (Test-Path -LiteralPath $exe) -or (Test-Path -LiteralPath $desktop) -or (Test-Path -LiteralPath $start) -or (Get-FileHash -LiteralPath $mark).Hash -ne $hash){throw 'Uninstall'}
Write-Output 'PASS uninstall, retained separate QA database'
if(!($lines -match 'QA end') -or !($lines -match 'service exit 0') -or @($lines -match 'QA page .+false,true').Count -ne 11){throw 'Check installed.log'}
Write-Output 'PASS installed desktop and control center'

