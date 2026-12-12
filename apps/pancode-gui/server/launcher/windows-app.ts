// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { DISCONNECTED_TITLE } from "../../contracts/runtime.js";

/** Windows shell identity shared by the Start Menu entry and the hosted Chromium window. */
export const windowsIdentitySource = `using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Collections.Generic;
public static class PancodeIdentity {
    [StructLayout(LayoutKind.Sequential, Pack=4)] public struct Key {
        public Guid format;
        public uint id;
        public Key(uint n) {
            format=new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3");
            id=n;
        }
        public Key(Guid fmt,uint n) {
            format=fmt;
            id=n;
        }
    }
    [StructLayout(LayoutKind.Explicit, Size=24)] public struct Variant {
        [FieldOffset(0)] public ushort type;
        [FieldOffset(8)] public IntPtr value;
        [FieldOffset(8)] public short boolVal;
    }
    [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)] public interface Store {
        [PreserveSig] int GetCount(out uint count);
        [PreserveSig] int GetAt(uint i, out Key key);
        [PreserveSig] int GetValue(ref Key key, out Variant value);
        [PreserveSig] int SetValue(ref Key key, ref Variant value);
        [PreserveSig] int Commit();
    }
    [ComImport, Guid("000214F9-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)] public interface IShellLinkW {
        void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszFile, int cchMaxPath, IntPtr pfd, uint fFlags);
        void GetIDList(out IntPtr ppidl);
        void SetIDList(IntPtr pidl);
        void GetDescription([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszName, int cchMaxName);
        void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string pszName);
        void GetWorkingDirectory([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszDir, int cchMaxPath);
        void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string pszDir);
        void GetArguments([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszArgs, int cchMaxPath);
        void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string pszArgs);
        void GetHotkey(out short pwHotkey);
        void SetHotkey(short wHotkey);
        void GetShowCmd(out int piShowCmd);
        void SetShowCmd(int iShowCmd);
        void GetIconLocation([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszIconPath, int cchIconPath, out int piIcon);
        void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string pszIconPath, int iIcon);
        void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string pszPathRel, uint dwReserved);
        void Resolve(IntPtr hwnd, uint fFlags);
        void SetPath([MarshalAs(UnmanagedType.LPWStr)] string pszFile);
    }
    [ComImport, Guid("92CA9DCD-5622-4BBA-A805-5E9F541BD8C9"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)] public interface IObjectArray {
        void GetCount(out uint pcObjects);
        void GetAt(uint uiIndex, ref Guid riid, [MarshalAs(UnmanagedType.Interface)] out object ppv);
    }
    [ComImport, Guid("5632B1A4-E38A-400A-928A-D4CD63230295"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)] public interface IObjectCollection {
        void GetCount(out uint pcObjects);
        void GetAt(uint uiIndex, ref Guid riid, [MarshalAs(UnmanagedType.Interface)] out object ppv);
        void AddObject([MarshalAs(UnmanagedType.IUnknown)] object punk);
        void AddFromArray(IObjectArray poaSource);
        void RemoveObjectAt(uint uiIndex);
        void Clear();
    }
    [ComImport, Guid("6332DEBF-87B5-4670-90C0-5E57B408A49E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)] public interface ICustomDestinationList {
        void SetAppID([MarshalAs(UnmanagedType.LPWStr)] string pszAppID);
        void BeginList(out uint pcMinSlots, ref Guid riid, [MarshalAs(UnmanagedType.Interface)] out object ppv);
        void AppendCategory([MarshalAs(UnmanagedType.LPWStr)] string pszCategory, IObjectArray poa);
        void AppendKnownCategory(int category);
        void AddUserTasks(IObjectArray poaItems);
        void CommitList();
        void GetRemovedDestinations(ref Guid riid, [MarshalAs(UnmanagedType.Interface)] out object ppv);
        void DeleteList([MarshalAs(UnmanagedType.LPWStr)] string pszAppID);
        void AbortList();
    }
    [DllImport("shell32.dll", CharSet=CharSet.Unicode, PreserveSig=false)] static extern void SHGetPropertyStoreFromParsingName(string path, IntPtr context, uint flags, ref Guid iid, out Store store);
    [DllImport("shell32.dll", PreserveSig=false)] static extern void SHGetPropertyStoreForWindow(IntPtr window, ref Guid iid, out Store store);
    [DllImport("ole32.dll")] static extern int PropVariantClear(ref Variant value);
    delegate bool Visit(IntPtr window, IntPtr state);
    [DllImport("user32.dll")] static extern bool EnumWindows(Visit visit, IntPtr state);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder name, int size);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int size);
    public static string Title(long handle) {
        var text=new StringBuilder(512);
        GetWindowText(new IntPtr(handle),text,text.Capacity);
        return text.ToString();
    }
    [DllImport("shell32.dll",CharSet=CharSet.Unicode)] static extern IntPtr CommandLineToArgvW(string command,out int count);
    [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr memory);
    public static bool UsesProfile(string command,string profile) {
        if(String.IsNullOrEmpty(command)) return false;
        int count;
        var args=CommandLineToArgvW(command,out count);
        if(args==IntPtr.Zero) return false;
        try {
            for(int i=0;i<count;i++) if(String.Equals(Marshal.PtrToStringUni(Marshal.ReadIntPtr(args,i*IntPtr.Size)),"--user-data-dir="+profile,StringComparison.OrdinalIgnoreCase)) return true;
            return false;
        }
        finally {
            LocalFree(args);
        }
    }
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern void SwitchToThisWindow(IntPtr window,bool altTab);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr window,int command);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr window,uint message,IntPtr wParam,IntPtr lParam);
    public static void Focus(long handle) {
        var window=new IntPtr(handle);
        ShowWindow(window,9);
        if(GetForegroundWindow()!=window) {
            SwitchToThisWindow(window,true);
            System.Threading.Thread.Sleep(300);
        }
    }
    public static void Close(long handle) {
        PostMessage(new IntPtr(handle),0x0010,IntPtr.Zero,IntPtr.Zero);
    }
    public static void Minimize(long handle) {
        ShowWindow(new IntPtr(handle),6);
    }
    public static IntPtr Window(int pid) {
        IntPtr result=IntPtr.Zero;
        EnumWindows((window,state)=> {
            uint owner; GetWindowThreadProcessId(window,out owner); if(owner==(uint)pid && IsWindowVisible(window)) {
                var name=new StringBuilder(128); GetClassName(window,name,128); if(name.ToString()=="Chrome_WidgetWin_1") {
                    result=window;return false;
                }
            }
            return true;
        }
        ,IntPtr.Zero);
        return result;
    }
    public static long[] Windows(int pid) {
        var result=new List<long>();
        EnumWindows((window,state)=> {
            uint owner; GetWindowThreadProcessId(window,out owner); if(owner==(uint)pid && IsWindowVisible(window)) {
                var name=new StringBuilder(128); GetClassName(window,name,128); if(name.ToString()=="Chrome_WidgetWin_1") result.Add(window.ToInt64());
            }
            return true;
        }
        ,IntPtr.Zero);
        return result.ToArray();
    }
    static void SetKey(Store store,Key key,string text) {
        var value=new Variant {
            type=31,value=Marshal.StringToCoTaskMemUni(text)
        };
        try {
            int result=store.SetValue(ref key,ref value);
            if(result<0) throw new Exception("Windows shell property "+key.id+" failed ("+text.Length+" characters): "+Marshal.GetExceptionForHR(result).Message);
        }
        finally {
            PropVariantClear(ref value);
        }
    }
    static void SetBoolKey(Store store,Key key,bool flag) {
        var value=new Variant {
            type=11,boolVal=(short)(flag ? -1 : 0)
        };
        int result=store.SetValue(ref key,ref value);
        if(result<0) Marshal.ThrowExceptionForHR(result);
    }
    static void Set(Store store,uint id,string text) {
        SetKey(store,new Key(id),text);
    }
    static string Get(Store store,uint id) {
        var key=new Key(id);
        Variant value;
        Marshal.ThrowExceptionForHR(store.GetValue(ref key,out value));
        try {
            return value.type==31 ? Marshal.PtrToStringUni(value.value) : "";
        }
        finally {
            PropVariantClear(ref value);
        }
    }
    public static string WindowId(long window) {
        var iid=typeof(Store).GUID;
        Store store;
        SHGetPropertyStoreForWindow(new IntPtr(window),ref iid,out store);
        try {
            return Get(store,5);
        }
        finally {
            Marshal.ReleaseComObject(store);
        }
    }
    public static void SetWindow(long window,string id,string command,string icon) {
        var iid=typeof(Store).GUID;
        Store store;
        SHGetPropertyStoreForWindow(new IntPtr(window),ref iid,out store);
        try {
            Set(store,2,command);
            Set(store,3,icon);
            Set(store,4,"PanCode");
            Set(store,5,id);
        }
        finally {
            Marshal.ReleaseComObject(store);
        }
    }
    public static void SetShortcut(string file,string id) {
        var iid=typeof(Store).GUID;
        Store store;
        SHGetPropertyStoreFromParsingName(file,IntPtr.Zero,2,ref iid,out store);
        try {
            Set(store,5,id);
            Marshal.ThrowExceptionForHR(store.Commit());
        }
        finally {
            Marshal.ReleaseComObject(store);
        }
    }
    static IShellLinkW MakeJumpLink(string title,string target,string args,string description,string iconPath) {
        var link=(IShellLinkW)Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("00021401-0000-0000-C000-000000000046")));
        link.SetPath(target);
        link.SetArguments(args ?? "");
        link.SetDescription(description ?? title);
        link.SetShowCmd(7);
        if(!String.IsNullOrEmpty(iconPath)) link.SetIconLocation(iconPath,0);
        var store=(Store)link;
        SetKey(store,new Key(new Guid("F29F85E0-4FF9-1068-AB91-08002B27B3D9"),2),title);
        Marshal.ThrowExceptionForHR(store.Commit());
        return link;
    }
    static IShellLinkW MakeJumpSeparator() {
        var link=(IShellLinkW)Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("00021401-0000-0000-C000-000000000046")));
        var store=(Store)link;
        SetBoolKey(store,new Key(6),true);
        Marshal.ThrowExceptionForHR(store.Commit());
        return link;
    }
    public static void SetJumpList(
        string appId,
        string[] taskTitles,string[] taskTargets,string[] taskArgs,string[] taskDescs,string[] taskIcons,
        string[] recentTitles,string[] recentTargets,string[] recentArgs,string[] recentDescs,string[] recentIcons
    ) {
        var list=(ICustomDestinationList)Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("77F10CF0-3DB5-4966-B520-B7C54FD35ED6")));
        IObjectCollection tasks=null;
        object removed=null;
        bool begun=false;
        try {
            list.SetAppID(appId);
            uint minSlots;
            var iid=typeof(IObjectArray).GUID;
            list.BeginList(out minSlots,ref iid,out removed);
            begun=true;
            int taskCount=taskTitles==null ? 0 : taskTitles.Length;
            int recentCount=recentTitles==null ? 0 : recentTitles.Length;
            if(taskCount>0 && (taskTargets==null || taskArgs==null || taskDescs==null || taskIcons==null ||
                taskTargets.Length!=taskCount || taskArgs.Length!=taskCount || taskDescs.Length!=taskCount || taskIcons.Length!=taskCount))
                throw new ArgumentException("Jump list task arrays must have matching lengths.");
            if(recentCount>0 && (recentTargets==null || recentArgs==null || recentDescs==null || recentIcons==null ||
                recentTargets.Length!=recentCount || recentArgs.Length!=recentCount || recentDescs.Length!=recentCount || recentIcons.Length!=recentCount))
                throw new ArgumentException("Jump list recent arrays must have matching lengths.");
            if(taskCount>0 || recentCount>0) {
                tasks=(IObjectCollection)Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("2D3468C1-36A7-43B6-AC24-D3F02FD9607A")));
                for(int i=0;i<taskCount;i++) {
                    var link=MakeJumpLink(taskTitles[i],taskTargets[i],taskArgs[i],taskDescs[i],taskIcons[i]);
                    tasks.AddObject(link);
                    Marshal.ReleaseComObject(link);
                }
                int maxRecent=Math.Min(recentCount,5);
                if(maxRecent>0) {
                    if(taskCount>0) {
                        var sep=MakeJumpSeparator();
                        tasks.AddObject(sep);
                        Marshal.ReleaseComObject(sep);
                    }
                    for(int i=0;i<maxRecent;i++) {
                        var link=MakeJumpLink(recentTitles[i],recentTargets[i],recentArgs[i],recentDescs[i],recentIcons[i]);
                        tasks.AddObject(link);
                        Marshal.ReleaseComObject(link);
                    }
                }
                list.AddUserTasks((IObjectArray)tasks);
            }
            list.CommitList();
            begun=false;
        }
        catch {
            if(begun) { try { list.AbortList(); } catch {} }
            throw;
        }
        finally {
            if(tasks!=null) Marshal.ReleaseComObject(tasks);
            if(removed!=null) Marshal.ReleaseComObject(removed);
            Marshal.ReleaseComObject(list);
        }
    }
    public static void DeleteJumpList(string appId) {
        var list=(ICustomDestinationList)Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("77F10CF0-3DB5-4966-B520-B7C54FD35ED6")));
        try {
            list.DeleteList(appId);
        }
        finally {
            Marshal.ReleaseComObject(list);
        }
    }
}
`;

