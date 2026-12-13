# endpoint_vol.ps1 - get/set a WASAPI endpoint's master volume scalar + mute, by device id.
#   powershell -File endpoint_vol.ps1 -Id "{0.0.0...}.{guid}" [-Set 1.0] [-Unmute]
# Prints "<scalar> mute=<0|1>" after any change. Pure Core Audio COM, no external tools.
param(
  [Parameter(Mandatory)][string]$Id,
  [double]$Set = -1,
  [switch]$Unmute
)
$ErrorActionPreference = 'Stop'
$sig = @'
using System;
using System.Runtime.InteropServices;
public static class EpVol {
  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumerator {}
  [Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDeviceEnumerator {
    int EnumAudioEndpoints(int f,int s,out IntPtr c);
    int GetDefaultAudioEndpoint(int f,int r,out IMMDevice d);
    int GetDevice([MarshalAs(UnmanagedType.LPWStr)] string id, out IMMDevice d);
  }
  [Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDevice {
    int Activate(ref Guid iid,int ctx,IntPtr p,[MarshalAs(UnmanagedType.IUnknown)] out object o);
  }
  [Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioEndpointVolume {
    int RegisterControlChangeNotify(IntPtr n); int UnregisterControlChangeNotify(IntPtr n);
    int GetChannelCount(out int c);
    int SetMasterVolumeLevel(float d,ref Guid e); int SetMasterVolumeLevelScalar(float d,ref Guid e);
    int GetMasterVolumeLevel(out float d); int GetMasterVolumeLevelScalar(out float d);
    int SetChannelVolumeLevel(int i,float d,ref Guid e); int SetChannelVolumeLevelScalar(int i,float d,ref Guid e);
    int GetChannelVolumeLevel(int i,out float d); int GetChannelVolumeLevelScalar(int i,out float d);
    int SetMute(bool m,ref Guid e); int GetMute(out bool m);
  }
  public static string Run(string id, double set, bool unmute) {
    var en = (IMMDeviceEnumerator)(new MMDeviceEnumerator());
    IMMDevice dev; en.GetDevice(id, out dev);
    Guid iid = typeof(IAudioEndpointVolume).GUID; object o;
    dev.Activate(ref iid, 1, IntPtr.Zero, out o);
    var v = (IAudioEndpointVolume)o; Guid ctx = Guid.Empty;
    if (set >= 0) v.SetMasterVolumeLevelScalar((float)set, ref ctx);
    if (unmute) v.SetMute(false, ref ctx);
    float s; v.GetMasterVolumeLevelScalar(out s); bool m; v.GetMute(out m);
    return s.ToString("R") + " mute=" + (m?1:0);
  }
}
'@
Add-Type -TypeDefinition $sig -Language CSharp
[EpVol]::Run($Id, $Set, [bool]$Unmute)
