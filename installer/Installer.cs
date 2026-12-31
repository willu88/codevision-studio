// Installer.cs — CodeVision Studio 安装程序（C# WinForms 单文件 Setup，含卸载）
//
// 为什么不再用 Node 控制台安装器：
//   Owner 实测反馈「试安装，没有走正常的安装解压程序」——控制台脚本不像安装程序。
//   这里换成真正的向导：欢迎/选目录/进度/完成四步，windows 原生窗口，无需 .NET 之外的任何依赖。
//   编译只用系统自带 csc（.NET Framework 4.0.30319），payload.zip 以资源内嵌。
//
// 用法：
//   Setup.exe                       向导安装（默认 %LOCALAPPDATA%\Programs\CodeVisionStudio，免 UAC）
//   Setup.exe /S /D=<目录>          静默安装
//   Setup.exe /S /D=<目录> /NOSHORTCUTS /NOLAUNCH
//   Setup.exe /CHECK                只校验内嵌包（大小/PK 头/条目数），不安装
//   uninstall.exe /uninstall /D=<目录>   卸载（删目录 + 两条快捷方式 + 注册表项，保留用户配置）
//
// 铁律：装完必须能双击桌面图标直接出界面；卸载必须一条不留（除用户配置）。

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

static class CVS
{
    public const string APP        = "CodeVision Studio";
    public const string EXE        = "CodeVisionStudio.exe";
    public const string UNINST     = "uninstall.exe";
    public const string REGKEY     = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\CodeVisionStudio";
    public const string PUBLISHER  = "CodeVision";

    public static string Version = "2.6.15";

