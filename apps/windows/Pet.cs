using System;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Windows;
using System.Windows.Media;
using System.Windows.Interop;
using System.Windows.Controls;
using System.Threading.Tasks;
using System.Speech.Synthesis;
using Microsoft.Web.WebView2.Wpf;
using Microsoft.Web.WebView2.Core;
using Forms=System.Windows.Forms;

namespace Fish;

internal static class Json
{
    internal static string S(this JsonElement j,string name) =>
        j.ValueKind==JsonValueKind.Object && j.TryGetProperty(name,out var v) && v.ValueKind==JsonValueKind.String ? v.GetString()! : "";
    internal static int N(this JsonElement j,string name) =>
        j.TryGetProperty(name,out var v) && v.ValueKind==JsonValueKind.Number && v.TryGetInt32(out int n) ? n : 0;
    internal static bool B(this JsonElement j,string name) => j.TryGetProperty(name,out var v) && v.ValueKind==JsonValueKind.True;
}

internal sealed class Pet : Window
{
    readonly WebView2CompositionControl view = new();
    readonly Shell app;
    readonly string device;
    readonly string position;
    (string Id,string Label)[] sceneModes = [];
    const string Page="https://fish.local/desktop/pet.html";
    int generation;
    string? openOnBind;
    bool ready, dock, closed, dragging;
    Point anchor;
    double startX,startY;
    int serial;
    public Pet(Shell parent,string id)
    {
        app=parent;
        device=id;
        position=Path.Combine(app.Profile,device+".position.json");
        Title=id=="pet"?"小肥鱼 · 桌宠":"小肥鱼 · 表情预览";
        WindowStyle=WindowStyle.None;
        AllowsTransparency=true;
        ResizeMode=ResizeMode.NoResize;
        Background=Brushes.Transparent;
        ShowActivated=false;
        ShowInTaskbar=app.InteractiveTest;
        Topmost=true;
        Width=144; Height=180;
        Content=view;
        view.DefaultBackgroundColor=System.Drawing.Color.Transparent;
        Loaded+=async (_,_)=> await LoadPage();
        Deactivated+=(_,_)=>{if(ready&&!closed)_=view.CoreWebView2.ExecuteScriptAsync("window.dispatchEvent(new Event('fishDeactivate'))");};
        PreviewMouseDown+=(_,e)=>{if(app.Verify)app.Log("pet pointer "+e.ChangedButton);};
        Closed+=(_,_)=>{closed=true;serial++;view.Dispose();app.PetClosed(device,this);};
        DpiChanged+=(_,_)=>Dispatcher.InvokeAsync(()=>Fit());
    }
    public void Fit(bool center=false)
    {
        var handle=new WindowInteropHelper(this).Handle;
        var current=center?Forms.Screen.PrimaryScreen!:Forms.Screen.FromHandle(handle);
        var r=current.WorkingArea;
        var dpi=VisualTreeHelper.GetDpi(this);
        var area=new Rect(r.X/dpi.DpiScaleX,r.Y/dpi.DpiScaleY,r.Width/dpi.DpiScaleX,r.Height/dpi.DpiScaleY);
        if(center){Left=area.Left+(area.Width-Width)/2;Top=area.Top+(area.Height-Height)/2;Dock(false);}
        if(double.IsNaN(Left)||double.IsNaN(Top)){Left=area.Right-Width-60;Top=area.Bottom-Height-40;}
        Left=dock?area.Right-Width:Math.Clamp(Left,area.Left,Math.Max(area.Left,area.Right-Width));
        Top=Math.Clamp(Top,area.Top,Math.Max(area.Top,area.Bottom-Height));
    }
    void Save()
    {
        try{
            File.WriteAllText(position+".new",JsonSerializer.Serialize(new{Left,Top,dock}));
            File.Move(position+".new",position,true);
        }catch(IOException){app.Log("position unavailable");}
    }
    void Dock(bool value)
    {
        dock=value;
        Send(new{kind="rightDock",docked=dock});
    }
    async Task LoadPage()
    {
        try{
            if(File.Exists(position)){
                try{
                    var j=JsonSerializer.Deserialize<JsonElement>(File.ReadAllText(position));
                    Left=j.GetProperty("Left").GetDouble();Top=j.GetProperty("Top").GetDouble();dock=j.B("dock");
                }catch{app.Log("position reset");}
            }else{Left=Top=double.NaN;}
            Fit();
            if(app.Probe||app.Verify) Fit(true);
            var env=await app.EnvironmentFor(device);
            if(closed)return;
            await view.EnsureCoreWebView2Async(env);
            var web=view.CoreWebView2;
            Shell.Restrict(web,uri=>uri==Page);
            var avatar=Path.Combine(app.Root,"Core","lib","avatar");
            var rules=await File.ReadAllTextAsync(Path.Combine(avatar,"scene-rules.json"));
            if(closed)return;
            sceneModes=JsonSerializer.Deserialize<JsonElement>(rules).EnumerateArray()
                .Select(row=>(row.S("id"),row.S("label"))).ToArray();
            web.SetVirtualHostNameToFolderMapping("fish.local",avatar,CoreWebView2HostResourceAccessKind.DenyCors);
            web.WebMessageReceived+=(_,e)=>{
                if(closed||!IsVisible||e.Source!=Page||web.Source!=Page)return;
                try{
                    string raw=e.WebMessageAsJson;
                    if(raw.Length>32768)return;
                    var m=JsonSerializer.Deserialize<JsonElement>(raw);
                    if(m.S("bridge")=="fishPet"&&m.TryGetProperty("data",out var msg)&&msg.ValueKind==JsonValueKind.Object) Receive(msg);
                }catch(Exception ex){app.Log("pet message "+ex.GetType().Name);}
            };
            web.ProcessFailed+=(_,e)=>app.Log("pet view "+e.ProcessFailedKind);
            web.NavigationCompleted+=(_,e)=>app.Log("pet navigation "+e.IsSuccess+" "+e.WebErrorStatus);
            await web.AddScriptToExecuteOnDocumentCreatedAsync("""
                if (window===top && location.origin==='https://fish.local') {
                  window.fishWindows=window.fishMacApp=window.fishIndependent=window.fishEmotionStudio=true;
                  chrome.webview.addEventListener('message',e=>{
                    if(e.data.kind==='stopSpeech') document.getElementById('stop')?.click();
                    else window.fishReceive?.(e.data);
                  });
                  window.addEventListener('error',()=>chrome.webview.postMessage({bridge:'fishPet',data:{kind:'error'}}));
                  window.addEventListener('unhandledrejection',()=>chrome.webview.postMessage({bridge:'fishPet',data:{kind:'error'}}));
                }
                """);
            web.Navigate(Page);
        }catch(Exception e){if(!closed)app.Failure("无法打开桌宠，请检查 WebView2",e);}
    }

