using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Linq;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using Microsoft.Web.WebView2.Core;
using Microsoft.Win32;
using Forms=System.Windows.Forms;
using System.Runtime.InteropServices;
using System.Windows.Threading;
namespace Fish;

internal sealed partial class Shell : Application
{
    internal string Root=>AppContext.BaseDirectory;
    internal readonly string Profile;
    readonly string mode,pipe;
    internal readonly bool Probe;
    internal bool Verify=>mode=="QA" && Environment.GetCommandLineArgs().Contains("--verify");
    internal bool InteractiveTest=>Verify && Environment.GetCommandLineArgs().Contains("--interaction");
    readonly Dictionary<string,Pet> pets=new();
    readonly Dictionary<string,Task<CoreWebView2Environment>> browsers=new();
    readonly Forms.NotifyIcon tray=new();
    readonly CancellationTokenSource stop=new();
    readonly Queue<DateTime> failures=new();
    readonly DispatcherTimer timer=new(){Interval=TimeSpan.FromSeconds(2)};
    Process? backend;
    IntPtr job;
    bool quitting,ready,locked,suspended;
    string? retrySection;
    string status="正在启动本机服务";
    string address="",native="";
    const string Name="小肥鱼";
    internal Shell(string mode,string pipe)
    {
        this.mode=mode; this.pipe=pipe; Probe=mode=="Probe";
        Profile=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"FishCompanion","Windows-"+mode);
        Directory.CreateDirectory(Path.Combine(Profile,"Logs"));
        ShutdownMode=ShutdownMode.OnExplicitShutdown;
        DispatcherUnhandledException+=(_,e)=>{Log("UI "+e.Exception.GetType().Name+" "+e.Exception.TargetSite?.Name+" "+(e.Exception as FileNotFoundException)?.FileName);e.Handled=true;};
    }
    [STAThread]
    public static void Main(string[] args)
    {
        if(args.Contains("--board") && args.Contains("--qa")){RunBoard();return;}
        string mode=args.Contains("--probe")?"Probe":args.Contains("--qa")?"QA":args.Contains("--dev")?"Dev":"RC1";
        string id="FishWin-"+WindowsIdentity.GetCurrent().User!.Value+"-"+mode;
        using var single=new Mutex(true,@"Local\"+id,out bool owns);
        if(!owns){
            try{
                using var channel=new NamedPipeClientStream(".",id,PipeDirection.Out,PipeOptions.CurrentUserOnly);
                channel.Connect(4000); channel.WriteByte(1);
            }catch{MessageBox.Show("小肥鱼正在启动，请稍后从托盘打开。",Name);}
            return;
        }
        try{new Shell(mode,id).Run();}
        catch(Exception ex){MessageBox.Show("小肥鱼未能启动，请检查安装目录和 WebView2。\n"+ex.GetType().Name,Name);}
        finally{single.ReleaseMutex();}
    }
    async Task Listen()
    {
        while(!quitting){
            try{
                using var p=new NamedPipeServerStream(pipe,PipeDirection.In,1,PipeTransmissionMode.Byte,PipeOptions.CurrentUserOnly|PipeOptions.Asynchronous);
                await p.WaitForConnectionAsync(stop.Token);
                using var deadline=CancellationTokenSource.CreateLinkedTokenSource(stop.Token);
                deadline.CancelAfter(2000);
                byte[] b=new byte[1];
                if(await p.ReadAsync(b,deadline.Token)==1&&b[0]==1){
                    Log("single instance recall");Action("recall");Center("home");
                }
            }catch(OperationCanceledException){}catch(IOException){await Task.Delay(350);}
        }
    }
    internal void Log(string message)
    {
        try{
            string path=Path.Combine(Profile,"Logs","app.log");
            if(File.Exists(path)&&new FileInfo(path).Length>1048576) File.Move(path,path+".1",true);
            File.AppendAllText(path,$"{DateTime.Now:O} {message}\n");
        }catch(IOException){}
    }
    public void Failure(string title,Exception e){
        Log(title+" "+e.GetType().Name+" "+e.HResult);
        Notice(title,"详情见托盘中的诊断日志");
    }
    void Notice(string title,string text){
        if(!locked&&!suspended&&!quitting)tray.ShowBalloonTip(4500,title,text,Forms.ToolTipIcon.Info);
    }
    protected override void OnStartup(StartupEventArgs e)
    {
        base.OnStartup(e);
        _=Listen();
        Log("start "+mode+" "+Environment.OSVersion.Version);
        tray.Icon=System.Drawing.Icon.ExtractAssociatedIcon(Environment.ProcessPath!)??System.Drawing.SystemIcons.Application;
        tray.Visible=true;
        tray.Text=Name+" · "+status;
        var menu=tray.ContextMenuStrip=new Forms.ContextMenuStrip();
        void Item(string text,Action click)=>menu.Items.Add(text,null,(_,_)=>click());
        Item("小肥鱼 · 控制中心",()=>Center("home"));
        Item("和小肥鱼聊天",()=>{Action("show");if(pets.TryGetValue("pet",out var p))p.Command("chat");});
        Item("找回桌宠",()=>Action("recall"));Item("隐藏桌宠",()=>Action("hide"));
        Item("仅关闭桌宠",()=>Action("close"));menu.Items.Add("-");
        Item("切换免打扰",()=>Action("dnd"));Item("切换朗读",()=>Action("mute"));
        Item("系统设置",()=>Center("system"));Item("诊断日志",()=>Action("logs"));
        Item("重新启动服务",()=>Action("restart"));menu.Items.Add("-");
        Item("退出小肥鱼",Quit);tray.DoubleClick+=(_,_)=>Center("home");
        SystemEvents.DisplaySettingsChanged+=Display;
        SystemEvents.PowerModeChanged+=Power;
        SystemEvents.SessionSwitch+=Session;
        SessionEnding+=(_,_)=>Quit();
        timer.Tick+=(_,_)=>Heartbeat();timer.Start();
        if(Probe){tray.Text="小肥鱼 · 窗口验证";Action("show");_=ProbeExit();}
        else _=StartService();
        if(Verify)_=VerifyDesktop();
    }
    async Task ProbeExit(){await Task.Delay(75000);Quit();}
    void Display(object? sender,EventArgs args)=>Dispatcher.InvokeAsync(()=>{foreach(var p in pets.Values)p.Fit();});
    void Power(object sender,PowerModeChangedEventArgs args)=>Dispatcher.InvokeAsync(()=>{
        if(args.Mode==PowerModes.Suspend)suspended=true;
        if(args.Mode==PowerModes.Resume){suspended=false;Display(null,EventArgs.Empty);}
        Heartbeat();
    });
    void Session(object sender,SessionSwitchEventArgs args)=>Dispatcher.InvokeAsync(()=>{
        if(args.Reason is SessionSwitchReason.SessionLock or SessionSwitchReason.RemoteDisconnect or SessionSwitchReason.ConsoleDisconnect)locked=true;
        if(args.Reason is SessionSwitchReason.SessionUnlock or SessionSwitchReason.ConsoleConnect)locked=false;
        Heartbeat();
    });
    void Heartbeat(){
        if(ready)Write(new{op="signal",state=suspended?"sleeping":locked?"locked":"awake",login=LoginEnabled()});
    }
    internal Task<CoreWebView2Environment> EnvironmentFor(string id){
        if(!browsers.TryGetValue(id,out var env)){
            var options=new CoreWebView2EnvironmentOptions("--autoplay-policy=no-user-gesture-required");
            browsers[id]=env=CoreWebView2Environment.CreateAsync(null,Path.Combine(Profile,"WebView",id),options);
        }
        return env;
    }
    internal static void Restrict(CoreWebView2 web,Func<string,bool> allow){
        web.Settings.AreHostObjectsAllowed=false;
        web.Settings.AreDefaultContextMenusEnabled=false;
        web.Settings.AreDevToolsEnabled=false;
        web.Settings.IsStatusBarEnabled=false;
        web.Settings.IsZoomControlEnabled=false;
        web.Settings.IsPasswordAutosaveEnabled=false;
        web.Settings.IsGeneralAutofillEnabled=false;
        web.Settings.AreBrowserAcceleratorKeysEnabled=false;
        web.NavigationStarting+=(_,e)=>{if(!allow(e.Uri))e.Cancel=true;};
        web.FrameNavigationStarting+=(_,e)=>e.Cancel=true;
        web.NewWindowRequested+=(_,e)=>e.Handled=true;
        web.PermissionRequested+=(_,e)=>e.State=CoreWebView2PermissionState.Deny;
    }
    internal void PetClosed(string id,Pet pet){
        if(pets.GetValueOrDefault(id)==pet){pets.Remove(id);Device(id,new{kind="close"});}
    }
    internal void Device(string id,object data)=>Write(new{op="device",id,data});
    internal void Action(string op,string id="pet")
    {
        if(quitting)return;
        if(op is "logs" or "folder"){
            Process.Start(new ProcessStartInfo(op=="logs"?Path.Combine(Profile,"Logs"):Profile){UseShellExecute=true});return;
        }
        if(op=="diagnostics"){
            MessageBox.Show($"小肥鱼 Windows 1.2.0-win.rc1 · {mode}\n{status}\n{Profile}\n正式 QQ 已禁用",Name);return;
        }
        if(op=="restart"){if(!Probe){failures.Clear();if(backend==null)_=StartService();else Write(new{op="restart"});}return;}
        if(op=="login"){ToggleLogin();return;}
        if(!ready&&!Probe){Notice(Name,status);return;}
        pets.TryGetValue(id,out var pet);
        switch(op){
            case "show":case "open":case "recall":
                if(pet==null){pets[id]=pet=new Pet(this,id);pet.Show();}
                else {pet.Resume();Device(id,new{kind="resume"});}
                if(op=="recall")pet.Fit(true);
                break;
            case "hide": if(pet!=null){pet.Pause();Device(id,new{kind="pause"});}break;
            case "close":pet?.Close();break;
            case "stopSpeech":pet?.Deliver(JsonSerializer.SerializeToElement(new{kind="stopSpeech"}));break;
            case "mute":case "dnd":case "backup":Write(new{op});break;
            case "restore":
                var picker=new Microsoft.Win32.OpenFileDialog{InitialDirectory=Path.Combine(Profile,"Database"),Filter="小肥鱼数据备份|*.dump"};
                if(picker.ShowDialog()==true&&Path.GetDirectoryName(picker.FileName)==Path.Combine(Profile,"Database")&&
                    MessageBox.Show("从所选备份恢复？会先备份当前数据并重新启动服务。",Name,MessageBoxButton.YesNo)==MessageBoxResult.Yes)
                    Write(new{op="restore",name=Path.GetFileName(picker.FileName)});
                break;
        }
    }
    string LoginName=>"FishCompanion-"+mode;
    const string RunKey=@"Software\Microsoft\Windows\CurrentVersion\Run";
    string LoginValue=>"\""+Environment.ProcessPath+"\""+(mode=="Dev"?" --dev":"");
    bool LoginEnabled(){using var k=Registry.CurrentUser.OpenSubKey(RunKey);return k?.GetValue(LoginName) as string==LoginValue;}
    void ToggleLogin(){
        if(mode is "Probe" or "QA")return;
        using var k=Registry.CurrentUser.CreateSubKey(RunKey);
        if(LoginEnabled())k.DeleteValue(LoginName,false);else k.SetValue(LoginName,LoginValue);
        Heartbeat();
    }
    internal async void Quit(){
        if(quitting)return;
        quitting=true;stop.Cancel();timer.Stop();
        tray.Visible=false;
        center?.Close();
        foreach(var p in pets.Values.ToArray())p.Close();
        Write(new{op="quit"});
        if(backend is { } child){
            try{await child.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(36));}catch(TimeoutException){Log("job cleanup");}
        }
        tray.Dispose();SystemEvents.DisplaySettingsChanged-=Display;
        SystemEvents.PowerModeChanged-=Power;SystemEvents.SessionSwitch-=Session;
        if(job!=IntPtr.Zero)CloseHandle(job);
        Log("exit");Shutdown();
    }
}