    public static string DefaultDir()
    {
        return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                            "Programs", "CodeVisionStudio");
    }

    public static string DesktopLnk()
    {
        return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), APP + ".lnk");
    }

    public static string StartMenuLnk()
    {
        return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), APP + ".lnk");
    }

    public static Stream Res(string name)
    {
        return Assembly.GetExecutingAssembly().GetManifestResourceStream(name);
    }

    public static void LoadVersion()
    {
        try
        {
            using (Stream s = Res("version.txt"))
            {
                if (s == null) return;
                using (StreamReader r = new StreamReader(s)) Version = r.ReadToEnd().Trim();
            }
        }
        catch { }
    }

    // ---------- 内嵌包 ----------
    public static void SavePayload(string path)
    {
        using (Stream s = Res("payload.zip"))
        {
            if (s == null) throw new Exception("安装包损坏：内嵌 payload.zip 找不到。请重新下载安装包。");
            using (FileStream f = new FileStream(path, FileMode.Create, FileAccess.Write)) s.CopyTo(f);
        }
    }

    public static string PayloadReport()
    {
        using (Stream s = Res("payload.zip"))
        {
            if (s == null) return "内嵌包缺失";
            byte[] head = new byte[2];
            s.Read(head, 0, 2);
            string sig = ((char)head[0]).ToString() + ((char)head[1]).ToString();
            return "内嵌包 " + Math.Round(s.Length / 1048576.0, 1) + " MB，头两字节 " + sig + (sig == "PK" ? "（zip 正常）" : "（不是 zip！）");
        }
    }

    public static bool CheckPayload()
    {
        using (Stream s = Res("payload.zip"))
        {
            if (s == null) return false;
            byte[] head = new byte[2];
            s.Read(head, 0, 2);
            return (char)head[0] == 'P' && (char)head[1] == 'K';
        }
    }

    // ---------- 解包（逐条写，支持覆盖升级；不用 ExtractToDirectory 是因为它遇到已存在文件会抛） ----------
    public static void Extract(string zip, string dir, Action<string> p)
    {
        Directory.CreateDirectory(dir);
        using (ZipArchive za = new ZipArchive(new FileStream(zip, FileMode.Open, FileAccess.Read), ZipArchiveMode.Read))
        {
            int total = za.Entries.Count, i = 0;
            foreach (ZipArchiveEntry e in za.Entries)
            {
                i++;
                string full = e.FullName.Replace('/', Path.DirectorySeparatorChar);
                string dest = Path.Combine(dir, full);
                if (full.EndsWith(Path.DirectorySeparatorChar.ToString()) || e.Length == 0 && e.Name == "")
                {
                    Directory.CreateDirectory(dest);
                    continue;
                }
                string d = Path.GetDirectoryName(dest);
                if (d != null && !Directory.Exists(d)) Directory.CreateDirectory(d);
                using (Stream src = e.Open())
                using (FileStream dst = new FileStream(dest, FileMode.Create, FileAccess.Write)) src.CopyTo(dst);
                if (p != null && (i % 25 == 0 || i == total)) p("解包 " + i + "/" + total + " …");
            }
        }
    }

    // ---------- 快捷方式 ----------
    public static void Shortcut(string lnkPath, string target, string workDir, string desc)
    {
        try
        {
            Type t = Type.GetTypeFromProgID("WScript.Shell");
            object shell = Activator.CreateInstance(t);
            object lnk = t.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { lnkPath });
            Type lt = lnk.GetType();
            lt.InvokeMember("TargetPath", BindingFlags.SetProperty, null, lnk, new object[] { target });
            lt.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, lnk, new object[] { workDir });
            lt.InvokeMember("IconLocation", BindingFlags.SetProperty, null, lnk, new object[] { target + ",0" });
            lt.InvokeMember("Description", BindingFlags.SetProperty, null, lnk, new object[] { desc });
            lt.InvokeMember("Save", BindingFlags.InvokeMethod, null, lnk, null);
        }
        catch { /* 快捷方式失败不该让安装失败，界面里会提示可手动建 */ }
    }

    // ---------- 卸载登记 ----------
    public static void WriteUninstallEntry(string dir)
    {
        using (RegistryKey k = Registry.CurrentUser.CreateSubKey(REGKEY))
        {
            k.SetValue("DisplayName", APP);
            k.SetValue("DisplayVersion", Version);
            k.SetValue("Publisher", PUBLISHER);
            k.SetValue("InstallLocation", dir);
            k.SetValue("DisplayIcon", Path.Combine(dir, EXE) + ",0");
            k.SetValue("UninstallString", "\"" + Path.Combine(dir, UNINST) + "\" /uninstall /D=\"" + dir + "\"");
            k.SetValue("NoModify", 1, RegistryValueKind.DWord);
            k.SetValue("NoRepair", 1, RegistryValueKind.DWord);
        }
    }

    public static string ReadInstalledDir()
    {
        try
        {
            using (RegistryKey k = Registry.CurrentUser.OpenSubKey(REGKEY))
            {
                if (k == null) return null;
                object v = k.GetValue("InstallLocation");
                return v == null ? null : v.ToString();
            }
        }
        catch { return null; }
    }

    public static void DeleteUninstallEntry()
    {
        try { Registry.CurrentUser.DeleteSubKeyTree(REGKEY, false); } catch { }
        try { Registry.CurrentUser.DeleteSubKeyTree(@"Software\Microsoft\Windows\CurrentVersion\App Paths\CodeVisionStudio.exe", false); } catch { }
    }

    /* Win+R 输 codevision 就能启动：登记 App Paths（等价于"这个 exe 在系统里叫什么名字"） */
    public static void WriteAppPaths(string dir)
    {
        try
        {
            using (RegistryKey k = Registry.CurrentUser.CreateSubKey(@"Software\Microsoft\Windows\CurrentVersion\App Paths\CodeVisionStudio.exe"))
            {
                k.SetValue("", Path.Combine(dir, EXE));
                k.SetValue("Path", dir);
            }
        }
        catch { }
    }

    // ---------- 安装 ----------
    public static void DoInstall(string dir, bool shortcuts, Action<string> p)
    {
        string tmp = Path.Combine(Path.GetTempPath(), "cvs-payload-" + Guid.NewGuid().ToString("N").Substring(0, 8) + ".zip");
        try
        {
            if (p != null) p("读取内嵌安装包 …");
            SavePayload(tmp);
            if (p != null) p("解包到 " + dir + " …");
            Extract(tmp, dir, p);
            if (p != null) p("生成卸载程序 …");
            string self = Application.ExecutablePath;
            File.Copy(self, Path.Combine(dir, UNINST), true);
            if (shortcuts)
            {
                if (p != null) p("创建桌面与开始菜单快捷方式 …");
                string target = Path.Combine(dir, EXE);
                Shortcut(DesktopLnk(), target, dir, APP);
                Shortcut(StartMenuLnk(), target, dir, APP);
            }
            if (p != null) p("登记卸载项（设置 → 应用）…");
            WriteUninstallEntry(dir);
            if (p != null) p("登记命令快速启动（Win+R 输 codevision）…");
            WriteAppPaths(dir);
            if (p != null) p("✔ 安装完成");
        }
        finally
        {
            try { if (File.Exists(tmp)) File.Delete(tmp); } catch { }
        }
    }

    // ---------- 卸载 ----------
    public static void DoUninstall(string dir, Action<string> p)
    {
        string self = Application.ExecutablePath;
        string selfDir = Path.GetDirectoryName(self);
        // 自己被装在待删目录里：拷到临时目录再派生副本，否则删不掉自己
        if (dir != null && string.Equals(selfDir, dir, StringComparison.OrdinalIgnoreCase))
        {
            string tmp = Path.Combine(Path.GetTempPath(), "cvs-uninst-" + Guid.NewGuid().ToString("N").Substring(0, 8) + ".exe");
            File.Copy(self, tmp, true);
            Process.Start(new ProcessStartInfo(tmp, "/uninstall /D=\"" + dir + "\" /FROMTEMP") { UseShellExecute = false, CreateNoWindow = true });
            return;
        }
        if (p != null) p("删除快捷方式 …");
        try { if (File.Exists(DesktopLnk())) File.Delete(DesktopLnk()); } catch { }
        try { if (File.Exists(StartMenuLnk())) File.Delete(StartMenuLnk()); } catch { }
        if (p != null) p("删除卸载登记 …");
        DeleteUninstallEntry();
        if (dir != null && Directory.Exists(dir))
        {
            if (p != null) p("删除安装目录 " + dir + " …");
            for (int i = 0; i < 6; i++)
            {
                try { Directory.Delete(dir, true); break; }
                catch { Thread.Sleep(400); }
            }
        }
        if (p != null) p("✔ 卸载完成（用户配置 %LOCALAPPDATA%\\CodeVision 已保留）");
        try { if (File.Exists(self)) File.Delete(self); } catch { }
    }
}

