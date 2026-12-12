# 读取/修正「指定进程在指定渲染端点上的会话音量与静音」。
# 目的：定位并修复「浏览器在播、扬声器没声」——Windows 的每应用×每设备音量是
# 页面完全看不到的一层；Chrome 在 Realtek 上被单独静音时，波形照走却完全没有声音。
# 用法：
#   powershell -File fix_app_session_volume.ps1 -List
#   powershell -File fix_app_session_volume.ps1 -Process chrome -Volume 100 -Unmute
param([switch]$List, [string]$Process = "chrome", [int]$Volume = -1, [switch]$Unmute)

$code = @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] public class MMDeviceEnumeratorComObject { }
[ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IMMDeviceEnumerator {
  int EnumAudioEndpoints(int flow, int mask, out IMMDeviceCollection c);
  int GetDefaultAudioEndpoint(int flow, int role, out IMMDevice d);
}
[ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IMMDeviceCollection { int GetCount(out int c); int Item(int i, out IMMDevice d); }
[ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IMMDevice {
  int Activate(ref Guid iid, int ctx, IntPtr p, [MarshalAs(UnmanagedType.IUnknown)] out object o);
  int OpenPropertyStore(int stgm, out IntPtr ps);
  int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);
  int GetState(out int state);
}
[ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IAudioSessionManager2 {
  int GetAudioSessionControl(IntPtr g, int f, out IntPtr c);
  int GetSimpleAudioVolume(IntPtr g, int f, out IntPtr v);
  int GetSessionEnumerator(out IAudioSessionEnumerator e);
}
[ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IAudioSessionEnumerator { int GetCount(out int c); int GetSession(int i, out IAudioSessionControl2 s); }
// 完整 vtable：1 GetState,2 GetDisplayName,3 SetDisplayName,4 GetIconPath,5 SetIconPath,
// 6 GetGroupingParam,7 SetGroupingParam,8 RegisterNotification,9 UnregisterNotification,
// 10 GetSessionIdentifier,11 GetSessionInstanceIdentifier,12 GetProcessId,
// 13 IsSystemSoundsSession,14 SetDuckingPreference
[ComImport, Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IAudioSessionControl2 {
  int GetState(out int state);
  int GetDisplayName([MarshalAs(UnmanagedType.LPWStr)] out string name);
  int SetDisplayName([MarshalAs(UnmanagedType.LPWStr)] string name, Guid ctx);
  int GetIconPath([MarshalAs(UnmanagedType.LPWStr)] out string path);
  int SetIconPath([MarshalAs(UnmanagedType.LPWStr)] string path, Guid ctx);
  int GetGroupingParam(out Guid g);
  int SetGroupingParam(ref Guid g, Guid ctx);
  int RegisterAudioSessionNotification(IntPtr n);
  int UnregisterAudioSessionNotification(IntPtr n);
  int GetSessionIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string id);
  int GetSessionInstanceIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string id);
  int GetProcessId(out int pid);
  int IsSystemSoundsSession();
  int SetDuckingPreference(bool optOut);
}
[ComImport, Guid("87CE5498-68D6-44E5-9215-6DA47EF883D8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface ISimpleAudioVolume {
  int SetMasterVolume(float v, Guid ctx);
  int GetMasterVolume(out float v);
  int SetMute(bool mute, Guid ctx);
  int GetMute(out bool mute);
}

public static class AppVol {
  static ISimpleAudioVolume AsVolume(object sessionObj) {
    IntPtr unk = Marshal.GetIUnknownForObject(sessionObj);
    try {
      var iid = typeof(ISimpleAudioVolume).GUID;
      IntPtr p;
      int hr = Marshal.QueryInterface(unk, ref iid, out p);
      if (hr != 0) return null;
      try { return (ISimpleAudioVolume)Marshal.GetObjectForIUnknown(p); }
      finally { Marshal.Release(p); }
    } finally { Marshal.Release(unk); }
  }
  public static List<string> Rows(string onlyProc, int newVolume, bool unmute) {
    var rows = new List<string>();
    var en = (IMMDeviceEnumerator)new MMDeviceEnumeratorComObject();
    IMMDeviceCollection col; en.EnumAudioEndpoints(0, 1, out col);
    int n; col.GetCount(out n);
    for (int i = 0; i < n; i++) {
      IMMDevice dev; col.Item(i, out dev);
      string id; dev.GetId(out id);
      var iid = typeof(IAudioSessionManager2).GUID;
      object o;
      if (dev.Activate(ref iid, 1, IntPtr.Zero, out o) != 0) continue;
      IAudioSessionEnumerator se;
      ((IAudioSessionManager2)o).GetSessionEnumerator(out se);
      int cnt; se.GetCount(out cnt);
      for (int j = 0; j < cnt; j++) {
        IAudioSessionControl2 ctl; se.GetSession(j, out ctl);
        int pid; ctl.GetProcessId(out pid);
        string proc;
        try { proc = System.Diagnostics.Process.GetProcessById(pid).ProcessName; } catch { proc = "pid" + pid; }
        var vol = AsVolume(ctl);
        float v = -1f; bool m = false; bool changed = false;
        if (vol != null) {
          vol.GetMasterVolume(out v); vol.GetMute(out m);
          if (onlyProc != null && string.Equals(proc, onlyProc, StringComparison.OrdinalIgnoreCase)) {
            if (unmute && m) { vol.SetMute(false, Guid.Empty); changed = true; }
            if (newVolume >= 0) { vol.SetMasterVolume(newVolume / 100f, Guid.Empty); changed = true; }
            vol.GetMasterVolume(out v); vol.GetMute(out m);
          }
        }
        rows.Add(string.Format("endpoint={0} pid={1} proc={2} vol={3:P0} mute={4}{5}",
                               id.Substring(id.Length - 40), pid, proc, v, m,
                               changed ? "  <== CHANGED" : ""));
      }
    }
    return rows;
  }
}
"@
Add-Type -TypeDefinition $code

if ($List) {
  [AppVol]::Rows($null, -1, $false) | ForEach-Object { $_ }
} else {
  [AppVol]::Rows($Process, $Volume, [bool]$Unmute) | ForEach-Object { $_ }
}