    void Receive(JsonElement d)
    {
        string k=d.S("kind");
        if(k=="error"){app.Log("pet page error");return;}
        if(k=="ready"&&!ready){
            ready=true;
            app.Log($"pet ready {device} dpi={VisualTreeHelper.GetDpi(this).DpiScaleX} WebView2={view.CoreWebView2.Environment.BrowserVersionString}");
            Send(new{kind="initialScale",scale=50,docked=dock});
            if(app.Probe){
                Deliver(JsonSerializer.SerializeToElement(new{kind="bind",generation=1,preferences=new{scale=50,scene="main",expression="auto",reduced=false},localOnly=true,offline=false,chatEnabled=false}));
                _=Snapshot();
            }else app.Device(device,new{kind="ready"});
            return;
        }
        if(!ready)return;
        switch(k){
            case "layout":
                double scale=Math.Clamp(d.N("scale"),20,100)*.01;
                double x=Left+Width/2, bottom=Top+Height;
                bool expanded=d.B("expanded")||scale>=1;
                Width=d.B("docked")&&!expanded?68:expanded?252:Math.Ceiling(258*scale);
                Height=d.B("docked")&&!expanded?110:expanded?Math.Clamp(d.N("height"),120,SystemParameters.WorkArea.Height):Math.Ceiling(326*scale)+6;
                Left=x-Width/2; Top=bottom-Height;
                Fit();
                return;
            case "drag":
                if(!d.TryGetProperty("x",out var mx)||!mx.TryGetDouble(out double sx)||
                   !d.TryGetProperty("y",out var my)||!my.TryGetDouble(out double sy)||
                   !double.IsFinite(sx)||!double.IsFinite(sy)||Math.Abs(sx)>1e5||Math.Abs(sy)>1e5)return;
                var now=Forms.Cursor.Position;
                var dpi=VisualTreeHelper.GetDpi(this);
                // Pointer events are delivered asynchronously. Capture the event's
                // CSS screen coordinates instead of sampling an already-moved cursor.
                if(d.S("phase")=="start"){anchor=new Point(sx,sy);startX=Left;startY=Top;dragging=true;}
                else if(dragging){
                    if(dock && anchor.X-sx>5)Dock(false);
                    Left=startX+sx-anchor.X;
                    Top=startY+sy-anchor.Y;
                    if(d.S("phase")=="end"){
                        dragging=false;
                        var r=Forms.Screen.FromPoint(now).WorkingArea;
                        if(Math.Abs(sx-anchor.X)>4&&Left+Width>=r.Right/dpi.DpiScaleX-6)Dock(true);
                        Fit(); Save();
                        if(app.Verify)app.Log($"QA drag dx={Left-startX:F1} dy={Top-startY:F1}");
                    }
                }
                return;
            case "focus": Activate();view.Focus();if(app.Verify)app.Log("chat focus");return;
            case "petMenu": if(app.Verify)app.Log("pet menu");Menu();return;
            case "openCenter": if(device=="pet")app.Center("agent");return;
            case "close": app.Action("hide",device);return;
            case "speech":
                if(d.N("generation")==generation&&device=="pet"&&d.S("text").Length is >0 and <=512) _=Speak(d);
                return;
            case "cancelSpeech":serial++;return;
            case "view":if(app.Probe||app.Verify)app.Log("scene "+d.GetProperty("view").S("scene"));break;
            case "desktopMessage":
                if(!IsActive||device!="pet"||d.S("text").Length is <1 or >4000||d.S("request_id").Length!=32)return;
                break;
            case "topicList":case "captioned":case "playback":case "mouth":
            case "setDefault":case "appearanceChange":case "presenceSample":break;
            default:return;
        }
        if(d.N("generation")==generation&&generation>0&&!app.Probe)app.Device(device,d);
    }
    async Task Speak(JsonElement d)
    {
        int req=++serial,g=generation;
        string? wave=null;
        try{
            wave=await Task.Run(()=>{
                using var voice=new SpeechSynthesizer();
                var zh=voice.GetInstalledVoices().FirstOrDefault(v=>v.Enabled&&v.VoiceInfo.Culture.TwoLetterISOLanguageName=="zh");
                if(zh==null)throw new InvalidOperationException();
                voice.SelectVoice(zh.VoiceInfo.Name);
                using var buffer=new MemoryStream();
                voice.SetOutputToWaveStream(buffer);
                voice.Speak(d.S("text"));
                voice.SetOutputToNull();
                return Convert.ToBase64String(buffer.ToArray());
            });
        }catch{app.Log("local voice unavailable");}
        if(req==serial&&g==generation&&IsVisible)Send(new{kind="speechResult",generation,id=d.S("id"),audio=wave,error=wave==null?"未找到本机中文声音":null});
    }
    public void Deliver(JsonElement msg)
    {
        if(app.Verify && msg.S("kind")=="bind")app.Log("bind offline="+msg.B("offline")+" generation="+msg.N("generation"));
        if(msg.S("kind")=="bind"){generation=msg.N("generation");serial++;}
        Send(msg);
        if(msg.S("kind")=="bind"&&openOnBind is string op){
            openOnBind=null;Command(op);
        }
    }
    internal async Task Inspect(string stage,string? expectedScene=null){
        if(!app.Verify)return;
        if(closed||!IsVisible||!ready){
            if(expectedScene!=null)throw new InvalidOperationException("Pet unavailable");
            return;
        }
        using var output=File.Create(Path.Combine(app.Profile,stage+".png"));
        await view.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png, output);
        var state=await view.CoreWebView2.ExecuteScriptAsync("[innerWidth,innerHeight,document.querySelector('#avatar').dataset.fishScene,devicePixelRatio,document.querySelector('#compose').hidden,window.fishStats?.fps]");
        app.Log(stage+" "+state);
        if(expectedScene!=null && JsonSerializer.Deserialize<JsonElement>(state)[2].GetString()!=expectedScene)
            throw new InvalidOperationException("Unexpected scene");
    }
    void Send(object msg){if(ready&&!closed)view.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(msg));}
    public void Command(string name)
    {
        if(name is "chat" or "settings"){
            if(!ready||generation==0){openOnBind=name;return;}
            Activate();view.Focus();
        }
        Send(new{kind="petCommand",name,generation});
    }
    public void Pause(){
        serial++;Send(new{kind="stopSpeech"});Command("collapse");Hide();
        _=view.CoreWebView2?.TrySuspendAsync();
    }
    public void Resume(){
        if(!IsVisible){view.CoreWebView2?.Resume();Show();Fit();}
    }
    void Menu()
    {
        var menu=new ContextMenu();
        void Item(string label,Action choose){
            var i=new MenuItem{Header=label};i.Click+=(_,_)=>choose();menu.Items.Add(i);
        }
        if(device=="pet"){Item("和小肥鱼聊天",()=>Command("chat"));Item("控制中心",()=>app.Center("home"));}
        Item("大小和动作",()=>Command("settings"));
        foreach(var (id,label) in sceneModes)
            Item(label,()=>Command("scene:"+id));
        var sizes=new MenuItem{Header="大小"};
        foreach(int s in new[]{30,50,75,100}){var i=new MenuItem{Header=s+"%"};i.Click+=(_,_)=>Command("scale:"+s);sizes.Items.Add(i);}
        menu.Items.Add(sizes);
        if(device=="pet"){
            Item("切换朗读",()=>app.Action("mute"));Item("切换免打扰",()=>app.Action("dnd"));
            Item("主动陪伴",()=>app.Center("active"));Item("记忆管理",()=>app.Center("memory"));Item("角色管理",()=>app.Center("role"));
        }
        Item("隐藏",()=>app.Action("hide",device));Item("关闭桌宠",()=>app.Action("close",device));
        if(device=="pet")Item("退出小肥鱼",app.Quit);
        menu.PlacementTarget=view;menu.IsOpen=true;
    }
    async Task Snapshot(){
        await Task.Delay(5000);
        if(closed||!IsVisible||!app.Probe)return;
        try{
            using(var output=File.Create(Path.Combine(app.Profile,"pet.png")))
                await view.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png, output);
            app.Log("snapshot "+await view.CoreWebView2.ExecuteScriptAsync("JSON.stringify([innerWidth,innerHeight,document.querySelector('#avatar').dataset.fishScene,devicePixelRatio])"));
        }catch(Exception e){app.Log(e.GetType().Name);}
    }
}