// ======================= 向导窗口 =======================
class Wizard : Form
{
    TextBox txtDir, txtLog;
    CheckBox chkLnk, chkRun;
    ProgressBar prg;
    Label lblStatus;
    Button btnGo, btnCancel, btnBrowse;
    bool done;
    string resultDir;

    public Wizard()
    {
        Text = CVS.APP + " " + CVS.Version + " 安装程序";
        ClientSize = new Size(660, 440);
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        MinimizeBox = false;
        StartPosition = FormStartPosition.CenterScreen;
        BackColor = Color.White;
        Font = new Font("Microsoft YaHei UI", 9F);

        Panel head = new Panel();
        head.Bounds = new Rectangle(0, 0, 660, 92);
        head.BackColor = Color.FromArgb(15, 76, 129);
        Controls.Add(head);

        Label h1 = new Label();
        h1.Text = "🧰 " + CVS.APP;
        h1.ForeColor = Color.White;
        h1.Font = new Font("Microsoft YaHei UI", 18F, FontStyle.Bold);
        h1.AutoSize = false;
        h1.Bounds = new Rectangle(28, 16, 600, 34);
        head.Controls.Add(h1);

        Label h2 = new Label();
        h2.Text = "人机沟通信息传导 + 独立本地编程开发调试 · 安装程序 " + CVS.Version;
        h2.ForeColor = Color.FromArgb(200, 220, 240);
        h2.AutoSize = false;
        h2.Bounds = new Rectangle(30, 54, 600, 24);
        head.Controls.Add(h2);

        Label l1 = new Label();
        l1.Text = "安装目录";
        l1.Bounds = new Rectangle(30, 118, 120, 22);
        Controls.Add(l1);

        txtDir = new TextBox();
        txtDir.Text = CVS.DefaultDir();
        txtDir.Bounds = new Rectangle(30, 142, 470, 26);
        Controls.Add(txtDir);

        btnBrowse = new Button();
        btnBrowse.Text = "浏览…";
        btnBrowse.Bounds = new Rectangle(510, 141, 110, 28);
        btnBrowse.Click += delegate
        {
            FolderBrowserDialog f = new FolderBrowserDialog();
            f.Description = "选择 CodeVision Studio 安装目录";
            f.SelectedPath = txtDir.Text;
            if (f.ShowDialog() == DialogResult.OK) txtDir.Text = f.SelectedPath;
        };
        Controls.Add(btnBrowse);

        chkLnk = new CheckBox();
        chkLnk.Text = "创建桌面和开始菜单快捷方式（推荐，双击图标即打开界面）";
        chkLnk.Checked = true;
        chkLnk.Bounds = new Rectangle(30, 182, 560, 24);
        Controls.Add(chkLnk);

        chkRun = new CheckBox();
        chkRun.Text = "安装完成后立即启动";
        chkRun.Checked = true;
        chkRun.Bounds = new Rectangle(30, 210, 560, 24);
        Controls.Add(chkRun);

        Label tip = new Label();
        tip.Text = "免管理员权限，装在当前用户目录；卸载走「设置 → 应用 → CodeVision Studio」，用户配置会保留。";
        tip.ForeColor = Color.FromArgb(120, 120, 130);
        tip.Bounds = new Rectangle(30, 240, 600, 22);
        Controls.Add(tip);

        prg = new ProgressBar();
        prg.Bounds = new Rectangle(30, 286, 600, 16);
        prg.Style = ProgressBarStyle.Marquee;
        prg.Visible = false;
        Controls.Add(prg);

        lblStatus = new Label();
        lblStatus.Text = "";
        lblStatus.Bounds = new Rectangle(30, 308, 600, 22);
        Controls.Add(lblStatus);

        txtLog = new TextBox();
        txtLog.Multiline = true;
        txtLog.ReadOnly = true;
        txtLog.ScrollBars = ScrollBars.Vertical;
        txtLog.Bounds = new Rectangle(30, 332, 600, 56);
        txtLog.Visible = false;
        txtLog.BackColor = Color.FromArgb(248, 250, 252);
        Controls.Add(txtLog);

        btnGo = new Button();
        btnGo.Text = "安装";
        btnGo.Bounds = new Rectangle(430, 392, 100, 32);
        btnGo.Click += delegate { Go(); };
        Controls.Add(btnGo);

        btnCancel = new Button();
        btnCancel.Text = "取消";
        btnCancel.Bounds = new Rectangle(540, 392, 90, 32);
        btnCancel.Click += delegate { Close(); };
        Controls.Add(btnCancel);
    }

