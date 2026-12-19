// TYLO ONE Break Helper: a small Windows service that tells TYLO ONE when this PC is locked or unlocked.
// It sends nothing else: no screenshots, keystrokes, websites, files or app names.
// Built on the PC by install.cmd with the compiler that comes with Windows (C# 5, .NET Framework 4.x).
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.ServiceProcess;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

[assembly: System.Reflection.AssemblyTitle("TYLO ONE Break Helper")]
[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]

static class Session
{
    const int UserName = 5, InfoEx = 25;

    [StructLayout(LayoutKind.Sequential)]
    struct Entry { public int Id; public IntPtr Name; public int State; }

    [DllImport("kernel32.dll")] static extern uint WTSGetActiveConsoleSessionId();
    [DllImport("kernel32.dll")] public static extern ulong GetTickCount64();
    [DllImport("wtsapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool WTSQuerySessionInformationW(IntPtr server, int session, int info, out IntPtr buffer, out int bytes);
    [DllImport("wtsapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool WTSEnumerateSessionsW(IntPtr server, int reserved, int version, out IntPtr list, out int count);
    [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr memory);

    static bool HasUser(int session)
    {
        IntPtr buffer; int bytes;
        if (!WTSQuerySessionInformationW(IntPtr.Zero, session, UserName, out buffer, out bytes)) return false;
        try { return !string.IsNullOrEmpty(Marshal.PtrToStringUni(buffer)); }
        finally { WTSFreeMemory(buffer); }
    }

    static bool AnyUser()
    {
        IntPtr list; int count;
        if (!WTSEnumerateSessionsW(IntPtr.Zero, 0, 1, out list, out count)) return false;
        try
        {
            for (int i = 0; i < count; i++)
            {
                var entry = (Entry)Marshal.PtrToStructure(new IntPtr(list.ToInt64() + i * Marshal.SizeOf(typeof(Entry))), typeof(Entry));
                if (entry.Id != 0 && HasUser(entry.Id)) return true;
            }
            return false;
        }
        finally { WTSFreeMemory(list); }
    }

    // "unlocked", "locked", "off" (nobody signed in), or null when Windows does not say.
    public static string Read()
    {
        uint console = WTSGetActiveConsoleSessionId();
        if (console != 0xFFFFFFFF && HasUser((int)console))
        {
            IntPtr buffer; int bytes;
            if (!WTSQuerySessionInformationW(IntPtr.Zero, (int)console, InfoEx, out buffer, out bytes)) return null;
            try
            {
                // WTSINFOEXW: Level (4 bytes, padded to 8), SessionId, SessionState, SessionFlags.
                int flags = Marshal.ReadInt32(buffer, 16);
                return flags == 0 ? "locked" : flags == 1 ? "unlocked" : null;
            }
            finally { WTSFreeMemory(buffer); }
        }
        // Signed in but the screen shows "switch user": the person is away, not signed out.
        return AnyUser() ? "locked" : "off";
    }
}

class Change { public long Seq; public string State; public ulong At; }

class Reporter
{
    const int CheckMs = 2000, BeatMs = 30000, RetryMs = 10000, RejectedMs = 300000;

    readonly string folder, server;
    readonly string run = Guid.NewGuid().ToString("N");
    readonly List<Change> waiting = new List<Change>();
    readonly AutoResetEvent wake = new AutoResetEvent(false);
    readonly object sending = new object();
    volatile bool stopping;
    volatile string lastEvent;
    string key, state;
    long seq;
    ulong nextSend;

    public Reporter(string folder)
    {
        this.folder = folder;
        server = File.ReadAllText(PathOf("server.txt")).Trim().TrimEnd('/');
        var uri = new Uri(server);
        if (uri.Scheme != "https" && !uri.IsLoopback) throw new InvalidOperationException("The server address must start with https://");
        ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12;
        ServicePointManager.Expect100Continue = false;
    }

    string PathOf(string name) { return Path.Combine(folder, name); }

    public void Log(string text)
    {
        try
        {
            string file = PathOf("helper.log");
            if (File.Exists(file) && new FileInfo(file).Length > 200000) File.Delete(file);
            File.AppendAllText(file, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss ") + text + Environment.NewLine);
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }

    public void Stop() { stopping = true; wake.Set(); }
    public void Check(string fromWindows) { if (fromWindows != null) lastEvent = fromWindows; wake.Set(); }

    public void Run()
    {
        Log("Started");
        while (!stopping)
        {
            try
            {
                if (key == null && !Join()) { wake.WaitOne(RetryMs); continue; }
                lock (sending)
                {
                    Note(Session.Read() ?? lastEvent ?? "unlocked");
                    if (Session.GetTickCount64() >= nextSend) Send(false, 10000);
                }
            }
            catch (Exception e) { Log("Problem: " + e.Message); nextSend = Session.GetTickCount64() + RetryMs; }
            wake.WaitOne(CheckMs);
        }
    }

    // Records a change. It is sent at once, and kept until the server confirms it.
    void Note(string now)
    {
        if (now == state) return;
        state = now;
        seq++;
        waiting.Add(new Change { Seq = seq, State = now, At = Session.GetTickCount64() });
        if (waiting.Count > 200) waiting.RemoveAt(0);
        nextSend = 0;
    }

    // Last message before sleep ("asleep": the break carries on) or shutdown (the break ends).
    public void LastWord(bool asleep)
    {
        if (key == null || !Monitor.TryEnter(sending, 1000)) return;
        try
        {
            if (!asleep) { stopping = true; Note("off"); }
            Send(asleep, 2500);
        }
        catch (Exception e) { Log("Last message not sent: " + e.Message); }
        finally { Monitor.Exit(sending); }
    }

    void Send(bool asleep, int timeout)
    {
        ulong now = Session.GetTickCount64();
        var changes = new StringBuilder();
        foreach (var c in waiting)
        {
            if (changes.Length > 0) changes.Append(',');
            ulong ago = Math.Min(now - c.At, 7UL * 86400000UL);
            changes.AppendFormat(CultureInfo.InvariantCulture, "{{\"seq\":{0},\"state\":\"{1}\",\"ago\":{2}}}", c.Seq, c.State, ago);
        }
        string body = string.Format(CultureInfo.InvariantCulture,
            "{{\"run\":\"{0}\",\"seq\":{1},\"state\":\"{2}\",\"asleep\":{3},\"changes\":[{4}]}}",
            run, seq, state, asleep ? "true" : "false", changes);
        string reply;
        int status = Post("/api/v1/break-helper/report", body, key, timeout, out reply);
        if (status == 200) { waiting.Clear(); nextSend = now + BeatMs; return; }
        Log("Not accepted (" + status + ")");
        nextSend = now + (ulong)(status == 401 || status == 404 ? RejectedMs : RetryMs);
    }

    // Uses the saved key, or swaps the one-time code for a key.
    bool Join()
    {
        string keyFile = PathOf("key.bin"), codeFile = PathOf("code.txt");
        if (File.Exists(codeFile))
        {
            string code = Regex.Replace(File.ReadAllText(codeFile), "[^A-Za-z0-9]", "");
            string reply;
            int status = Post("/api/v1/break-helper/join", "{\"code\":\"" + code + "\"}", null, 10000, out reply);
            if (status == 200)
            {
                string fresh = Regex.Match(reply, "\"key\":\"([^\"]+)\"").Groups[1].Value;
                // Locked to this service's own Windows account.
                File.WriteAllBytes(keyFile, ProtectedData.Protect(Encoding.UTF8.GetBytes(fresh), null, DataProtectionScope.CurrentUser));
                File.Delete(codeFile);
                Log("Joined TYLO ONE");
            }
            else
            {
                Log(status == 400 ? "The code was not accepted. Create a new one and run install again."
                    : status == 403 ? "This PC is not on the office network."
                    : "Could not join yet (" + status + ")");
                if (status == 400) File.Delete(codeFile);
                return false;
            }
        }
        if (!File.Exists(keyFile)) return false;
        key = Encoding.UTF8.GetString(ProtectedData.Unprotect(File.ReadAllBytes(keyFile), null, DataProtectionScope.CurrentUser));
        return true;
    }

    int Post(string path, string json, string bearer, int timeout, out string reply)
    {
        var request = (HttpWebRequest)WebRequest.Create(server + path);
        request.Method = "POST";
        request.ContentType = "application/json";
        request.UserAgent = "TyloBreakHelper/1.0";
        request.Timeout = request.ReadWriteTimeout = timeout;
        request.AllowAutoRedirect = false;
        if (bearer != null) request.Headers["Authorization"] = "Bearer " + bearer;
        byte[] data = Encoding.UTF8.GetBytes(json);
        HttpWebResponse response;
        try
        {
            using (var stream = request.GetRequestStream()) stream.Write(data, 0, data.Length);
            response = (HttpWebResponse)request.GetResponse();
        }
        catch (WebException e)
        {
            response = e.Response as HttpWebResponse;
            if (response == null) throw;
        }
        using (response)
        using (var reader = new StreamReader(response.GetResponseStream()))
        {
            reply = reader.ReadToEnd();
            return (int)response.StatusCode;
        }
    }
}

class HelperService : ServiceBase
{
    Reporter reporter;

    HelperService()
    {
        ServiceName = "TyloBreakHelper";
        CanHandleSessionChangeEvent = CanHandlePowerEvent = CanShutdown = CanStop = true;
    }

    protected override void OnStart(string[] args)
    {
        reporter = new Reporter(DataFolder);
        new Thread(reporter.Run) { IsBackground = true }.Start();
    }

    protected override void OnStop() { reporter.Stop(); }
    protected override void OnShutdown() { reporter.LastWord(false); }

    protected override void OnSessionChange(SessionChangeDescription change)
    {
        switch (change.Reason)
        {
            case SessionChangeReason.SessionLock: reporter.Check("locked"); break;
            case SessionChangeReason.SessionUnlock:
            case SessionChangeReason.SessionLogon: reporter.Check("unlocked"); break;
            case SessionChangeReason.SessionLogoff: reporter.Check("off"); break;
            default: reporter.Check(null); break;
        }
    }

    protected override bool OnPowerEvent(PowerBroadcastStatus status)
    {
        if (status == PowerBroadcastStatus.Suspend) reporter.LastWord(true);
        else reporter.Check(null);
        return true;
    }

    static string DataFolder
    {
        get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "TyloBreakHelper"); }
    }

    static void Main(string[] args)
    {
        // For testing without installing: TyloBreakHelper.exe --console <folder>
        if (args.Length == 2 && args[0] == "--console") new Reporter(args[1]).Run();
        else Run(new HelperService());
    }
}
