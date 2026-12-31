// AppShell.cs — CodeVision Studio 原生应用外壳
//
// 目标：做出「电脑应用程序该有的样子」
//   · 自有窗口（Win32 窗体 + 自有图标 + 任务栏独立图标），不是浏览器标签页、也不是 Edge --app
//   · 内嵌 WebView2 渲染界面，没有地址栏、没有标签页、没有浏览器外壳
//   · 自己拉起 / 自己关闭后台服务（cvs-server.exe），端口每次随机挑空闲口，界面上永不外露
//
// 编译：shell\构建外壳.ps1（csc + WebView2 net462 SDK，见 shell\vendor）
// 说明：C# 5 语法（v4.0.30319 的 csc），不要用字符串插值 / ?. / nameof

using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace CodeVision
{
    internal static class Cfg
    {
        public const string Host = "127.0.0.27";
        public const string AppName = "CodeVision Studio";
        public const string MutexName = "Local\\CodeVisionStudio.App";

        public static string LocalDir()
        {
            string p = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "CodeVision");
            try { if (!Directory.Exists(p)) Directory.CreateDirectory(p); } catch { }
            return p;
        }

        public static string LogFile()
        {
            string d = Path.Combine(LocalDir(), "logs");
            try { if (!Directory.Exists(d)) Directory.CreateDirectory(d); } catch { }
            return Path.Combine(d, "app-" + DateTime.Now.ToString("yyyyMMdd") + ".log");
        }

        public static void Log(string msg)
        {
            try
            {
                string line = DateTime.Now.ToString("HH:mm:ss.fff") + "  " + msg + "\r\n";
                File.AppendAllText(LogFile(), line, Encoding.UTF8);
            }
            catch { }
        }

        public static string Version()
        {
            try
            {
                string f = Path.Combine(Path.GetDirectoryName(Application.ExecutablePath), "version.txt");
                if (File.Exists(f)) return File.ReadAllText(f).Trim();
            }
            catch { }
            return "";
        }

        public static string Tail(string path, int lines)
        {
            try
            {
                if (!File.Exists(path)) return "(无日志)";
                string[] all = File.ReadAllLines(path, Encoding.UTF8);
                int from = Math.Max(0, all.Length - lines);
                StringBuilder sb = new StringBuilder();
                for (int i = from; i < all.Length; i++) sb.AppendLine(all[i]);
                return sb.ToString();
            }
            catch (Exception ex) { return "(读日志失败：" + ex.Message + ")"; }
        }
    }

    internal sealed class ServerGate
    {
        private readonly Process proc;
        public ServerGate(Process p) { proc = p; }

        public void Stop()
        {
            try
            {
                if (proc == null || proc.HasExited) return;
                Cfg.Log("停止后台服务 pid=" + proc.Id);
                try
                {
                    ProcessStartInfo psi = new ProcessStartInfo("taskkill", "/PID " + proc.Id + " /T /F");
                    psi.CreateNoWindow = true;
                    psi.UseShellExecute = false;
                    psi.RedirectStandardOutput = true;
                    psi.RedirectStandardError = true;
                    Process.Start(psi).WaitForExit(4000);
                }
                catch { try { proc.Kill(); } catch { } }
            }
            catch { }
        }
    }

    internal static class BrowserFallback
    {
        public static bool Open(string url)
        {
            string[] cands = new string[]
            {
                Path.Combine(Environment.GetEnvironmentVariable("ProgramFiles(x86)") ?? "", "Microsoft", "Edge", "Application", "msedge.exe"),
                Path.Combine(Environment.GetEnvironmentVariable("ProgramFiles") ?? "", "Microsoft", "Edge", "Application", "msedge.exe"),
                Path.Combine(Environment.GetEnvironmentVariable("ProgramFiles") ?? "", "Google", "Chrome", "Application", "chrome.exe"),
            };
            string profile = Path.Combine(Cfg.LocalDir(), "ui-profile");
            try { if (!Directory.Exists(profile)) Directory.CreateDirectory(profile); } catch { }
            foreach (string exe in cands)
            {
                if (string.IsNullOrEmpty(exe) || !File.Exists(exe)) continue;
                try
                {
                    string args = "--app=" + url + " --user-data-dir=" + profile + " --window-size=1360,900 --no-first-run --no-default-browser-check";
                    ProcessStartInfo psi = new ProcessStartInfo(exe, args);
                    psi.UseShellExecute = false;
                    Process.Start(psi);
                    return true;
                }
                catch { }
            }
            try { Process.Start(url); return true; } catch { }
            return false;
        }
    }

    internal static class PrivateCfg
    {
        /// 本机私有接入配置（不进源码仓库、不打进安装包）：
        ///   %LOCALAPPDATA%\CodeVision\gateway.json
        ///   { "base": "http://127.0.0.1:xxxx", "gateway": "http://127.0.0.1:xxxx", "keyFile": "…", "line": "…", "key": "…" }
        /// 外壳只把它翻译成进程环境变量，界面上永远不显示这些地址与端口。
        public static void Apply(ProcessStartInfo psi)
        {
            try
            {
                string f = Path.Combine(Cfg.LocalDir(), "gateway.json");
                if (!File.Exists(f)) return;
                string json = File.ReadAllText(f, Encoding.UTF8);
                Set(psi, json, "line", "CVS_AI_LINE");
                Set(psi, json, "base", "CVS_TY_BASE");
                Set(psi, json, "gateway", "CVS_TY_GATEWAY");
                Set(psi, json, "keyFile", "CVS_TY_KEY_FILE");
                if (JsonStr(json, "key").Length > 0) psi.EnvironmentVariables["CVS_TY_API_KEY"] = JsonStr(json, "key");
                if (JsonStr(json, "model").Length > 0) psi.EnvironmentVariables["CVS_TY_MODEL"] = JsonStr(json, "model");
                Cfg.Log("已加载本机接入配置 gateway.json");
            }
            catch (Exception ex) { Cfg.Log("读 gateway.json 失败：" + ex.Message); }
        }

        private static void Set(ProcessStartInfo psi, string json, string key, string env)
        {
            string v = JsonStr(json, key);
            if (v.Length > 0) psi.EnvironmentVariables[env] = v;
        }

        private static string JsonStr(string json, string key)
        {
            System.Text.RegularExpressions.Match m = System.Text.RegularExpressions.Regex.Match(
                json, "\"" + key + "\"\\s*:\\s*\"((?:[^\"\\\\]|\\\\.)*)\"");
            if (!m.Success) return "";
            return m.Groups[1].Value.Replace("\\\\", "\\");
        }
    }

    internal static class Ports
    {
        public static bool Free(int port)
        {
            TcpListener l = null;
            try
            {
                l = new TcpListener(IPAddress.Parse(Cfg.Host), port);
                l.Start();
                return true;
            }
            catch { return false; }
            finally { try { if (l != null) l.Stop(); } catch { } }
        }

        public static bool Open(int port)
        {
            TcpClient c = null;
            try
            {
                c = new TcpClient();
                c.Connect(IPAddress.Parse(Cfg.Host), port);
                return true;
            }
            catch { return false; }
            finally { try { if (c != null) c.Close(); } catch { } }
        }

        /// 优先用 preferred，占了就随机挑一个空闲口（用户永远看不到这个数字）
        public static int Pick(int preferred)
        {
            if (preferred > 0 && Free(preferred)) return preferred;
            for (int i = 0; i < 20; i++)
            {
                TcpListener l = null;
                try
                {
                    l = new TcpListener(IPAddress.Parse(Cfg.Host), 0);
                    l.Start();
                    return ((IPEndPoint)l.LocalEndpoint).Port;
                }
                catch { }
                finally { try { if (l != null) l.Stop(); } catch { } }
            }
            return -1;
        }
    }

    internal static class Program
    {
        public static bool KeepServerOnExit = false;
        private static Mutex mutex;

        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hWnd);
        [DllImport("user32.dll")]
        private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetWindowText(IntPtr hWnd, StringBuilder s, int max);
        [DllImport("user32.dll")]
        private static extern bool IsWindowVisible(IntPtr hWnd);

        private delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);

        private static string ArgValue(string[] args, string name)
        {
            foreach (string a in args)
                if (a.StartsWith(name + "=", StringComparison.OrdinalIgnoreCase))
                    return a.Substring(name.Length + 1);
            return null;
        }

        private static bool HasFlag(string[] args, string name)
        {
            foreach (string a in args)
                if (string.Equals(a, name, StringComparison.OrdinalIgnoreCase)) return true;
            return false;
        }

        /* 位置参数：CodeVisionStudio.exe "D:\proj" 就直接打开这个项目。
           命令行、快捷方式、资源管理器地址栏、别的智能体 spawn，都是同一个入口。 */
        private static string PositionalPath(string[] args)
        {
            foreach (string a in args)
            {
                if (a == null || a.Length == 0) continue;
                if (a.StartsWith("--") || a.StartsWith("-")) continue;   // 开关参数
                return a;
            }
            return null;
        }

        /* 运行实例登记：让"第二个进程"知道已经开着的那一份在哪个端口上，
           这样再点一次图标/再执行一次命令就不是"再开一个窗口"，而是把项目送到已开窗口。 */
        private static string RunFile()
        {
            return Path.Combine(Cfg.LocalDir(), "run.json");
        }

        private static int JsonInt(string json, string key)
        {
            try
            {
                string pat = "\"" + key + "\"";
                int i = json.IndexOf(pat, StringComparison.Ordinal);
                if (i < 0) return 0;
                int c = json.IndexOf(':', i + pat.Length);
                if (c < 0) return 0;
                int j = c + 1;
                while (j < json.Length && (json[j] == ' ' || json[j] == '\t')) j++;
                int start = j;
                while (j < json.Length && (char.IsDigit(json[j]) || json[j] == '-')) j++;
                if (j == start) return 0;
                return Convert.ToInt32(json.Substring(start, j - start));
            }
            catch { return 0; }
        }

        private static void WriteRunInfo(int pid, int port, string dir)
        {
            try
            {
                string json = "{\"pid\":" + pid + ",\"port\":" + port + ",\"dir\":\"" + dir.Replace("\\", "\\\\") + "\",\"version\":\"" + Cfg.Version() + "\"}";
                File.WriteAllText(RunFile(), json, new UTF8Encoding(false));
            }
            catch { }
        }

        private static void ClearRunInfo()
        {
            try
            {
                string f = RunFile();
                if (!File.Exists(f)) return;
                string t = File.ReadAllText(f, Encoding.UTF8);
                if (JsonInt(t, "pid") == Process.GetCurrentProcess().Id) File.Delete(f);
            }
            catch { }
        }

        private static string PostJson(int port, string apiPath, string json, int timeoutMs)
        {
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create("http://" + Cfg.Host + ":" + port + apiPath);
                req.Method = "POST";
                req.ContentType = "application/json; charset=utf-8";
                req.Timeout = timeoutMs;
                req.ReadWriteTimeout = timeoutMs;
                req.Proxy = null;
                byte[] data = Encoding.UTF8.GetBytes(json);
                req.ContentLength = data.Length;
                using (Stream s = req.GetRequestStream()) s.Write(data, 0, data.Length);
                using (HttpWebResponse r = (HttpWebResponse)req.GetResponse())
                using (StreamReader sr = new StreamReader(r.GetResponseStream(), Encoding.UTF8))
                    return sr.ReadToEnd();
            }
            catch (Exception ex) { Cfg.Log("POST " + apiPath + " 失败：" + ex.Message); return null; }
        }

        /* 把项目"交给"已经在跑的那一份窗口打开。成功返回 true。 */
        private static bool ForwardOpen(string target)
        {
            try
            {
                string f = RunFile();
                if (!File.Exists(f)) return false;
                string t = File.ReadAllText(f, Encoding.UTF8);
                int pid = JsonInt(t, "pid");
                int port = JsonInt(t, "port");
                if (pid <= 0 || port <= 0) return false;
                Process running;
                try { running = Process.GetProcessById(pid); }
                catch { return false; }
                if (running == null) return false;
                if (target == null)
                {
                    // 没有项目要给：只要把窗口举到前面就行
                    return true;
                }
                string body = "{\"root\":\"" + target.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"}";
                string r = PostJson(port, "/api/projects/open", body, 8000);
                if (r != null && r.IndexOf("\"root\"", StringComparison.Ordinal) >= 0)
                {
                    Cfg.Log("已把项目交给运行中的窗口 port=" + port + " root=" + target);
                    return true;
                }
                return false;
            }
            catch { return false; }
        }

        private static void ActivateExisting()
        {
            IntPtr found = IntPtr.Zero;
            EnumWindows(delegate(IntPtr h, IntPtr l)
            {
                if (!IsWindowVisible(h)) return true;
                StringBuilder sb = new StringBuilder(512);
                GetWindowText(h, sb, 512);
                string t = sb.ToString();
                if (t.StartsWith(Cfg.AppName, StringComparison.OrdinalIgnoreCase))
                {
                    found = h;
                    return false;
                }
                return true;
            }, IntPtr.Zero);
            if (found != IntPtr.Zero)
            {
                ShowWindow(found, 9);
                SetForegroundWindow(found);
            }
        }

        [STAThread]
        private static int Main(string[] args)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            bool check = HasFlag(args, "--check");
            int want = 0;
            string ps = ArgValue(args, "--port");
            if (ps != null) { try { want = Convert.ToInt32(ps); } catch { } }

            // 要打开的项目：--open=<path> 优先，其次第一个非开关参数
            string openPath = ArgValue(args, "--open");
            if (openPath == null) openPath = PositionalPath(args);
            if (openPath != null)
            {
                try
                {
                    openPath = Path.GetFullPath(openPath);
                    if (File.Exists(openPath)) openPath = Path.GetDirectoryName(openPath);   // 给的是文件就用它所在目录
                    if (!Directory.Exists(openPath)) { Cfg.Log("命令行给的项目不存在：" + openPath); openPath = null; }
                }
                catch { openPath = null; }
            }

            bool created = true;
            mutex = new Mutex(true, Cfg.MutexName, out created);
            if (!created && !check)
            {
                // 已经有一份在跑：把项目送过去，不新开窗口
                bool forwarded = ForwardOpen(openPath);
                ActivateExisting();
                if (!forwarded && openPath != null) Cfg.Log("转发项目失败（运行中实例无响应），已只把窗口举到前面");
                return 0;
            }

            string dir = Path.GetDirectoryName(Application.ExecutablePath);
            string serverExe = Path.Combine(dir, "cvs-server.exe");
            if (!File.Exists(serverExe))
            {
                MessageBox.Show("缺少后台程序 cvs-server.exe。\n请把整个 CodeVision Studio 目录一起复制，或重新安装。",
                    Cfg.AppName, MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 2;
            }
            string webDir = Path.Combine(dir, "public");
            if (!Directory.Exists(webDir))
            {
                MessageBox.Show("缺少界面目录 public\\。\n请把整个 CodeVision Studio 目录一起复制，或重新安装。",
                    Cfg.AppName, MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 2;
            }

            int port = Ports.Pick(want);
            if (port <= 0)
            {
                MessageBox.Show("找不到可用端口，可能本机安全软件拦截。", Cfg.AppName, MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 4;
            }

            ProcessStartInfo psi2 = new ProcessStartInfo(serverExe, "--no-open --no-pause --port=" + port);
            psi2.WorkingDirectory = dir;
            psi2.UseShellExecute = false;
            psi2.CreateNoWindow = true;
            psi2.RedirectStandardOutput = true;
            psi2.RedirectStandardError = true;
            psi2.EnvironmentVariables["CVS_PORT"] = port.ToString();
            psi2.EnvironmentVariables["CVS_HOST"] = Cfg.Host;
            psi2.EnvironmentVariables["CVS_SHELL"] = "1";
            PrivateCfg.Apply(psi2);

            Process proc;
            try { proc = Process.Start(psi2); }
            catch (Exception ex)
            {
                MessageBox.Show("后台服务启动失败：" + ex.Message, Cfg.AppName, MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 3;
            }
            Cfg.Log("后台服务启动 pid=" + proc.Id + " port=" + port + " dir=" + dir);

            StringBuilder early = new StringBuilder();
            proc.OutputDataReceived += delegate(object s, DataReceivedEventArgs e) { if (e.Data != null) Cfg.Log("[server] " + e.Data); };
            proc.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e) { if (e.Data != null) Cfg.Log("[server:err] " + e.Data); };
            proc.BeginOutputReadLine();
            proc.BeginErrorReadLine();

            bool ready = false;
            for (int i = 0; i < 260; i++)
            {
                if (proc.HasExited) break;
                if (Ports.Open(port)) { ready = true; break; }
                Thread.Sleep(120);
            }

            ServerGate gate = new ServerGate(proc);

            if (!ready)
            {
                gate.Stop();
                string tail = Cfg.Tail(Cfg.LogFile(), 20);
                MessageBox.Show("后台服务没有起来（" + (proc.HasExited ? "进程已退出" : "等待超时") + "）。\n\n日志：" + Cfg.LogFile() + "\n" + tail,
                    Cfg.AppName, MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 5;
            }
            Cfg.Log("后台服务就绪 port=" + port);
            WriteRunInfo(proc.Id, port, dir);

            // 命令行点名了项目：直接打开它（用和其它入口同一个接口，不另开通道）
            if (openPath != null)
            {
                string body = "{\"root\":\"" + openPath.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"}";
                string r = PostJson(port, "/api/projects/open", body, 15000);
                Cfg.Log("启动即打开项目 root=" + openPath + " => " + (r == null ? "(失败)" : r.Trim()));
            }

            if (check)
            {
                gate.Stop();
                return 0;
            }

            string url = "http://" + Cfg.Host + ":" + port + "/index.html";
            try
            {
                Application.Run(new MainForm(url));
            }
            finally
            {
                if (!KeepServerOnExit) gate.Stop();
                ClearRunInfo();
            }
            return 0;
        }
    }

    /* ---------------- 唤醒外部智能体（2.6.21）----------------
       为什么放在外壳：node 服务没有窗口焦点、剪贴板、启动 GUI 程序的能力。
       服务侧只写两个纯文本文件（wake.txt / wake.prompt.txt），外壳这里轮询执行，
       结果回写 wake.result.txt。不开新端口、不引 IPC 库，出问题也能看文件查。
       关键防御：粘贴前必须校验「前台窗口属于目标进程」，否则只放剪贴板不按键，
       避免指令被打进别的窗口（元宝那种 100x100 幽灵窗就踩过）。 */
    internal static class AgentWake
    {
        [DllImport("user32.dll")] private static extern bool EnumWindows(EnumProc cb, IntPtr l);
        [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr h);
        [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr h);
        [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr h, int c);
        [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr h);
        [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr h, out RECT r);
        [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
        [DllImport("user32.dll")] private static extern bool SetCursorPos(int x, int y);
        [DllImport("user32.dll")] private static extern void mouse_event(uint f, uint dx, uint dy, int d, IntPtr e);
        private delegate bool EnumProc(IntPtr h, IntPtr l);
        private struct RECT { public int L, T, R, B; }

        private static long lastId = -1;

        private static string Dir() { return Cfg.LocalDir(); }
        private static string WakePath() { return Path.Combine(Dir(), "wake.txt"); }
        private static string PromptPath() { return Path.Combine(Dir(), "wake.prompt.txt"); }
        private static string ResultPath() { return Path.Combine(Dir(), "wake.result.txt"); }

        public static void Poll()
        {
            string f = WakePath();
            if (!File.Exists(f)) return;
            string txt;
            try { txt = File.ReadAllText(f, Encoding.UTF8); }
            catch { return; }

            string idS = "", target = "", exe = "";
            bool paste = false;
            double cx = 0.55, cy = 0.86;
            foreach (string line in txt.Replace("\r", "").Split('\n'))
            {
                int i = line.IndexOf('=');
                if (i <= 0) continue;
                string k = line.Substring(0, i).Trim();
                string v = line.Substring(i + 1).Trim();
                if (k == "id") idS = v;
                else if (k == "target") target = v;
                else if (k == "exe") exe = v;
                else if (k == "paste") paste = v == "1";
                else if (k == "clickx") { try { cx = double.Parse(v, System.Globalization.CultureInfo.InvariantCulture); } catch { } }
                else if (k == "clicky") { try { cy = double.Parse(v, System.Globalization.CultureInfo.InvariantCulture); } catch { } }
            }
            long id = 0;
            try { id = long.Parse(idS); } catch { }
            if (id <= 0 || id == lastId) return;
            lastId = id;

            string why;
            bool ok = Run(target, exe, paste, cx, cy, out why);
            try
            {
                File.WriteAllText(ResultPath(),
                    "id=" + id + "\nok=" + (ok ? "1" : "0") + "\nwhy=" + why + "\nat=" + DateTime.Now.Ticks,
                    new UTF8Encoding(false));
                File.Delete(f);
                Cfg.Log("唤醒 [" + target + "] " + (ok ? "成功" : "失败") + "：" + why);
            }
            catch { }
        }

        private static Process FindRunning(string exe)
        {
            string name = Path.GetFileNameWithoutExtension(exe);
            foreach (Process p in Process.GetProcessesByName(name))
            {
                try
                {
                    string path = p.MainModule.FileName;
                    if (string.Equals(path, exe, StringComparison.OrdinalIgnoreCase)) return p;
                }
                catch { return p; }   // 拿不到路径（权限）时按名字认
            }
            return null;
        }

        private static IntPtr WaitWindow(int pid, int timeoutMs)
        {
            IntPtr best = IntPtr.Zero;
            int bestArea = 0;
            int waited = 0;
            while (waited < timeoutMs)
            {
                best = IntPtr.Zero; bestArea = 0;
                EnumWindows(delegate(IntPtr h, IntPtr l)
                {
                    uint wpid = 0;
                    GetWindowThreadProcessId(h, out wpid);
                    if ((int)wpid != pid || !IsWindowVisible(h)) return true;
                    RECT r;
                    if (!GetWindowRect(h, out r)) return true;
                    int area = (r.R - r.L) * (r.B - r.T);
                    if (area > bestArea) { bestArea = area; best = h; }
                    return true;
                }, IntPtr.Zero);
                if (best != IntPtr.Zero) return best;
                Thread.Sleep(250);
                waited += 250;
            }
            return best;
        }

        private static bool Run(string target, string exe, bool paste, double cx, double cy, out string why)
        {
            why = "";
            try
            {
                Process p = FindRunning(exe);
                bool started = false;
                if (p == null)
                {
                    if (!File.Exists(exe)) { why = "程序不存在：" + exe; return false; }
                    ProcessStartInfo psi = new ProcessStartInfo(exe);
                    psi.UseShellExecute = true;
                    psi.WorkingDirectory = Path.GetDirectoryName(exe);
                    p = Process.Start(psi);
                    started = true;
                    if (p == null) { why = "启动失败"; return false; }
                }
                IntPtr h = WaitWindow(p.Id, started ? 9000 : 1500);
                if (h == IntPtr.Zero) { why = "找不到可见窗口（进程在跑但没有窗口）"; return false; }
                ShowWindow(h, 9);
                SetForegroundWindow(h);
                Thread.Sleep(600);

                if (!paste)
                {
                    why = started ? "已启动（未粘贴）" : "已举到前台（未粘贴）";
                    return true;
                }

                // 先把光标点到"输入框大概的位置"（各客户端布局不同，按窗口比例点，见 agent.json 的 click）
                RECT wr;
                if (GetWindowRect(h, out wr))
                {
                    int w = wr.R - wr.L, hh = wr.B - wr.T;
                    if (w > 200 && hh > 200)
                    {
                        SetCursorPos(wr.L + (int)(w * cx), wr.T + (int)(hh * cy));
                        Thread.Sleep(200);
                        mouse_event(0x0002, 0, 0, 0, IntPtr.Zero);
                        mouse_event(0x0004, 0, 0, 0, IntPtr.Zero);
                        Thread.Sleep(300);
                    }
                }

                if (!File.Exists(PromptPath())) { why = "缺少指令文本 wake.prompt.txt"; return false; }
                string prompt = File.ReadAllText(PromptPath(), Encoding.UTF8);
                Clipboard.SetText(prompt);
                Thread.Sleep(400);

                IntPtr fg = GetForegroundWindow();
                uint fgPid = 0;
                GetWindowThreadProcessId(fg, out fgPid);
                if ((int)fgPid != p.Id)
                {
                    why = "焦点不在目标窗口（前台 pid=" + fgPid + "，目标 pid=" + p.Id + "），已只放剪贴板";
                    return false;
                }

                SendKeys.SendWait("^v");
                Thread.Sleep(300);
                why = "已粘贴到输入框（未回车发送）";
                return true;
            }
            catch (Exception ex) { why = ex.Message; return false; }
        }
    }

    internal sealed class MainForm : Form
    {
        private readonly string url;
        private CoreWebView2Environment env;
        private WebView2 web;
        private bool closingByFallback = false;
        private DropHint hint;
        private Panel dropBar;
        private Label dropBarText;
        private Color dropBarIdle = Color.FromArgb(26, 31, 44);
        private Color dropBarHot = Color.FromArgb(32, 74, 140);
        private bool dropBarOn = false;

        // 整窗拖放：把 WebView2 子窗（Chrome Legacy Window）的 OLE 拖放目标接管过来。
        // 原因是 OLE 只看「光标下那个窗口」有没有注册拖放目标，从不往上找父窗；
        // Chromium 自己在那个子窗上注册了目标并拒绝外部拖放，不接管就永远只能拖到顶部那条。
        private IntPtr dropChild = IntPtr.Zero;
        private ChildDropTarget dropTarget;
        private System.Collections.Generic.Dictionary<IntPtr, bool> dropHooked = new System.Collections.Generic.Dictionary<IntPtr, bool>();
        private System.Windows.Forms.Timer dropWatch;
        private System.Windows.Forms.Timer wakeWatch;

        public MainForm(string url)
        {
            this.url = url;
            string v = Cfg.Version();
            Text = v.Length > 0 ? Cfg.AppName + " " + v : Cfg.AppName;
            StartPosition = FormStartPosition.CenterScreen;
            ClientSize = new Size(1360, 900);
            MinimumSize = new Size(900, 600);
            BackColor = Color.FromArgb(16, 18, 22);
            try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }

            web = new WebView2();
            web.Dock = DockStyle.Fill;
            web.DefaultBackgroundColor = Color.FromArgb(16, 18, 22);
            Controls.Add(web);

            // 顶部原生拖放条：内嵌页面的拖放拿不到绝对路径（WebView2 会自己吃掉系统拖放），
            // 所以留出一条真正属于外壳的窗口来接 CF_HDROP —— 拖到这个条上就是拿到全路径。
            dropBar = new Panel();
            dropBar.Dock = DockStyle.Top;
            dropBar.Height = 30;
            dropBar.BackColor = dropBarIdle;
            dropBar.AllowDrop = true;
            dropBarText = new Label();
            dropBarText.Dock = DockStyle.Fill;
            dropBarText.TextAlign = ContentAlignment.MiddleLeft;
            dropBarText.Padding = new Padding(12, 0, 10, 0);
            dropBarText.BackColor = dropBarIdle;
            dropBarText.ForeColor = Color.FromArgb(146, 168, 200);
            dropBarText.Text = "把项目文件夹拖到这里 → 直接打开（也保留「打开文件夹」与「＋ 项目」）";
            try { dropBarText.Font = new Font("Microsoft YaHei UI", 9f, FontStyle.Regular); }
            catch { }
            dropBar.Controls.Add(dropBarText);
            Controls.Add(dropBar);

            LoadGeometry();
            Shown += OnShown;
            FormClosing += OnFormClosing;

            // 拖项目文件夹进来：系统拖放由外壳自己接（WebView2 侧在 OnShown 里关掉），
            // 因为浏览器内核拿不到拖入文件夹的绝对路径，只有 WinForms 的 CF_HDROP 才有。
            // 注意：OLE 拖放只看「光标下那个窗口」有没有注册拖放目标，不会往上找父窗，
            // 所以拖放条上的标签也必须各自挂上（实测只挂 Panel 时不接收）。
            AllowDrop = true;
            HookDrop(this);
            HookDrop(dropBar);
            HookDrop(dropBarText);

            // OLE 拖放要在 STA 线程上初始化过（WinForms 通常已经做过，这里显式保一次）
            try { Application.OleRequired(); } catch { }

            // 唤醒外部智能体：服务侧写 wake.txt，这里 1.2 秒轮询一次执行（不新开端口）
            wakeWatch = new System.Windows.Forms.Timer();
            wakeWatch.Interval = 1200;
            wakeWatch.Tick += delegate { try { AgentWake.Poll(); } catch { } };
            wakeWatch.Start();
        }

        private void HookDrop(Control c)
        {
            c.AllowDrop = true;
            c.DragEnter += OnDragEnter;
            c.DragOver += OnDragOver;
            c.DragLeave += OnDragLeave;
            c.DragDrop += OnDragDrop;
        }

        private void SetDropBarHot(bool hot, string text)
        {
            dropBarOn = hot;
            try
            {
                dropBar.BackColor = hot ? dropBarHot : dropBarIdle;
                dropBarText.BackColor = hot ? dropBarHot : dropBarIdle;
                dropBarText.ForeColor = hot ? Color.White : Color.FromArgb(146, 168, 200);
                if (text != null) dropBarText.Text = text;
                else if (!hot) dropBarText.Text = "把项目文件夹拖到这里 → 直接打开（也保留「打开文件夹」与「＋ 项目」）";
            }
            catch { }
        }

        /* ---------------- 拖放：文件夹直接进来就是一个项目 ---------------- */

        private static string[] DroppedPaths(DragEventArgs e)
        {
            try
            {
                if (!e.Data.GetDataPresent(DataFormats.FileDrop)) return null;
                return (string[])e.Data.GetData(DataFormats.FileDrop);
            }
            catch { return null; }
        }

        /// 拖进来的可能是文件夹，也可能是一个文件（比如 package.json）：文件就取它所在的目录
        private static string[] ToProjectDirs(string[] paths)
        {
            if (paths == null || paths.Length == 0) return new string[0];
            System.Collections.Generic.List<string> dirs = new System.Collections.Generic.List<string>();
            foreach (string p in paths)
            {
                try
                {
                    string d = null;
                    if (Directory.Exists(p)) d = p;
                    else if (File.Exists(p)) d = Path.GetDirectoryName(p);
                    if (string.IsNullOrEmpty(d)) continue;
                    d = d.TrimEnd('\\', '/');
                    bool dup = false;
                    foreach (string x in dirs) if (string.Equals(x, d, StringComparison.OrdinalIgnoreCase)) { dup = true; break; }
                    if (!dup) dirs.Add(d);
                }
                catch { }
            }
            return dirs.ToArray();
        }

        private static string DropLabel(string[] dirs)
        {
            if (dirs.Length == 1) return "松手打开项目：" + Path.GetFileName(dirs[0]);
            StringBuilder sb = new StringBuilder();
            sb.Append("松手打开 ").Append(dirs.Length).Append(" 个项目：");
            for (int i = 0; i < dirs.Length && i < 3; i++)
            {
                if (i > 0) sb.Append(" / ");
                sb.Append(Path.GetFileName(dirs[i]));
            }
            if (dirs.Length > 3) sb.Append(" …");
            return sb.ToString();
        }

        private void OnDragEnter(object s, DragEventArgs e)
        {
            string[] dirs = ToProjectDirs(DroppedPaths(e));
            if (dirs.Length == 0) { e.Effect = DragDropEffects.None; SetDropBarHot(false, null); return; }
            e.Effect = DragDropEffects.Copy;
            SetDropBarHot(true, "松手就打开：" + DropLabel(dirs));
            try
            {
                if (hint == null) hint = new DropHint();
                hint.ShowAt(Cursor.Position, DropLabel(dirs));
            }
            catch (Exception ex) { Cfg.Log("拖放提示失败：" + ex.Message); }
        }

        private void OnDragOver(object s, DragEventArgs e)
        {
            if (e.Effect != DragDropEffects.Copy) return;
            try { if (hint != null) hint.MoveTo(Cursor.Position); } catch { }
        }

        private void OnDragLeave(object s, EventArgs e)
        {
            try { if (hint != null) hint.HideNow(); } catch { }
            SetDropBarHot(false, null);
        }

        private void OnDragDrop(object s, DragEventArgs e)
        {
            try { if (hint != null) hint.HideNow(); } catch { }
            SetDropBarHot(false, null);
            string[] dirs = ToProjectDirs(DroppedPaths(e));
            if (dirs.Length == 0) return;
            PostDrop(dirs);
        }

        /// 把绝对路径投给页面：{type:"cvs:drop", paths:[…]}，页面收到后走自己的「打开项目」流程
        private void PostDrop(string[] dirs)
        {
            try
            {
                if (web == null || web.CoreWebView2 == null) return;
                StringBuilder sb = new StringBuilder();
                sb.Append("{\"type\":\"cvs:drop\",\"paths\":[");
                for (int i = 0; i < dirs.Length; i++)
                {
                    if (i > 0) sb.Append(',');
                    sb.Append('"').Append(DropJsonEscape(dirs[i])).Append('"');
                }
                sb.Append("]}");
                web.CoreWebView2.PostWebMessageAsJson(sb.ToString());
                Cfg.Log("拖入 " + dirs.Length + " 个项目：" + string.Join(" | ", dirs));
            }
            catch (Exception ex) { Cfg.Log("转发拖放失败：" + ex.Message); }
        }

        private static string DropJsonEscape(string s)
        {
            StringBuilder sb = new StringBuilder(s.Length + 8);
            foreach (char c in s)
            {
                if (c == '\\') sb.Append("\\\\");
                else if (c == '"') sb.Append("\\\"");
                else if (c == '\r') { }
                else if (c == '\n') { }
                else if (c < ' ') sb.Append(' ');
                else sb.Append(c);
            }
            return sb.ToString();
        }

        /* ---------------- 整窗拖放（页面区域也算）：接管 WebView2 子窗的 OLE 目标 ---------------- */

        internal void HoverBegin(string[] paths)
        {
            string[] dirs = OnlyDirs(paths);
            string label = dirs.Length > 0 ? ("松手就打开：" + DropLabel(dirs)) : "这里只接项目文件夹，单个文件不接收";
            SetDropBarHot(true, label);
            try
            {
                if (hint == null) hint = new DropHint();
                hint.ShowAt(Cursor.Position, label);
            }
            catch (Exception ex) { Cfg.Log("拖放提示失败：" + ex.Message); }
        }

        /// 只有目录才算项目；拖进来的是文件就不接（避免把 .txt/.png 当项目根打开）
        internal static string[] OnlyDirs(string[] paths)
        {
            if (paths == null) return new string[0];
            System.Collections.Generic.List<string> dirs = new System.Collections.Generic.List<string>();
            foreach (string p in paths)
            {
                try { if (System.IO.Directory.Exists(p)) dirs.Add(p); }
                catch { }
            }
            return dirs.ToArray();
        }

        internal void HoverMove()
        {
            try { if (hint != null) hint.MoveTo(Cursor.Position); } catch { }
        }

        internal void HoverEnd()
        {
            try { if (hint != null) hint.HideNow(); } catch { }
            SetDropBarHot(false, null);
        }

        internal void AcceptDrop(string[] paths)
        {
            HoverEnd();
            string[] dirs = OnlyDirs(paths);
            if (dirs.Length == 0) { Cfg.Log("拖放被忽略：没有文件夹"); return; }
            PostDrop(dirs);
        }

        /// 找到 WebView2 里那个 Chromium 渲染子窗，撤销它的拖放目标、换成我们自己的
        private void HookChildDrop()
        {
            if (web == null || !web.IsHandleCreated) return;
            try
            {
                System.Collections.Generic.List<IntPtr> targets = FindChromiumTargets(web.Handle, 0);
                if (targets.Count == 0) return;
                if (dropTarget == null) dropTarget = new ChildDropTarget(this);
                foreach (IntPtr h in targets)
                {
                    if (dropHooked.ContainsKey(h)) continue;
                    try { RevokeDragDrop(h); }
                    catch (Exception ex) { Cfg.Log("撤销子窗拖放目标失败（" + ClassOf(h) + "）：" + ex.Message); }
                    int rc = RegisterDragDrop(h, dropTarget);
                    if (rc != 0) { Cfg.Log("接管子窗拖放失败 rc=" + rc + " class=" + ClassOf(h)); continue; }
                    dropHooked[h] = true;
                    dropChild = h;
                    Cfg.Log("整窗拖放已接管：" + ClassOf(h) + " hwnd=0x" + h.ToString("X"));
                }
            }
            catch (Exception ex) { Cfg.Log("整窗拖放挂钩失败：" + ex.Message); }
        }

        /// 把所有可能吃落点的 Chromium 子窗都找出来（不同 WebView2 运行时类名不一样，全都挂）
        private static System.Collections.Generic.List<IntPtr> FindChromiumTargets(IntPtr parent, int depth)
        {
            System.Collections.Generic.List<IntPtr> list = new System.Collections.Generic.List<IntPtr>();
            if (depth > 4) return list;
            EnumChildWindows(parent, delegate(IntPtr h, IntPtr l)
            {
                string cls = ClassOf(h);
                if (cls.StartsWith("Chrome_") || cls == "Intermediate D3D Window")
                    list.Add(h);
                list.AddRange(FindChromiumTargets(h, depth + 1));
                return true;
            }, IntPtr.Zero);
            return list;
        }
        private static string ClassOf(IntPtr h)
        {
            try
            {
                StringBuilder sb = new StringBuilder(256);
                GetClassName(h, sb, 256);
                return sb.ToString();
            }
            catch { return "?"; }
        }

        private delegate bool EnumChildProc(IntPtr h, IntPtr l);
        [DllImport("user32.dll")]
        private static extern bool EnumChildWindows(IntPtr hParent, EnumChildProc cb, IntPtr l);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetClassName(IntPtr h, StringBuilder sb, int max);
        [DllImport("ole32.dll")]
        private static extern int RegisterDragDrop(IntPtr hwnd, IDropTarget target);
        [DllImport("ole32.dll")]
        private static extern int RevokeDragDrop(IntPtr hwnd);
        [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
        internal static extern uint DragQueryFile(IntPtr hDrop, uint iFile, StringBuilder buf, uint cch);
        [DllImport("ole32.dll")]
        internal static extern void ReleaseStgMedium(ref System.Runtime.InteropServices.ComTypes.STGMEDIUM m);

        private string GeoFile()
        {
            return Path.Combine(Cfg.LocalDir(), "window.txt");
        }

        private void LoadGeometry()
        {
            try
            {
                string f = GeoFile();
                if (!File.Exists(f)) return;
                string[] p = File.ReadAllText(f).Trim().Split(';');
                if (p.Length < 5) return;
                int x = Convert.ToInt32(p[0]), y = Convert.ToInt32(p[1]), w = Convert.ToInt32(p[2]), h = Convert.ToInt32(p[3]);
                if (w < 900 || h < 600) return;
                Rectangle scr = Screen.PrimaryScreen.WorkingArea;
                if (x < scr.Left - 50 || y < scr.Top - 50) return;
                StartPosition = FormStartPosition.Manual;
                Bounds = new Rectangle(x, y, w, h);
                if (p[4] == "max") WindowState = FormWindowState.Maximized;
            }
            catch { }
        }

        private void SaveGeometry()
        {
            try
            {
                Rectangle b = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
                string s = b.X + ";" + b.Y + ";" + b.Width + ";" + b.Height + ";" + (WindowState == FormWindowState.Maximized ? "max" : "n");
                File.WriteAllText(GeoFile(), s, Encoding.UTF8);
            }
            catch { }
        }

        private void OnFormClosing(object s, FormClosingEventArgs e)
        {
            SaveGeometry();
            if (hint != null) { try { hint.Dispose(); } catch { } hint = null; }
            if (closingByFallback) Program.KeepServerOnExit = true;
        }

        private async void OnShown(object s, EventArgs e)
        {
            try
            {
                string dataDir = Path.Combine(Cfg.LocalDir(), "webview");
                env = await CoreWebView2Environment.CreateAsync(null, dataDir, null);
                await web.EnsureCoreWebView2Async(env);

                // 关键：让 WebView2 不再自己充当拖放目标，系统拖放就落到外壳窗口（见 OnDragDrop）。
                // 设成 true（默认）时，拖进来的文件只会变成页面里的 File 对象——没有绝对路径，开不了项目。
                try { web.AllowExternalDrop = false; } catch (Exception ex) { Cfg.Log("关掉内嵌拖放失败：" + ex.Message); }

                CoreWebView2 c = web.CoreWebView2;
                c.Settings.AreDefaultContextMenusEnabled = false;
                c.Settings.IsStatusBarEnabled = false;
                c.Settings.AreDevToolsEnabled = (Environment.GetEnvironmentVariable("CVS_DEV") == "1");
                c.Settings.IsSwipeNavigationEnabled = false;
                c.Settings.IsGeneralAutofillEnabled = false;
                c.Settings.IsPasswordAutosaveEnabled = false;

                c.NewWindowRequested += OnNewWindow;
                c.Navigate(url);
                Cfg.Log("窗口已加载 " + url);

                // 页面区域也要能拖进来：接管 Chromium 那个子窗的拖放目标；
                // 导航后子窗可能重建，所以再挂一个慢速定时器补挂（handle 变了才动手）
                HookChildDrop();
                try
                {
                    dropWatch = new System.Windows.Forms.Timer();
                    dropWatch.Interval = 2500;
                    dropWatch.Tick += delegate { HookChildDrop(); };
                    dropWatch.Start();
                }
                catch (Exception ex) { Cfg.Log("整窗拖放定时器启动失败：" + ex.Message); }
            }
            catch (Exception ex)
            {
                Cfg.Log("WebView2 初始化失败：" + ex.Message);
                MessageBox.Show(this,
                    "内嵌窗口初始化失败（本机可能缺少 Microsoft Edge WebView2 运行时）。\n将临时改用独立浏览器窗口打开。\n\n" + ex.Message,
                    Cfg.AppName, MessageBoxButtons.OK, MessageBoxIcon.Warning);
                bool ok = BrowserFallback.Open(url);
                if (ok) Program.KeepServerOnExit = true;
                closingByFallback = true;
                Close();
            }
        }

        private void OnNewWindow(object s, CoreWebView2NewWindowRequestedEventArgs e)
        {
            try
            {
                CoreWebView2Deferral def = e.GetDeferral();
                PopupForm pop = new PopupForm(env, this);
                pop.Show();
                pop.OnReady += delegate(CoreWebView2 core)
                {
                    try
                    {
                        e.NewWindow = core;
                        e.Handled = true;
                    }
                    catch (Exception ex) { Cfg.Log("新窗口接管失败：" + ex.Message); }
                    finally { def.Complete(); }
                };
                pop.BringToFront();
            }
            catch (Exception ex)
            {
                Cfg.Log("NewWindowRequested 失败：" + ex.Message);
            }
        }
    }

    /// 拖放时跟随鼠标的一小块提示窗（独立无边框窗口，才能盖在 WebView2 上面，
    /// 且 ShowWithoutActivation=true，不会把拖动的焦点抢走）
    internal sealed class DropHint : Form
    {
        private readonly Label lbl;

        public DropHint()
        {
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            TopMost = true;
            StartPosition = FormStartPosition.Manual;
            BackColor = Color.FromArgb(30, 34, 44);
            ClientSize = new Size(300, 56);
            lbl = new Label();
            lbl.Dock = DockStyle.Fill;
            lbl.ForeColor = Color.FromArgb(235, 240, 250);
            lbl.BackColor = Color.FromArgb(30, 34, 44);
            lbl.TextAlign = ContentAlignment.MiddleCenter;
            lbl.Padding = new Padding(10, 4, 10, 4);
            try { lbl.Font = new Font("Microsoft YaHei UI", 10f, FontStyle.Regular); }
            catch { }
            Controls.Add(lbl);
        }

        protected override bool ShowWithoutActivation { get { return true; } }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.ExStyle |= 0x00000080;   // WS_EX_TOOLWINDOW：不在任务栏/Alt+Tab 里出现
                cp.ExStyle |= 0x00000008;   // WS_EX_NOACTIVATE：鼠标拖动时也不抢激活
                return cp;
            }
        }

        public void ShowAt(Point cur, string text)
        {
            lbl.Text = text;
            Size sz = TextRenderer.MeasureText(text, lbl.Font);
            int w = Math.Min(680, Math.Max(220, sz.Width + 36));
            int h = Math.Max(48, sz.Height + 26);
            ClientSize = new Size(w, h);
            Location = new Point(cur.X + 18, cur.Y + 20);
            if (!Visible) Show(); else BringToFront();
        }

        public void MoveTo(Point cur)
        {
            if (!Visible) return;
            Location = new Point(cur.X + 18, cur.Y + 20);
        }

        public void HideNow()
        {
            if (Visible) Hide();
        }
    }

    internal struct POINTL { public int x; public int y; }

    /// OLE 原生拖放目标（00000122-0000-0000-C000-000000000046）。
    /// 用来顶掉 Chromium 在子窗上注册的那个，这样拖到页面区域也能拿到 CF_HDROP 全路径。
    [ComImport, Guid("00000122-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IDropTarget
    {
        void DragEnter([MarshalAs(UnmanagedType.Interface)] object data, uint keyState, POINTL pt, ref uint effect);
        void DragOver(uint keyState, POINTL pt, ref uint effect);
        void DragLeave();
        void Drop([MarshalAs(UnmanagedType.Interface)] object data, uint keyState, POINTL pt, ref uint effect);
    }

    [ComVisible(true)]
    internal sealed class ChildDropTarget : IDropTarget
    {
        private readonly MainForm form;
        private bool hot = false;

        internal ChildDropTarget(MainForm f) { form = f; }

        public void DragEnter(object data, uint keyState, POINTL pt, ref uint effect)
        {
            string[] dirs = OlePaths(data);
            if (dirs.Length == 0)
            {
                effect = 0;
                if (hot) { hot = false; form.HoverEnd(); }
                return;
            }
            hot = MainForm.OnlyDirs(dirs).Length > 0;
            effect = hot ? 1u : 0u;           // 只有文件夹才给 COPY
            form.HoverBegin(dirs);
        }

        public void DragOver(uint keyState, POINTL pt, ref uint effect)
        {
            effect = hot ? 1u : 0u;
            if (hot) form.HoverMove();
        }

        public void DragLeave()
        {
            hot = false;
            form.HoverEnd();
        }

        public void Drop(object data, uint keyState, POINTL pt, ref uint effect)
        {
            hot = false;
            string[] dirs = OlePaths(data);
            if (dirs.Length == 0) { effect = 0; form.HoverEnd(); return; }
            effect = 1;
            form.AcceptDrop(dirs);
        }

        /// 从 OLE IDataObject 里取 CF_HDROP（15）的 HGLOBAL，用 DragQueryFile 逐条读出绝对路径
        private static string[] OlePaths(object data)
        {
            System.Collections.Generic.List<string> list = new System.Collections.Generic.List<string>();
            System.Runtime.InteropServices.ComTypes.IDataObject com =
                data as System.Runtime.InteropServices.ComTypes.IDataObject;
            if (com == null) return new string[0];

            System.Runtime.InteropServices.ComTypes.FORMATETC fe =
                new System.Runtime.InteropServices.ComTypes.FORMATETC();
            fe.cfFormat = 15;                                                     // CF_HDROP
            fe.dwAspect = System.Runtime.InteropServices.ComTypes.DVASPECT.DVASPECT_CONTENT;
            fe.lindex = -1;
            fe.tymed = System.Runtime.InteropServices.ComTypes.TYMED.TYMED_HGLOBAL;

            System.Runtime.InteropServices.ComTypes.STGMEDIUM med =
                new System.Runtime.InteropServices.ComTypes.STGMEDIUM();
            try { com.GetData(ref fe, out med); }
            catch (Exception ex) { Cfg.Log("读取拖放数据失败：" + ex.Message); return new string[0]; }

            try
            {
                IntPtr hDrop = med.unionmember;
                if (hDrop == IntPtr.Zero) return new string[0];
                uint n = MainForm.DragQueryFile(hDrop, 0xFFFFFFFF, null, 0);
                for (uint i = 0; i < n; i++)
                {
                    StringBuilder sb = new StringBuilder(1024);
                    if (MainForm.DragQueryFile(hDrop, i, sb, 1024) > 0) list.Add(sb.ToString());
                }
            }
            catch (Exception ex) { Cfg.Log("读取拖放路径失败：" + ex.Message); }
            finally { try { MainForm.ReleaseStgMedium(ref med); } catch { } }
            return list.ToArray();
        }
    }

    internal sealed class PopupForm : Form
    {
        private readonly CoreWebView2Environment env;
        private WebView2 web;
        public event Action<CoreWebView2> OnReady;

        public PopupForm(CoreWebView2Environment env, Form owner)
        {
            this.env = env;
            Text = Cfg.AppName;
            StartPosition = FormStartPosition.CenterParent;
            ClientSize = new Size(720, 560);
            MinimumSize = new Size(360, 300);
            BackColor = Color.FromArgb(16, 18, 22);
            try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }
            if (owner != null) Owner = owner;

            web = new WebView2();
            web.Dock = DockStyle.Fill;
            web.DefaultBackgroundColor = Color.FromArgb(16, 18, 22);
            Controls.Add(web);
            Shown += OnShown;
        }

        private async void OnShown(object s, EventArgs e)
        {
            try
            {
                await web.EnsureCoreWebView2Async(env);
                CoreWebView2 c = web.CoreWebView2;
                c.Settings.AreDefaultContextMenusEnabled = false;
                c.Settings.IsStatusBarEnabled = false;
                c.Settings.AreDevToolsEnabled = (Environment.GetEnvironmentVariable("CVS_DEV") == "1");
                Action<CoreWebView2> h = OnReady;
                if (h != null) h(c);
            }
            catch (Exception ex) { Cfg.Log("子窗口初始化失败：" + ex.Message); Close(); }
        }
    }
}