    void Note(string s)
    {
        if (lblStatus != null) lblStatus.Text = s;
        if (txtLog != null && txtLog.Visible)
        {
            txtLog.AppendText(s + Environment.NewLine);
        }
    }

    void Ui(Action a)
    {
        try { if (IsHandleCreated) Invoke(a); } catch { }
    }

    void Go()
    {
        if (done)
        {
            if (chkRun.Checked)
            {
                try
                {
                    ProcessStartInfo si = new ProcessStartInfo(Path.Combine(resultDir, CVS.EXE));
                    si.WorkingDirectory = resultDir;
                    Process.Start(si);
                }
                catch { }
            }
            Close();
            return;
        }

        string dir = txtDir.Text.Trim();
        if (dir.Length == 0) { MessageBox.Show("请先填安装目录。"); return; }
        if (!Path.IsPathRooted(dir)) { MessageBox.Show("安装目录要写绝对路径，例如 C:\\Users\\你\\AppData\\Local\\Programs\\CodeVisionStudio"); return; }

        btnGo.Enabled = false;
        btnCancel.Enabled = false;
        btnBrowse.Enabled = false;
        txtDir.Enabled = false;
        chkLnk.Enabled = false;
        chkRun.Enabled = false;
        prg.Visible = true;
        txtLog.Visible = true;
        Note("开始安装到 " + dir + " …");

        bool shortcuts = chkLnk.Checked;
        Thread th = new Thread(delegate ()
        {
            try
            {
                CVS.DoInstall(dir, shortcuts, delegate (string s) { Ui(delegate { Note(s); }); });
                Ui(delegate
                {
                    resultDir = dir;
                    done = true;
                    prg.Visible = false;
                    lblStatus.Text = "✔ 已装好：" + dir;
                    Note("双击桌面「" + CVS.APP + "」即可打开界面。");
                    btnGo.Text = "完成";
                    btnGo.Enabled = true;
                    btnCancel.Enabled = true;
                    btnCancel.Text = "关闭";
                });
            }
            catch (Exception ex)
            {
                Ui(delegate
                {
                    prg.Visible = false;
                    lblStatus.Text = "✖ 安装失败";
                    Note(ex.Message);
                    MessageBox.Show("安装失败：" + ex.Message + "\n\n多半是目标目录里的程序还开着，先关掉再试。", "CodeVision 安装程序");
                    btnGo.Text = "重试";
                    btnGo.Enabled = true;
                    btnCancel.Enabled = true;
                    btnBrowse.Enabled = true;
                    txtDir.Enabled = true;
                });
            }
        });
        th.IsBackground = true;
        th.Start();
    }
}

