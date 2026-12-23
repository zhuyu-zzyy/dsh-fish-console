using System;
using System.IO;
using System.Text;
using System.Text.Json;
using System.Windows;
using System.Security.Cryptography;
using Microsoft.Web.WebView2.Wpf;
using Microsoft.Web.WebView2.Core;

namespace Fish;

internal sealed partial class Shell
{
    Window? center;
    WebView2? panel;
    internal async void Center(string section){
        if(!ready){if(!Probe)retrySection=section;Notice(Name,status);return;}
        string origin=address;
        if(section is not ("home" or "system" or "chat" or "role" or "agent" or "memory" or "active" or "emotion" or "setup" or "pet" or "qq"))return;
        if(center!=null){
            center.WindowState=WindowState.Normal;center.Activate();
            if(section!="home")panel?.CoreWebView2?.Navigate(origin+"/mac?section="+section);
            return;
        }
        var view=panel=new WebView2();
        var w=center=new Window{Title="小肥鱼 · 控制中心",Width=Math.Min(1180,SystemParameters.WorkArea.Width*.92),
            Height=Math.Min(820,SystemParameters.WorkArea.Height*.91),MinHeight=450,MinWidth=650,
            WindowStartupLocation=WindowStartupLocation.CenterScreen,Content=view};
        w.Closed+=(_,_)=>{view.Dispose();center=null;panel=null;};
        w.Deactivated+=(_,_)=>{if(view.CoreWebView2!=null)_=view.ExecuteScriptAsync("window.dispatchEvent(new Event('blur'))");};
        w.Show();
        try{
            var env=await EnvironmentFor("center");
            if(center!=w)return;
            var options=env.CreateCoreWebView2ControllerOptions();
            options.IsInPrivateModeEnabled=true;
            await view.EnsureCoreWebView2Async(env,options);
            if(center!=w||!ready||address!=origin)return;
            var web=view.CoreWebView2;
            var url=origin+"/_app/open?section="+section;
            bool IsPage(string value)=>Uri.TryCreate(value,UriKind.Absolute,out var uri)&&uri.GetLeftPart(UriPartial.Authority)==origin&&uri.AbsolutePath=="/mac";
            bool initial=true;
            (string op,string nonce,string source,DateTime deadline)? pending=null;
            Restrict(web,u=>IsPage(u)||initial&&u==url);
            web.WebMessageReceived+=async (_,e)=>{
                if(!w.IsActive||!w.IsVisible||center!=w||e.Source!=web.Source||!IsPage(e.Source)||e.WebMessageAsJson.Length>256)return;
                try{
                    var message=JsonSerializer.Deserialize<JsonElement>(e.WebMessageAsJson);
                    if(message.S("bridge")=="permit" && pending is { } ticket){
                        pending=null;
                        if(ticket.deadline<DateTime.UtcNow||ticket.source!=web.Source||address!=origin||
                           message.S("nonce")!=ticket.nonce)return;
                        var expected=HMACSHA256.HashData(Encoding.UTF8.GetBytes(native),Encoding.UTF8.GetBytes(ticket.op+":"+ticket.nonce));
                        if(CryptographicOperations.FixedTimeEquals(expected,Convert.FromBase64String(message.S("signature")))) Action(ticket.op);
                        return;
                    }
                    string cmd=message.S("action");
                    if(message.S("bridge")!="fish"||cmd is not ("show" or "hide" or "recall" or "close" or "mute" or "dnd" or "login" or "logs" or "folder" or "diagnostics" or "backup" or "restore" or "restart"))return;
                    string nonce=Guid.NewGuid().ToString();
                    string body=JsonSerializer.Serialize(new{name=cmd,nonce});
                    pending=(cmd,nonce,web.Source,DateTime.UtcNow.AddSeconds(5));
                    await web.ExecuteScriptAsync("void browserFetch('/v1/mac/permit',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify("+body+")}).then(r=>r.ok?r.json():null).then(v=>{if(v)chrome.webview.postMessage({bridge:'permit',nonce:'"+nonce+"',signature:v.signature})})");
                }catch(Exception ex){Log("permit "+ex.GetType().Name);}
            };
            await web.AddScriptToExecuteOnDocumentCreatedAsync("if(window===top&&location.origin==='"+origin+"')window.fishWindows=true;");
            web.NavigationCompleted+=(_,e)=>{Log("center navigation "+e.IsSuccess+" "+e.WebErrorStatus);if(IsPage(web.Source))initial=false;};
            var request=env.CreateWebResourceRequest(url,"GET",null,"X-Fish-Native: "+native+"\r\n");
            web.NavigateWithWebResourceRequest(request);
        }catch(Exception e){if(w==center){w.Close();Failure("控制中心无法打开",e);}}
    }
}

