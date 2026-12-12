# 读取/恢复默认扬声器端点的音量与静音状态（WASAPI IAudioEndpointVolume）。
# 用途：网页播放验收前确认「端点没被静音/音量没被拉到 0」——这是页面侧无法感知、
# 却会让「一切正常但听不到」的那一类故障。
# 用法：
#   powershell -File set_endpoint_volume.ps1 -Probe
#   powershell -File set_endpoint_volume.ps1 -Volume 40 -Unmute
param([switch]$Probe, [int]$Volume = -1, [switch]$Unmute)

$code = @"
using System;
using System.Runtime.InteropServices;
[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] public class MMDeviceEnumeratorComObject { }
[ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IMMDeviceEnumerator {
  int NotImpl1();
  int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice ppDevice);
}
[ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IMMDevice {
  int Activate(ref Guid iid, int dwClsCtx, IntPtr p, [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface);
  int OpenPropertyStore(int stgmAccess, out IntPtr ppProperties);
  int GetId([MarshalAs(UnmanagedType.LPWStr)] out string ppstrId);
  int GetState(out int pdwState);
}
[ComImport, Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IAudioEndpointVolume {
  int RegisterControlChangeNotify(IntPtr p);
  int UnregisterControlChangeNotify(IntPtr p);
  int GetChannelCount(out int c);
  int SetMasterVolumeLevel(float f, Guid g);
  int SetMasterVolumeLevelScalar(float f, Guid g);
  int GetMasterVolumeLevel(out float f);
  int GetMasterVolumeLevelScalar(out float f);
  int SetChannelVolumeLevel(uint i, float f, Guid g);
  int SetChannelVolumeLevelScalar(uint i, float f, Guid g);
  int GetChannelVolumeLevel(uint i, out float f);
  int GetChannelVolumeLevelScalar(uint i, out float f);
  int SetMute(bool b, Guid g);
  int GetMute(out bool b);
}
public static class Vol {
  static IAudioEndpointVolume Get(int flow, int role, out string id, out int state) {
    var en = (IMMDeviceEnumerator)new MMDeviceEnumeratorComObject();
    IMMDevice dev; en.GetDefaultAudioEndpoint(flow, role, out dev);
    dev.GetId(out id); dev.GetState(out state);
    var iid = typeof(IAudioEndpointVolume).GUID;
    object o; dev.Activate(ref iid, 1, IntPtr.Zero, out o);
    return (IAudioEndpointVolume)o;
  }
  public static string Probe(int flow, int role) {
    string id; int state;
    var v = Get(flow, role, out id, out state);
    float s; v.GetMasterVolumeLevelScalar(out s);
    bool m; v.GetMute(out m);
    int ch; v.GetChannelCount(out ch);
    return string.Format("{0} | state={1} channels={2} volume={3:P0} muted={4}", id, state, ch, s, m);
  }
  public static string Apply(int flow, int role, float volume, bool unmute) {
    string id; int state;
    var v = Get(flow, role, out id, out state);
    if (unmute) v.SetMute(false, Guid.Empty);
    if (volume >= 0f) v.SetMasterVolumeLevelScalar(volume, Guid.Empty);
    float s; v.GetMasterVolumeLevelScalar(out s);
    bool m; v.GetMute(out m);
    return string.Format("{0} | volume={1:P0} muted={2}", id, s, m);
  }
}
"@
Add-Type -TypeDefinition $code

if ($Probe) {
  "Render default : " + [Vol]::Probe(0, 0)
  "Render comm    : " + [Vol]::Probe(0, 2)
  exit 0
}
$scalar = if ($Volume -ge 0) { [float]($Volume / 100.0) } else { -1.0 }
"Before: " + [Vol]::Probe(0, 0)
"After : " + [Vol]::Apply(0, 0, $scalar, [bool]$Unmute)