/** Values are forwarded by runWindowsPowerShell; neither URLs nor paths become PowerShell code. */
export const windowsAppScript = String.raw`
$ErrorActionPreference='Stop'
Add-Type -Path (Join-Path $PSScriptRoot 'identity.cs')
$id=[IO.File]::ReadAllText((Join-Path $PSScriptRoot 'app-id')).Trim()
$mutex=New-Object System.Threading.Mutex($false,('Local\Pancode.'+$id))
$acquired=$false
try {
 try { $acquired=$mutex.WaitOne(30000) } catch [System.Threading.AbandonedMutexException] { $acquired=$true }
 if(-not $acquired) { throw 'Another PanCode launch is still in progress. Retry after it finishes.' }
$profile=Join-Path $PSScriptRoot 'browser'
$browser=@(
 'C:\Program Files\Google\Chrome\Application\chrome.exe',
 'C:\Program Files (x86)\Google\Chrome\Application\chrome.exe',
 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe',
 'C:\Program Files\Microsoft\Edge\Application\msedge.exe'
) | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if (-not $browser) { throw 'PanCode needs Chrome or Edge to open its desktop window.' }
$url=[Uri]$env:PANCODE_WIN_URL
if ($url.Scheme -ne 'http' -or $url.Host -ne '127.0.0.1') { throw 'PanCode refused a non-local desktop address.' }
# Chromium derives its installed app id by hashing the stable manifest identity twice.
$manifestId=$url.GetLeftPart([UriPartial]::Authority)+'/'
$sha=[Security.Cryptography.SHA256]::Create()
try { $digest=$sha.ComputeHash($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($manifestId))) } finally { $sha.Dispose() }
$pwaId=-join ($digest[0..15] | ForEach-Object { [char](97+($_ -shr 4)); [char](97+($_ -band 15)) })
# The browser's OS integration icon exists even when an older PanCode shortcut keeps its name.
$pwaIcon=Join-Path $profile ('Default\Web Applications\_crx_'+$pwaId+'\PanCode.ico')
$installed=Test-Path -LiteralPath $pwaIcon
$mode=if($installed) { 'pwa' } else { 'app' }
$name=[IO.Path]::GetFileName($browser)
function AppWindows {
 $found=@()
 foreach($p in (Get-CimInstance Win32_Process -Filter ("name='" + $name + "'") | Where-Object { $_.CommandLine -and [PancodeIdentity]::UsesProfile($_.CommandLine,$profile) -and -not $_.CommandLine.Contains('--type=') })) { $found += [PancodeIdentity]::Windows($p.ProcessId) }
 return $found
}
$existing=@(AppWindows)
$link=Join-Path $PSScriptRoot 'last-link'
$modeFile=Join-Path $PSScriptRoot 'last-window-mode'
$sameMode=(Test-Path -LiteralPath $modeFile) -and [IO.File]::ReadAllText($modeFile) -eq $mode
# Each link carries a fresh single-use ticket, so the window is matched by its address alone. Only the app
# knows whether a window still holds a connection; one left by a restarted server cannot reconnect and titles
# itself as not connected, so the app's live answer may come from another client and never focuses that one.
$address=$url.GetLeftPart([UriPartial]::Authority)
$connected=@($existing | Where-Object { -not [PancodeIdentity]::Title($_).Contains('${DISCONNECTED_TITLE}') })
$newWindow=$env:PANCODE_WIN_NEW_WINDOW -eq '1'
$sameAddress=(Test-Path -LiteralPath $link) -and [IO.File]::ReadAllText($link) -eq $address
if(-not $newWindow -and $env:PANCODE_WIN_LIVE -eq '1' -and $sameMode -and $connected.Count -gt 0 -and $sameAddress) {
 [PancodeIdentity]::Focus($connected[0]); [Console]::Write('focused'); return
}
if($existing.Count -gt 0) {
 $toClose=if($newWindow -and $sameMode -and $sameAddress){ @($existing | Where-Object { [PancodeIdentity]::Title($_).Contains('${DISCONNECTED_TITLE}') }) } else { $existing }
 if($toClose.Count -gt 0) {
  # A changed port or credential cannot reconnect the old window. Close only this owned profile's stale windows.
  foreach($w in $toClose) { [PancodeIdentity]::Close($w) }
  for($i=0; $i -lt 30 -and (@(AppWindows | Where-Object { $toClose -contains $_ }).Count -gt 0); $i++) { Start-Sleep -Milliseconds 200 }
  if(@(AppWindows | Where-Object { $toClose -contains $_ }).Count -gt 0) { throw 'Close the previous PanCode window, then reopen the app to reconnect.' }
 }
}
$before=@(AppWindows)
$arguments='"--user-data-dir=' + $profile + '" --no-first-run --no-default-browser-check --disable-background-mode'
if($newWindow) { $arguments += ' --new-window' }
if($installed) {
 $arguments += ' --profile-directory=Default --app-id='+$pwaId+' "--app-launch-url-for-shortcuts-menu-item='+$url.AbsoluteUri+'"'
} else {
 $arguments += ' "--app='+$url.AbsoluteUri+'"'
}
Start-Process -FilePath $browser -ArgumentList $arguments
$window=$null
$name=[IO.Path]::GetFileName($browser)
for($i=0; $i -lt 40 -and $null -eq $window; $i++) {
 Start-Sleep -Milliseconds 200
 foreach($w in @(AppWindows)) {
  if($before -notcontains $w) { $window=$w; break }
 }
}
if($null -eq $window) { throw 'The PanCode desktop window did not appear.' }
$relaunch='C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe -NoP -W Hidden -EP Bypass -File "' + (Join-Path $PSScriptRoot 'open.ps1') + '"'
$id=[IO.File]::ReadAllText((Join-Path $PSScriptRoot 'app-id')).Trim()
foreach($p in (Get-CimInstance Win32_Process -Filter ("name='" + $name + "'") | Where-Object { [PancodeIdentity]::UsesProfile($_.CommandLine,$profile) -and -not $_.CommandLine.Contains('--type=') })) { foreach($w in [PancodeIdentity]::Windows($p.ProcessId)) { [PancodeIdentity]::SetWindow($w,$id,$relaunch,$env:PANCODE_WIN_ICON) } }
[IO.File]::WriteAllText($link,$address)
[IO.File]::WriteAllText($modeFile,$mode)
} finally { if($acquired) { $mutex.ReleaseMutex() }; $mutex.Dispose() }

`;