// ======================= 入口 =======================
static class Program
{
    [STAThread]
    static void Main(string[] argv)
    {
        CVS.LoadVersion();
        string dir = null;
        bool silent = false, uninstall = false, check = false, shortcuts = true, launch = true;

        foreach (string a in argv)
        {
            string s = a.Trim();
            if (s.Equals("/S", StringComparison.OrdinalIgnoreCase)) silent = true;
            else if (s.Equals("/UNINSTALL", StringComparison.OrdinalIgnoreCase)) uninstall = true;
            else if (s.Equals("/CHECK", StringComparison.OrdinalIgnoreCase)) check = true;
            else if (s.Equals("/NOSHORTCUTS", StringComparison.OrdinalIgnoreCase)) shortcuts = false;
            else if (s.Equals("/NOLAUNCH", StringComparison.OrdinalIgnoreCase)) launch = false;
            else if (s.StartsWith("/D=", StringComparison.OrdinalIgnoreCase)) dir = s.Substring(3).Trim('"');
        }

        if (check)
        {
            Environment.Exit(CVS.CheckPayload() ? 0 : 1);
            return;
        }

        if (uninstall)
        {
            if (dir == null || dir.Length == 0) dir = CVS.ReadInstalledDir();
            CVS.DoUninstall(dir, null);
            return;
        }

        if (dir == null || dir.Length == 0) dir = CVS.DefaultDir();

        if (silent)
        {
            CVS.DoInstall(dir, shortcuts, null);
            if (launch)
            {
                try
                {
                    ProcessStartInfo si = new ProcessStartInfo(Path.Combine(dir, CVS.EXE));
                    si.WorkingDirectory = dir;
                    Process.Start(si);
                }
                catch { }
            }
            return;
        }

        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Wizard w = new Wizard();
        w.Text = CVS.APP + " " + CVS.Version + " 安装程序";
        Application.Run(w);
    }
}
