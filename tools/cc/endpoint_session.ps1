# endpoint_session.ps1 — list the audio render SESSIONS on one WASAPI endpoint, so a test
# can verify (independently of the app's own self-report) which endpoint a process is
# actually rendering on (ux-004 A1). Pure Core Audio COM, no external tools.
#   powershell -File endpoint_session.ps1 -Id "{0.0.0.00000000}.{guid}"
# Prints one line per session: "<processId> state=<0 inactive|1 active|2 expired> peak=<endpoint peak 0..1>".
# Filter by process id on the caller side. The endpoint `peak` is the whole-endpoint meter
# (all sessions) — a quick "is anything audible here" signal; session STATE is the reliable
# per-process signal (an active render stream is state=1 even when the audio is silent).
param([Parameter(Mandatory)][string]$Id)
$ErrorActionPreference = 'Stop'
$sig = @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class EpSession {
  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumerator {}
  [Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDeviceEnumerator { int EnumAudioEndpoints(int f,int s,out IntPtr c); int GetDefaultAudioEndpoint(int f,int r,out IMMDevice d); int GetDevice([MarshalAs(UnmanagedType.LPWStr)] string id, out IMMDevice d); }
  [Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDevice { int Activate(ref Guid iid,int ctx,IntPtr p,[MarshalAs(UnmanagedType.IUnknown)] out object o); }
  [Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioSessionManager2 { int GetAudioSessionControl(IntPtr g,int f,out IntPtr c); int GetSimpleAudioVolume(IntPtr g,int f,out IntPtr v); int GetSessionEnumerator(out IAudioSessionEnumerator e); }
  [Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioSessionEnumerator { int GetCount(out int c); int GetSession(int i,out IAudioSessionControl2 s); }
  [Guid("bfb7ff88-7239-4fc9-8fa2-07c950be9c6d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioSessionControl2 {
    int GetState(out int s);                                   // IAudioSessionControl
    int GetDisplayName(out IntPtr n); int SetDisplayName(string n,ref Guid c);
    int GetIconPath(out IntPtr p); int SetIconPath(string p,ref Guid c);
    int GetGroupingParam(out Guid g); int SetGroupingParam(ref Guid g,ref Guid c);
    int RegisterAudioSessionNotification(IntPtr n); int UnregisterAudioSessionNotification(IntPtr n);
    int GetSessionIdentifier(out IntPtr id); int GetSessionInstanceIdentifier(out IntPtr id); // IAudioSessionControl2
    int GetProcessId(out uint pid); int IsSystemSoundsSession(); int SetDuckingPreference(bool opt);
  }
  [Guid("C02216F6-8C67-4B5B-9D00-D008E73E0064"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioMeterInformation { int GetPeakValue(out float p); }
  public static string Run(string id) {
    var en = (IMMDeviceEnumerator)(new MMDeviceEnumerator());
    IMMDevice dev; if (en.GetDevice(id, out dev) != 0 || dev == null) return "ERR: no device for id";
    float peak = 0f;
    try { Guid miid = typeof(IAudioMeterInformation).GUID; object mo; dev.Activate(ref miid,1,IntPtr.Zero,out mo); ((IAudioMeterInformation)mo).GetPeakValue(out peak); } catch {}
    Guid iid = typeof(IAudioSessionManager2).GUID; object o; dev.Activate(ref iid,1,IntPtr.Zero,out o);
    var mgr = (IAudioSessionManager2)o; IAudioSessionEnumerator e; mgr.GetSessionEnumerator(out e);
    int n; e.GetCount(out n); var sb = new StringBuilder();
    for (int i=0;i<n;i++){ IAudioSessionControl2 c; if (e.GetSession(i,out c)!=0||c==null) continue;
      int st=-1; c.GetState(out st); uint pid=0; try { c.GetProcessId(out pid); } catch {}
      sb.AppendLine(pid + " state=" + st + " peak=" + peak.ToString("0.0000")); }
    return sb.ToString(); } }
'@
Add-Type -TypeDefinition $sig -Language CSharp
[EpSession]::Run($Id)
