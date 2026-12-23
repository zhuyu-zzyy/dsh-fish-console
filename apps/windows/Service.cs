using System;
using System.IO;
using System.Text;
using System.Text.Json;
using System.Threading.Tasks;
using System.Runtime.InteropServices;
using System.Diagnostics;
using System.Linq;

namespace Fish;

internal sealed partial class Shell
{
    [DllImport("kernel32",SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr attr,string? name);
    [DllImport("kernel32",SetLastError=true)] static extern bool SetInformationJobObject(IntPtr handle,int info,byte[] buf,uint size);
    [DllImport("kernel32",SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr handle,IntPtr process);
    [DllImport("kernel32")] static extern bool CloseHandle(IntPtr handle);
    void Attach(Process p){
        if(job!=IntPtr.Zero)CloseHandle(job);
        job=CreateJobObject(IntPtr.Zero,null);
        // JOBOBJECT_EXTENDED_LIMIT_INFORMATION layout for win-x64.
        byte[] limits=new byte[144];BitConverter.GetBytes(0x2000).CopyTo(limits,16);
        if(job==IntPtr.Zero||!SetInformationJobObject(job,9,limits,(uint)limits.Length)||!AssignProcessToJobObject(job,p.Handle)){
            p.StandardInput.Close();
            throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        }
    }
    void Write(object value){
        try{if(backend is {HasExited:false} p) p.StandardInput.WriteLine(JsonSerializer.Serialize(value));}
        catch(IOException){Log("service disconnected");}
    }
    async Task StartService(){
        if(backend!=null||quitting)return;
        bool reload=false;
        try{
            var info=new ProcessStartInfo(Path.Combine(Root,"Runtime","Python","python.exe")){
                UseShellExecute=false,CreateNoWindow=true,WorkingDirectory=Path.Combine(Root,"Core","backend"),
                RedirectStandardInput=true,RedirectStandardOutput=true,RedirectStandardError=true,
                StandardInputEncoding=new UTF8Encoding(false),StandardOutputEncoding=Encoding.UTF8,
                Arguments="-IB -X utf8 -m winapp.service"};
            foreach(string k in info.Environment.Keys.ToArray())
                if(!new[]{"SystemRoot","TEMP","TMP","USERPROFILE","LOCALAPPDATA","APPDATA","COMSPEC","WINDIR","SystemDrive","ProgramData","ProgramFiles","ProgramFiles(x86)","NUMBER_OF_PROCESSORS","PROCESSOR_ARCHITECTURE","USERNAME","USERDOMAIN"}.Contains(k,StringComparer.OrdinalIgnoreCase))info.Environment.Remove(k);
            info.Environment["PATH"]=Environment.SystemDirectory+";"+Path.Combine(Root,"Runtime","Python");
            info.Environment["FISH_NODE"]=Path.Combine(Root,"Runtime","Node","node.exe");
            status="正在准备本机数据库";tray.Text=Name+" · "+status;
            var child=new Process{StartInfo=info};
            child.ErrorDataReceived+=(_,e)=>{if(e.Data!=null&&System.Text.RegularExpressions.Regex.IsMatch(e.Data,@"^ERR [a-zA-Z0-9_ .:-]{1,250}$"))Log(e.Data);};
            child.Start();backend=child;
            Attach(child);
            child.BeginErrorReadLine();
            Write(new{op="start",mode});
            while(await child.StandardOutput.ReadLineAsync() is string line){
                if(quitting||line.Length>1048576)continue;
                var m=JsonSerializer.Deserialize<JsonElement>(line);
                string id=m.S("id")=="preview"?"preview":"pet";
                switch(m.S("op")){
                    case "ready":
                        address="http://127.0.0.1:"+m.N("port");native=m.S("native");ready=true;
                        status=m.B("local")?"本地模式":"服务就绪";tray.Text=Name+" · "+status;
                        Log("backend ready "+m.N("port"));Heartbeat();
                        if(m.B("show")) Action("show");
                        if(retrySection!=null){var s=retrySection;retrySection=null;Center(s);}
                        else if(!m.B("show"))Center("home");
                        break;
                    case "window": if(m.S("action") is "open" or "hide" or "close" or "recall" or "stopSpeech")Action(m.S("action"),id);break;
                    case "event":if(pets.TryGetValue(id,out var pet)&&pet.IsVisible)pet.Deliver(m.GetProperty("data"));break;
                    case "reload":reload=true;retrySection="home";break;
                    case "capture":Capture(m);break;
                    case "backup":Notice(Name,"备份已保存至数据目录的 Database 文件夹");break;
                    case "failure":Notice(Name,"操作未完成，请查看诊断日志");Log("operation failed");break;
                }
            }
            await child.WaitForExitAsync();
            Log("service exit "+child.ExitCode);
        }catch(Exception e){Failure("服务启动失败",e);}
        finally{
            ready=false;native=address="";
            center?.Close();
            foreach(var p in pets.Values.ToArray())p.Close();
            if(job!=IntPtr.Zero){CloseHandle(job);job=IntPtr.Zero;}
            backend?.Dispose();backend=null;
        }
        if(quitting)return;
        while(failures.Count>0&&DateTime.UtcNow-failures.Peek()>TimeSpan.FromMinutes(5))failures.Dequeue();
        if(!reload){
            if(failures.Count>=3){status="服务停止，请从托盘重启";tray.Text=Name+" · "+status;Notice(Name,status);return;}
            int delay=new[]{2,5,15}[failures.Count];
            failures.Enqueue(DateTime.UtcNow);await Task.Delay(delay*1000);
        }
        if(!quitting)_=StartService();
    }
    void Capture(JsonElement m){
        string? data=null;
        try{
            var r=new System.Drawing.Rectangle(m.N("x"),m.N("y"),m.N("width"),m.N("height"));
            if(mode!="QA"&&center?.IsActive==true&&!locked&&!suspended&&r.Width is >=32 and <=1600&&r.Height is >=32 and <=1200&&
              System.Windows.Forms.Screen.PrimaryScreen!.Bounds.Contains(r)&&
              System.Windows.MessageBox.Show(center,$"仅预览一次主屏区域 {r.X},{r.Y}，大小 {r.Width} × {r.Height}。图片外发需另行授权。","小肥鱼 · 本地预览",System.Windows.MessageBoxButton.YesNo)==System.Windows.MessageBoxResult.Yes){
                using var image=new System.Drawing.Bitmap(r.Width,r.Height);
                using(var graphics=System.Drawing.Graphics.FromImage(image)) graphics.CopyFromScreen(r.Location,System.Drawing.Point.Empty,r.Size);
                using var stream=new MemoryStream();
                image.Save(stream,System.Drawing.Imaging.ImageFormat.Png);
                if(stream.Length<4000000)data=Convert.ToBase64String(stream.ToArray());
            }
        }catch(Exception e){Log("capture "+e.GetType().Name);}
        Write(new{op="capture",id=m.S("id"),image=data});
    }
}

