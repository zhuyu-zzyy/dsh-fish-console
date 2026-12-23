using System;
using System.IO;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Windows.Interop;
using System.Linq;
using System.Collections.Generic;
using System.Threading.Tasks;
using System.Windows;
using Microsoft.Web.WebView2.Core;

namespace Fish;

internal sealed partial class Shell
{
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(System.Drawing.Point point);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr handle,out uint processId);
    void CheckHitTargets(Pet pet){
        var path=Path.Combine(Profile,"board.pid");
        if(!File.Exists(path)||!uint.TryParse(File.ReadAllText(path),out var board))return;
        string Hit(double x,double y){
            var p=pet.PointToScreen(new Point(x,y));
            GetWindowThreadProcessId(WindowFromPoint(new System.Drawing.Point((int)p.X,(int)p.Y)),out var id);
            return id==Environment.ProcessId?"pet":id==board?"board":"other";
        }
        Log($"QA hit transparent={Hit(5,5)} center={Hit(pet.ActualWidth*.5,pet.ActualHeight*.55)}");
    }
    Dictionary<int,(double cpu,long bytes)> MeasureProcesses(){
        var ids=new HashSet<int>{Environment.ProcessId};
        if(backend!=null)ids.Add(backend.Id);
        foreach(var env in browsers.Values.Where(e=>e.IsCompletedSuccessfully))
            foreach(var info in env.Result.GetProcessInfos())ids.Add(info.ProcessId);
        var data=new Dictionary<int,(double,long)>();
        foreach(var id in ids){
            try{
                using var p=Process.GetProcessById(id);
                data[id]=(p.TotalProcessorTime.TotalSeconds,p.WorkingSet64);
            }catch(ArgumentException){}catch(InvalidOperationException){}catch(System.ComponentModel.Win32Exception){}
        }
        return data;
    }
    async Task Sample(string state,int ms){
        var before=MeasureProcesses();
        var elapsed=Stopwatch.StartNew();
        await Task.Delay(ms);
        var after=MeasureProcesses();
        double cpu=after.Keys.Intersect(before.Keys).Sum(k=>after[k].cpu-before[k].cpu);
        Log(FormattableString.Invariant($"QA metrics {state} seconds={elapsed.Elapsed.TotalSeconds:F2} cpuPct={cpu*100/elapsed.Elapsed.TotalSeconds/Environment.ProcessorCount:F2} rssMiB={after.Values.Sum(p=>p.bytes)/1048576d:F1} processes={after.Count}"));
    }
    static void RunBoard(){
        var application=new Application();
        var area=SystemParameters.WorkArea;
        var button=new System.Windows.Controls.Button{Background=System.Windows.Media.Brushes.AliceBlue,FontSize=18,
            VerticalContentAlignment=VerticalAlignment.Top,Padding=new Thickness(10),Content="透明区域测试 · 下层收到 0 次点击"};
        var board=new Window{Title="小肥鱼 · 下层点击测试",Width=470,Height=440,Content=button,WindowStyle=WindowStyle.None,
            ResizeMode=ResizeMode.NoResize,Left=area.Left+(area.Width-470)/2,Top=area.Top+(area.Height-440)/2};
        var path=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"FishCompanion","Windows-QA","clicks.txt");
        int n=0;
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllText(Path.Combine(Path.GetDirectoryName(path)!,"board.pid"),Environment.ProcessId.ToString());
        File.WriteAllText(path,"0");
        button.Click+=(_,_)=>{button.Content="透明区域测试 · 下层收到 "+(++n)+" 次点击";File.WriteAllText(path,n.ToString());};
        board.Loaded+=async (_,_)=>{await Task.Delay(170000);board.Close();};
        application.Run(board);
    }
    async Task VerifyDesktop(){
        var watch=Stopwatch.StartNew();
        try{
            for(int i=0;i<240&&!ready;i++)await Task.Delay(500);
            if(!ready){Log("QA backend timeout");return;}
            Log("QA startup ms "+watch.ElapsedMilliseconds);
            Action("recall");
            await Task.Delay(7500);
            var pet=pets["pet"];
            if(InteractiveTest){
                pet.Fit(true);
                await Task.Delay(1000);
                CheckHitTargets(pet);
                for(int n=0;n<75&&!quitting;n++){
                    await Task.Delay(2000);
                    if(n%10==0)await pet.Inspect("interactive");
                }
                return;
            }
            if(Environment.GetCommandLineArgs().Contains("--fault")){
                var previous=backend!;
                int old=previous.Id;
                Log("QA fault begin");
                previous.Kill();
                for(int n=0;n<120;n++){
                    await Task.Delay(500);
                    if(ready&&backend!=null&&backend.Id!=old){
                        await Task.Delay(5000);
                        await pets["pet"].Inspect("recovery");
                        Log("QA fault recovered");
                        return;
                    }
                }
                throw new TimeoutException();
            }
            await Sample("idle",6000);
            foreach(string s in new[]{"main","swing","eat_rice","sleep","main"}){
                pet.Command("scene:"+s);await Task.Delay(3200);await pet.Inspect(s);
            }
            pet.Command("chat");await Task.Delay(1200);await pet.Inspect("chat");
            await Sample("chat",5000);
            pet.Command("collapse");Action("hide");await Task.Delay(2200);
            await Sample("hidden",5000);Action("show");
            await Task.Delay(2500);await pet.Inspect("resumed");
            Action("close");await Task.Delay(1000);Action("recall");
            await Task.Delay(2400); Center("home");
            await Task.Delay(5000);
            var web=panel!.CoreWebView2;
            foreach(string s in new[]{"home","chat","role","pet","active","emotion","memory","agent","qq","system","setup"}){
                if(s!="home")web.Navigate(address+"/mac?section="+s);
                await Task.Delay(1500);
                Log("QA page "+s+" "+await web.ExecuteScriptAsync("[document.body.dataset.macSection,document.querySelector('.macBody')?.hidden,document.querySelector('#macNotice')?.hidden]"));
                if(s is "home" or "system" or "setup"){
                    using var output=File.Create(Path.Combine(Profile,"center-"+s+".png"));
                    await web.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png,output);
                }
            }
            Action("backup");await Task.Delay(3200);
            Log("QA end");
        }catch(Exception e){Log("QA error "+e.GetType().Name+" "+e.TargetSite?.Name);}
        finally{Quit();}
    }
}

