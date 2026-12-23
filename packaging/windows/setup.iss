#ifndef Work
  #error Define Work
#endif
[Setup]
AppId=FishCompanion.Windows.RC1
AppName=小肥鱼
AppVersion=1.2.0-win.rc1
AppVerName=小肥鱼 1.2.0 Windows 候选版
VersionInfoVersion=1.2.0.1
DefaultDirName={localappdata}\Programs\FishCompanion-Windows
DefaultGroupName=小肥鱼
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.22000
Compression=lzma2/fast
SolidCompression=yes
WizardStyle=modern
SetupIconFile={#Work}\fish.ico
UninstallDisplayIcon={app}\FishCompanion.exe
OutputBaseFilename=FishCompanion-1.2.0-win.rc1-x64-Setup
OutputDir={#Work}\..\artifacts
DisableProgramGroupPage=yes
DisableDirPage=no
CloseApplications=no
RestartApplications=no
ChangesAssociations=no
DisableReadyMemo=yes
UsePreviousAppDir=yes
SetupLogging=no
[Messages]
SetupAppTitle=安装小肥鱼
SetupWindowTitle=安装 %1
ButtonNext=下一步(&N)
ButtonBack=上一步(&B)
ButtonCancel=取消
ButtonInstall=安装(&I)
ButtonFinish=完成
WizardSelectDir=选择安装位置
SelectDirDesc=将小肥鱼安装到哪里？
SelectDirLabel3=程序将安装到下方文件夹。聊天和记忆保存在当前用户的独立数据目录。
SelectDirBrowseLabel=点击“下一步”继续。需要更改位置时，请点击“浏览”。
ButtonBrowse=浏览(&B)…
DiskSpaceGBLabel=至少需要 [gb] GB 可用空间。
DiskSpaceMBLabel=至少需要 [mb] MB 可用空间。
WizardReady=准备安装
ReadyLabel1=现在可以安装小肥鱼。
ReadyLabel2b=请先退出运行中的小肥鱼。点击“安装”继续。
WizardInstalling=正在安装小肥鱼
InstallingLabel=正在安装本机服务、桌宠和控制中心，请稍候。
FinishedHeadingLabel=已安装小肥鱼
FinishedLabelNoIcons=小肥鱼已安装完成。
FinishedLabel=从桌面或开始菜单打开小肥鱼。首次启动将创建本地数据库，请稍候。
StatusExtractFiles=正在解压应用文件…
StatusCreateIcons=正在创建快捷方式…
StatusRunProgram=正在准备运行环境…
ConfirmUninstall=卸载小肥鱼？角色、聊天、情绪、记忆和设置将保留在当前用户的数据目录中。
UninstalledAll=小肥鱼已卸载，用户数据已保留。
[Files]
Source: "{#Work}\app\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Work}\deps\webview.exe"; DestDir: "{tmp}"; DestName: "WebView2Standalone.exe"; Flags: deleteafterinstall nocompression; Check: NeedsWebView
[Icons]
Name: "{autoprograms}\小肥鱼"; Filename: "{app}\FishCompanion.exe"; WorkingDir: "{app}"
Name: "{autodesktop}\小肥鱼"; Filename: "{app}\FishCompanion.exe"; WorkingDir: "{app}"
[Registry]
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: none; ValueName: "FishCompanion-RC1"; Flags: uninsdeletevalue
[Run]
Filename: "{tmp}\WebView2Standalone.exe"; Parameters: "/silent /install"; StatusMsg: "正在安装 Microsoft WebView2 离线运行环境…"; Flags: waituntilterminated; Check: NeedsWebView
Filename: "{app}\FishCompanion.exe"; Description: "打开小肥鱼"; Flags: nowait postinstall skipifsilent
[Code]
function NeedsWebView(): Boolean;
var key, ver: String;
begin
  key := 'SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';
  Result := not ((RegQueryStringValue(HKLM32,key,'pv',ver) or RegQueryStringValue(HKCU,key,'pv',ver)) and (ver<>'') and (ver<>'0.0.0.0'));
end;

