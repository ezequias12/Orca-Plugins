// Puente liviano de Windows en C# (.NET Framework 4, C# 5, sin paquetes NuGet ni System.Web.Extensions).
// Un solo proceso compartido para musica (SMTC) y metricas de sistema (red, disco E/S, GPU NVML y procesos).
// Protocolo JSONL: un comando JSON por linea en stdin, una respuesta JSON por linea en stdout.
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Windows.Foundation;
using Windows.Media;
using Windows.Media.Control;
using Windows.Storage.Streams;

internal static class Program
{
    private static readonly long EpochTicks = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc).Ticks;
    private static readonly StringBuilder OutBuf = new StringBuilder(16384);
    private static GlobalSystemMediaTransportControlsSessionManager manager;
    private static bool hasManagerSessionsHandler = false;
    private static int sessionsDirty = 1;
    private static int pollCounter = 0;
    private static readonly List<TrackedSession> TrackedSessions = new List<TrackedSession>();

    // Cache LRU de caratulas (maximo 32): coincide con la politica LRU del cliente Node.
    private static readonly Dictionary<string, string> ThumbCache = new Dictionary<string, string>();
    private static readonly LinkedList<string> ThumbCacheLru = new LinkedList<string>();
    private static readonly Dictionary<string, LinkedListNode<string>> ThumbCacheNodes = new Dictionary<string, LinkedListNode<string>>();

    private static readonly HashSet<string> SentThumbs = new HashSet<string>();
    private static readonly LinkedList<string> SentThumbLru = new LinkedList<string>();
    private static readonly Dictionary<string, LinkedListNode<string>> SentThumbNodes = new Dictionary<string, LinkedListNode<string>>();

    private sealed class TrackedSession
    {
        public string Sid = "";
        public string AppId = "";
        public GlobalSystemMediaTransportControlsSession Session;
        public TypedEventHandler<GlobalSystemMediaTransportControlsSession, MediaPropertiesChangedEventArgs> PropsHandler;
        public int PropsDirty = 1;
        public bool HasMediaProps = false;
        public string Title = "";
        public string Artist = "";
        public string Album = "";
        public string ThumbBaseKey = "";
        public double LastDurationSec = -1.0;
        public long LastPropsReadTicks = 0;
        public long ForcePropsUntilTicks = 0;
    }

    // -------------------------------------------------------------------------
    // Audio por aplicacion (Core Audio: mezclador de volumen de Windows)
    // Interop clasico de .NET Framework 4 / C# 5, sin paquetes.
    // -------------------------------------------------------------------------

    private static readonly Guid CLSID_MMDeviceEnumerator = new Guid("BCDE0395-E52F-467C-8E3D-C4579291692E");
    private const int CLSCTX_ALL = 23;

    [DllImport("ole32.dll")]
    private static extern int CoCreateInstance(
        ref Guid rclsid,
        IntPtr pUnkOuter,
        int dwClsContext,
        ref Guid riid,
        [MarshalAs(UnmanagedType.IUnknown)] out object ppv);

    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMMDeviceEnumerator
    {
        int EnumAudioEndpoints(int dataFlow, int stateMask, out IntPtr devices);
        int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice device);
    }

    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMMDevice
    {
        int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object iface);
    }

    [ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioSessionManager2
    {
        int GetAudioSessionControl(IntPtr audioSessionGuid, int streamFlags, out IntPtr sessionControl);
        int GetSimpleAudioVolume(IntPtr audioSessionGuid, int streamFlags, out IntPtr audioVolume);
        int GetSessionEnumerator(out IAudioSessionEnumerator sessionEnum);
        int RegisterSessionNotification(IntPtr notification);
        int UnregisterSessionNotification(IntPtr notification);
        int RegisterDuckNotification(IntPtr sessionId, IntPtr notification);
        int UnregisterDuckNotification(IntPtr notification);
    }

    [ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioSessionEnumerator
    {
        int GetCount(out int sessionCount);
        int GetSession(int sessionIndex, [MarshalAs(UnmanagedType.IUnknown)] out object sessionControl);
    }

    [ComImport, Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioSessionControl2
    {
        int GetState(out int state);
        int GetDisplayName([MarshalAs(UnmanagedType.LPWStr)] out string name);
        int SetDisplayName([MarshalAs(UnmanagedType.LPWStr)] string value, IntPtr eventContext);
        int GetIconPath([MarshalAs(UnmanagedType.LPWStr)] out string path);
        int SetIconPath([MarshalAs(UnmanagedType.LPWStr)] string value, IntPtr eventContext);
        int GetGroupingParam(out Guid groupingParam);
        int SetGroupingParam(ref Guid groupingParam, IntPtr eventContext);
        int RegisterAudioSessionNotification(IntPtr notification);
        int UnregisterAudioSessionNotification(IntPtr notification);
        int GetSessionIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string id);
        int GetSessionInstanceIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string instanceId);
        int GetProcessId(out uint pid);
        int IsSystemSoundsSession();
        int SetDuckingPreference(bool optOut);
    }

    [ComImport, Guid("87CE5498-68D6-44E5-9215-6DA47EF883D8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface ISimpleAudioVolume
    {
        int SetMasterVolume(float level, IntPtr eventContext);
        int GetMasterVolume(out float level);
        int SetMute(bool mute, IntPtr eventContext);
        int GetMute(out bool mute);
    }

    private sealed class AudioSessionEntry
    {
        public object ComObject;
        public ISimpleAudioVolume Volume;
        public uint Pid;
        public int State;
        public string ExeStem = "";
        public string PackageFamily = "";
        public string SessionInstance = "";
        public float Level = 0f;
        public bool Muted = false;
    }

    private sealed class AudioAppIdentity
    {
        public string PackageFamily = "";
        public string ExeStem = "";
        public string AumidApp = "";
    }

    // Buffer reutilizable para NtQuerySystemInformation (evita asignaciones por tick).
    private static IntPtr procBuffer = IntPtr.Zero;
    private static int procBufferSize = 0;

    // Cache de unidades fisicas activas para IOCTL_DISK_PERFORMANCE.
    private static int[] cachedDrives = null;
    private static long cachedDrivesAt = 0;
    private static readonly byte[] DiskPerfBuf = new byte[128];

    // Estado GPU generica WDDM (DXGI + D3DKMTQueryStatistics + PDH ingles para cualquier fabricante:
    // Qualcomm Adreno, Intel UHD/Iris/Arc, AMD Radeon, NVIDIA sin NVML).
    private static bool genericGpuChecked = false;
    private static bool genericGpuReady = false;
    private static long genericGpuRetryAfterTicks = 0;
    private static string genericGpuFilterKey = "";
    private static string genericGpuName = "";
    private static uint genericGpuLuidLow = 0;
    private static int genericGpuLuidHigh = 0;
    private static ulong genericGpuDedicatedTotal = 0;
    private static ulong genericGpuSharedLimit = 0;
    private static bool genericGpuIntegrated = false;
    private static bool genericGpuUseD3d = false;
    private static long[] genericGpuPrevNodes = null;
    private static long genericGpuPrevTicks = 0;
    private static IntPtr genericPdhQuery = IntPtr.Zero;
    private static IntPtr genericPdhDedCounter = IntPtr.Zero;
    private static IntPtr genericPdhShrCounter = IntPtr.Zero;
    private static IntPtr genericPdhEngCounter = IntPtr.Zero;
    private static bool genericPdhPrimed = false;
    private static readonly byte[] D3dQueryBuf = new byte[1024];

    private const ulong INTEGRATED_DEDICATED_THRESHOLD = 512UL * 1024UL * 1024UL;
    private const uint DXGI_ADAPTER_FLAG_SOFTWARE = 2;
    private const uint PDH_FMT_DOUBLE = 0x00000200;
    private const uint PDH_FMT_NOCAP100 = 0x00008000;
    private const uint PDH_MORE_DATA = 0x800007D2;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct DXGI_ADAPTER_DESC1
    {
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)]
        public string Description;
        public uint VendorId;
        public uint DeviceId;
        public uint SubSysId;
        public uint Revision;
        public UIntPtr DedicatedVideoMemory;
        public UIntPtr DedicatedSystemMemory;
        public UIntPtr SharedSystemMemory;
        public uint AdapterLuidLow;
        public int AdapterLuidHigh;
        public uint Flags;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PDH_FMT_COUNTERVALUE_DOUBLE
    {
        public uint CStatus;
        public uint Padding;
        public double DoubleValue;
    }

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate uint ComReleaseFn(IntPtr obj);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int DxgiEnumAdapters1Fn(IntPtr factory, uint index, out IntPtr adapter);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int DxgiGetDesc1Fn(IntPtr adapter, out DXGI_ADAPTER_DESC1 desc);

    [DllImport("dxgi.dll")]
    private static extern int CreateDXGIFactory1(ref Guid riid, out IntPtr ppFactory);

    [DllImport("gdi32.dll")]
    private static extern int D3DKMTQueryStatistics(byte[] statistics);

    [DllImport("pdh.dll", CharSet = CharSet.Unicode)]
    private static extern uint PdhOpenQueryW(string dataSource, IntPtr userData, out IntPtr query);

    [DllImport("pdh.dll", CharSet = CharSet.Unicode)]
    private static extern uint PdhAddEnglishCounterW(IntPtr query, string fullCounterPath, IntPtr userData, out IntPtr counter);

    [DllImport("pdh.dll")]
    private static extern uint PdhCollectQueryData(IntPtr query);

    [DllImport("pdh.dll")]
    private static extern uint PdhGetFormattedCounterValue(IntPtr counter, uint format, out uint type, out PDH_FMT_COUNTERVALUE_DOUBLE value);

    [DllImport("pdh.dll", CharSet = CharSet.Unicode)]
    private static extern uint PdhGetFormattedCounterArrayW(IntPtr counter, uint format, ref uint bufferSize, out uint itemCount, IntPtr itemBuffer);

    [DllImport("pdh.dll")]
    private static extern uint PdhCloseQuery(IntPtr query);

    private sealed class GpuAdapterCandidate
    {
        public string Name;
        public uint VendorId;
        public ulong Dedicated;
        public ulong Shared;
        public uint LuidLow;
        public int LuidHigh;
        public bool IsDiscrete;
    }

    // Estado NVML dinamico (si no hay GPU NVIDIA o falta nvml.dll, cae a via generica WDDM sin error).
    private static bool nvmlChecked = false;
    private static bool nvmlReady = false;
    private static IntPtr nvmlLib = IntPtr.Zero;
    private static IntPtr nvmlDevice = IntPtr.Zero;
    private static string nvmlGpuName = "";
    private static NvmlShutdownFn fnNvmlShutdown;
    private static NvmlDeviceGetUtilizationRatesFn fnNvmlUtil;
    private static NvmlDeviceGetMemoryInfoFn fnNvmlMem;
    private static NvmlDeviceGetTemperatureFn fnNvmlTemp;

    [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
    private delegate int NvmlInitFn();
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
    private delegate int NvmlShutdownFn();
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
    private delegate int NvmlDeviceGetCountFn(out uint count);
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
    private delegate int NvmlDeviceGetHandleByIndexFn(uint index, out IntPtr device);
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
    private delegate int NvmlDeviceGetNameFn(IntPtr device, byte[] name, uint length);
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
    private delegate int NvmlDeviceGetUtilizationRatesFn(IntPtr device, out NvmlUtilization util);
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
    private delegate int NvmlDeviceGetMemoryInfoFn(IntPtr device, out NvmlMemory mem);
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
    private delegate int NvmlDeviceGetTemperatureFn(IntPtr device, uint sensorType, out uint temp);

    [StructLayout(LayoutKind.Sequential)]
    private struct NvmlUtilization
    {
        public uint gpu;
        public uint memory;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct NvmlMemory
    {
        public ulong total;
        public ulong free;
        public ulong used;
    }

    private const int SystemProcessInformation = 5;
    private const int STATUS_INFO_LENGTH_MISMATCH = unchecked((int)0xC0000004);
    private const uint IOCTL_DISK_PERFORMANCE = 0x00070020;
    private const uint FILE_SHARE_READ = 0x00000001;
    private const uint FILE_SHARE_WRITE = 0x00000002;
    private const uint OPEN_EXISTING = 3;
    private static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);

    [DllImport("ntdll.dll")]
    private static extern int NtQuerySystemInformation(int infoClass, IntPtr buffer, int length, out int returnLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetSystemTimes(out long idleTime, out long kernelTime, out long userTime);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateFile(
        string fileName,
        uint desiredAccess,
        uint shareMode,
        IntPtr securityAttributes,
        uint creationDisposition,
        uint flagsAndAttributes,
        IntPtr templateFile);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool DeviceIoControl(
        IntPtr device,
        uint ioControlCode,
        IntPtr inBuffer,
        int inBufferSize,
        byte[] outBuffer,
        int outBufferSize,
        out uint bytesReturned,
        IntPtr overlapped);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr LoadLibrary(string lpFileName);

    [DllImport("kernel32.dll", CharSet = CharSet.Ansi, SetLastError = true)]
    private static extern IntPtr GetProcAddress(IntPtr hModule, string procName);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool FreeLibrary(IntPtr hModule);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetCurrentProcess();

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr GetModuleHandle(string moduleName);

    [UnmanagedFunctionPointer(CallingConvention.Winapi)]
    private delegate bool IsWow64Process2Fn(IntPtr hProcess, out ushort processMachine, out ushort nativeMachine);

    [StructLayout(LayoutKind.Sequential)]
    private struct SYSTEM_INFO
    {
        public ushort wProcessorArchitecture;
        public ushort wReserved;
        public uint dwPageSize;
        public IntPtr lpMinimumApplicationAddress;
        public IntPtr lpMaximumApplicationAddress;
        public IntPtr dwActiveProcessorMask;
        public uint dwNumberOfProcessors;
        public uint dwProcessorType;
        public uint dwAllocationGranularity;
        public ushort wProcessorLevel;
        public ushort wProcessorRevision;
    }

    [DllImport("kernel32.dll")]
    private static extern void GetNativeSystemInfo(out SYSTEM_INFO lpSystemInfo);

    private static string archHostCached = null;
    private static string archHelperCached = null;
    private static bool archEmulatedCached = false;

    private static string MachineCodeToArch(ushort machine)
    {
        if (machine == 0xAA64) return "arm64";
        if (machine == 0x8664) return "x64";
        if (machine == 0x014C) return "x86";
        return "unknown";
    }

    private static void DetectArchitectures()
    {
        if (archHostCached != null && archHelperCached != null) return;
        string host = "unknown";
        string helper = IntPtr.Size == 8 ? "x64" : "x86";
        bool emulated = false;
        try
        {
            IntPtr k32 = GetModuleHandle("kernel32.dll");
            IntPtr fnPtr = k32 != IntPtr.Zero ? GetProcAddress(k32, "IsWow64Process2") : IntPtr.Zero;
            if (fnPtr != IntPtr.Zero)
            {
                IsWow64Process2Fn fn = Marshal.GetDelegateForFunctionPointer(fnPtr, typeof(IsWow64Process2Fn)) as IsWow64Process2Fn;
                ushort procMachine = 0;
                ushort nativeMachine = 0;
                if (fn != null && fn(GetCurrentProcess(), out procMachine, out nativeMachine))
                {
                    host = MachineCodeToArch(nativeMachine);
                    if (procMachine == 0)
                    {
                        // IMAGE_FILE_MACHINE_UNKNOWN significa que NO corre bajo WOW64:
                        // si es proceso de 64 bits nativo coincide con el equipo; si es x64 emulado en ARM64
                        // IsWow64Process2 informa procMachine=0x8664 (o 0 según compilación) y nativeMachine=0xAA64.
                        string pa = (Environment.GetEnvironmentVariable("PROCESSOR_ARCHITECTURE") ?? "").Trim().ToUpperInvariant();
                        if (host == "arm64" && pa == "AMD64")
                        {
                            helper = "x64";
                            emulated = true;
                        }
                        else if (host != "unknown")
                        {
                            helper = host;
                            emulated = false;
                        }
                    }
                    else
                    {
                        helper = MachineCodeToArch(procMachine);
                        emulated = host != "unknown" && helper != "unknown" && host != helper;
                    }
                }
            }
        }
        catch (Exception)
        {
        }
        if (host == "unknown")
        {
            try
            {
                SYSTEM_INFO si;
                GetNativeSystemInfo(out si);
                if (si.wProcessorArchitecture == 12) host = "arm64";
                else if (si.wProcessorArchitecture == 9) host = "x64";
                else if (si.wProcessorArchitecture == 0) host = "x86";
                if (helper == "x64" && host == "arm64")
                {
                    string pa = (Environment.GetEnvironmentVariable("PROCESSOR_ARCHITECTURE") ?? "").Trim().ToUpperInvariant();
                    if (pa == "ARM64") helper = "arm64";
                    else emulated = true;
                }
            }
            catch (Exception)
            {
            }
        }
        archHostCached = host;
        archHelperCached = helper;
        archEmulatedCached = emulated;
    }

    private static void WriteInfo(string idRaw)
    {
        DetectArchitectures();
        OutBuf.Length = 0;
        OutBuf.Append('{');
        AppendId(OutBuf, idRaw);
        OutBuf.Append(",\"ok\":true,\"hostArch\":"); AppendJsonString(OutBuf, archHostCached);
        OutBuf.Append(",\"helperArch\":"); AppendJsonString(OutBuf, archHelperCached);
        OutBuf.Append(",\"emulated\":"); AppendBool(OutBuf, archEmulatedCached);
        OutBuf.Append(",\"clrVersion\":"); AppendJsonString(OutBuf, Environment.Version.ToString());
        OutBuf.Append('}');
        FlushOut();
    }

    [DllImport("iphlpapi.dll")]
    private static extern uint GetIfTable2(out IntPtr table);

    [DllImport("iphlpapi.dll")]
    private static extern void FreeMibTable(IntPtr memory);

    private static void SafeReleaseCom(object obj)
    {
        if (obj == null) return;
        try
        {
            if (Marshal.IsComObject(obj)) Marshal.ReleaseComObject(obj);
        }
        catch (Exception)
        {
            // Liberacion oportunista: nunca romper el sondeo si el RCW ya se separo.
        }
    }

    // -------------------------------------------------------------------------
    // Audio por aplicacion (Core Audio): identidad, lectura y escritura
    // -------------------------------------------------------------------------

    private static string NormalizeAudioStem(string pathOrName)
    {
        if (string.IsNullOrEmpty(pathOrName)) return "";
        string s = pathOrName.Trim().Trim('"');
        int slash = s.LastIndexOfAny(new char[] { '\\', '/' });
        if (slash >= 0) s = s.Substring(slash + 1);
        if (s.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) s = s.Substring(0, s.Length - 4);
        return s.ToLowerInvariant();
    }

    private static string PackageFamilyFromPath(string path)
    {
        if (string.IsNullOrEmpty(path)) return "";
        string[] parts = path.Split(new char[] { '\\', '/' });
        for (int i = 0; i < parts.Length - 1; i++)
        {
            if (string.Equals(parts[i], "WindowsApps", StringComparison.OrdinalIgnoreCase))
            {
                string folder = parts[i + 1];
                int first = folder.IndexOf('_');
                int last = folder.LastIndexOf('_');
                if (first > 0 && last > first)
                {
                    return (folder.Substring(0, first) + "_" + folder.Substring(last + 1)).ToLowerInvariant();
                }
                break;
            }
        }
        return "";
    }

    private static string ParseAudioIdentifier(string identifier, out string packageFamily)
    {
        packageFamily = "";
        if (string.IsNullOrEmpty(identifier)) return "";
        string body = identifier;
        int bar = body.IndexOf('|');
        if (bar >= 0) body = body.Substring(bar + 1);
        int marker = body.IndexOf("%b", StringComparison.Ordinal);
        if (marker >= 0) body = body.Substring(0, marker);
        if (body.Length == 0) return "";
        // Sesiones de sistema/sin ruta: "#%b{...}" o "@%SystemRoot%\\..."; no identifican una app.
        if (body[0] == '#' || body[0] == '@') return "";
        if (body.IndexOf('#') >= 0 || body.IndexOf('{') >= 0 || body.IndexOf('%') >= 0) return "";
        packageFamily = PackageFamilyFromPath(body);
        return NormalizeAudioStem(body);
    }

    private static string StemFromProcess(uint pid)
    {
        if (pid == 0) return "";
        System.Diagnostics.Process proc = null;
        try
        {
            proc = System.Diagnostics.Process.GetProcessById((int)pid);
            if (proc == null) return "";
            return NormalizeAudioStem(proc.ProcessName);
        }
        catch (Exception)
        {
            return "";
        }
        finally
        {
            if (proc != null)
            {
                try { proc.Dispose(); } catch (Exception) { }
            }
        }
    }

    private static AudioAppIdentity ParseAudioAppIdentity(string appId)
    {
        AudioAppIdentity identity = new AudioAppIdentity();
        if (string.IsNullOrEmpty(appId)) return identity;
        string raw = appId.Trim();
        if (raw.Length == 0) return identity;
        int bang = raw.IndexOf('!');
        if (bang > 0)
        {
            // AUMID empaquetado: PaqueteFamilia_Editor!App
            identity.PackageFamily = raw.Substring(0, bang).ToLowerInvariant();
            identity.AumidApp = raw.Substring(bang + 1).ToLowerInvariant();
            return identity;
        }
        identity.PackageFamily = PackageFamilyFromPath(raw);
        identity.ExeStem = NormalizeAudioStem(raw);
        return identity;
    }

    private static bool MatchAudioApp(AudioSessionEntry entry, AudioAppIdentity app)
    {
        if (entry == null || app == null) return false;
        if (app.PackageFamily.Length > 0 && entry.PackageFamily.Length > 0)
        {
            return string.Equals(app.PackageFamily, entry.PackageFamily, StringComparison.OrdinalIgnoreCase);
        }
        if (app.ExeStem.Length > 0 && entry.ExeStem.Length > 0
            && string.Equals(app.ExeStem, entry.ExeStem, StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }
        // Respaldo prudente: AUMID empaquetado (Paquete!App) contra una sesion de audio Win32 sin paquete.
        if (app.PackageFamily.Length > 0 && entry.PackageFamily.Length == 0 && entry.ExeStem.Length > 0 && app.AumidApp.Length > 0)
        {
            string suffixStem = NormalizeAudioStem(app.AumidApp);
            if (suffixStem.Length > 0 && suffixStem != "app"
                && string.Equals(suffixStem, entry.ExeStem, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }
        return false;
    }

    private static List<AudioSessionEntry> ReadAudioSessions()
    {
        List<AudioSessionEntry> list = new List<AudioSessionEntry>();
        object enumeratorObj = null;
        IMMDevice device = null;
        object managerObj = null;
        IAudioSessionEnumerator sessions = null;
        try
        {
            Guid clsid = CLSID_MMDeviceEnumerator;
            Guid iid = typeof(IMMDeviceEnumerator).GUID;
            int hr = CoCreateInstance(ref clsid, IntPtr.Zero, CLSCTX_ALL, ref iid, out enumeratorObj);
            IMMDeviceEnumerator enumerator = enumeratorObj as IMMDeviceEnumerator;
            if (hr != 0 || enumerator == null) return list;
            hr = enumerator.GetDefaultAudioEndpoint(0, 1, out device);
            if (hr != 0 || device == null) return list;
            Guid managerIid = typeof(IAudioSessionManager2).GUID;
            hr = device.Activate(ref managerIid, CLSCTX_ALL, IntPtr.Zero, out managerObj);
            IAudioSessionManager2 audioManager = managerObj as IAudioSessionManager2;
            if (hr != 0 || audioManager == null) return list;
            hr = audioManager.GetSessionEnumerator(out sessions);
            if (hr != 0 || sessions == null) return list;
            int count = 0;
            hr = sessions.GetCount(out count);
            if (hr != 0 || count <= 0) return list;

            for (int i = 0; i < count; i++)
            {
                object sessionObj = null;
                try
                {
                    if (sessions.GetSession(i, out sessionObj) != 0 || sessionObj == null) continue;
                    IAudioSessionControl2 control = sessionObj as IAudioSessionControl2;
                    ISimpleAudioVolume volume = sessionObj as ISimpleAudioVolume;
                    if (control == null || volume == null) continue;

                    // Nota: en algunos Windows 11 IsSystemSoundsSession() devuelve S_OK (0) para todas
                    // las sesiones; los sonidos del sistema se descartan por identidad (pid 0 / "#%b" / "@...").
                    int state = 0;
                    try { control.GetState(out state); }
                    catch (Exception) { state = 0; }
                    if (state == 2) continue;

                    uint pid = 0;
                    try { control.GetProcessId(out pid); }
                    catch (Exception) { pid = 0; }

                    string ident = "";
                    string inst = "";
                    try { control.GetSessionIdentifier(out ident); }
                    catch (Exception) { ident = ""; }
                    try { control.GetSessionInstanceIdentifier(out inst); }
                    catch (Exception) { inst = ""; }

                    string packageFamily;
                    string stem = ParseAudioIdentifier(ident, out packageFamily);
                    if (stem.Length == 0 && packageFamily.Length == 0 && pid != 0)
                    {
                        stem = StemFromProcess(pid);
                    }
                    if (stem.Length == 0 && packageFamily.Length == 0) continue;

                    float level = 0f;
                    bool muted = false;
                    try { volume.GetMasterVolume(out level); }
                    catch (Exception) { level = 0f; }
                    try { volume.GetMute(out muted); }
                    catch (Exception) { muted = false; }

                    AudioSessionEntry entry = new AudioSessionEntry();
                    entry.ComObject = sessionObj;
                    entry.Volume = volume;
                    entry.Pid = pid;
                    entry.State = state;
                    entry.ExeStem = stem;
                    entry.PackageFamily = packageFamily;
                    entry.SessionInstance = inst ?? "";
                    entry.Level = level;
                    entry.Muted = muted;
                    sessionObj = null; // la entrada asume la liberacion del RCW
                    list.Add(entry);
                }
                catch (Exception)
                {
                    // Una sesion rara no debe tumbar el sondeo de las demas.
                }
                finally
                {
                    if (sessionObj != null) SafeReleaseCom(sessionObj);
                }
            }
            return list;
        }
        catch (Exception)
        {
            return list;
        }
        finally
        {
            SafeReleaseCom(sessions);
            SafeReleaseCom(managerObj);
            SafeReleaseCom(device);
            SafeReleaseCom(enumeratorObj);
        }
    }

    private static void ReleaseAudioSessions(List<AudioSessionEntry> sessions)
    {
        if (sessions == null) return;
        for (int i = 0; i < sessions.Count; i++)
        {
            AudioSessionEntry entry = sessions[i];
            if (entry == null) continue;
            entry.Volume = null;
            SafeReleaseCom(entry.ComObject);
            entry.ComObject = null;
        }
        sessions.Clear();
    }

    private static List<AudioSessionEntry> MatchAudioSessions(List<AudioSessionEntry> audio, AudioAppIdentity app)
    {
        List<AudioSessionEntry> matches = new List<AudioSessionEntry>();
        if (audio == null || app == null) return matches;
        for (int i = 0; i < audio.Count; i++)
        {
            if (MatchAudioApp(audio[i], app)) matches.Add(audio[i]);
        }
        return matches;
    }

    private static AudioSessionEntry PickAudioRepresentative(List<AudioSessionEntry> matches)
    {
        if (matches == null || matches.Count == 0) return null;
        for (int i = 0; i < matches.Count; i++)
        {
            if (matches[i] != null && matches[i].State == 1) return matches[i];
        }
        return matches[0];
    }

    private static string ApplyAudioControl(string appId, string action, Dictionary<string, string> cmd)
    {
        List<AudioSessionEntry> audio = null;
        try
        {
            double? volumeArg = null;
            bool? mutedArg = null;
            if (action == "volume")
            {
                volumeArg = GetDoubleArg(cmd, "volume");
                if (!volumeArg.HasValue) return "Falta volume para cambiar el volumen";
            }
            else
            {
                mutedArg = GetBoolArg(cmd, "muted");
                if (!mutedArg.HasValue) return "Falta muted para cambiar el silencio";
            }

            audio = ReadAudioSessions();
            List<AudioSessionEntry> matches = MatchAudioSessions(audio, ParseAudioAppIdentity(appId));
            if (matches.Count == 0) return "No encontre la sesion de audio de la app";

            bool anyOk = false;
            for (int i = 0; i < matches.Count; i++)
            {
                AudioSessionEntry entry = matches[i];
                if (entry == null || entry.Volume == null) continue;
                try
                {
                    if (volumeArg.HasValue)
                    {
                        double raw = volumeArg.Value;
                        if (double.IsNaN(raw) || double.IsInfinity(raw)) raw = 0.0;
                        if (raw < 0.0) raw = 0.0;
                        if (raw > 1.0) raw = 1.0;
                        float level = (float)raw;
                        if (entry.Volume.SetMasterVolume(level, IntPtr.Zero) == 0)
                        {
                            anyOk = true;
                            // Subir el volumen quita el silencio; en 0 se conserva el estado de mute.
                            if (level > 0f)
                            {
                                try { entry.Volume.SetMute(false, IntPtr.Zero); }
                                catch (Exception) { }
                            }
                        }
                    }
                    else if (mutedArg.HasValue)
                    {
                        if (entry.Volume.SetMute(mutedArg.Value, IntPtr.Zero) == 0) anyOk = true;
                    }
                }
                catch (Exception)
                {
                }
            }
            if (!anyOk) return "La app no acepto la accion: " + action;
            return null;
        }
        catch (Exception)
        {
            return "No encontre la sesion de audio de la app";
        }
        finally
        {
            ReleaseAudioSessions(audio);
        }
    }

    private static T Await<T>(IAsyncOperation<T> op)
    {
        return Await(op, 2500);
    }

    private static T Await<T>(IAsyncOperation<T> op, int timeoutMs)
    {
        if (op.Status == AsyncStatus.Completed) return op.GetResults();
        if (op.Status == AsyncStatus.Error || op.Status == AsyncStatus.Canceled) return op.GetResults();
        using (ManualResetEventSlim done = new ManualResetEventSlim(false))
        {
            op.Completed = (info, status) =>
            {
                try { done.Set(); } catch (ObjectDisposedException) { }
            };
            if (op.Status != AsyncStatus.Completed && op.Status != AsyncStatus.Error && op.Status != AsyncStatus.Canceled)
            {
                if (!done.Wait(timeoutMs))
                {
                    try { op.Cancel(); } catch (Exception) { }
                    throw new TimeoutException("Tiempo de espera agotado en SMTC");
                }
            }
            return op.GetResults();
        }
    }

    // -------------------------------------------------------------------------
    // JSON liviano (sin System.Web.Extensions: ahorra ~15 MB de WorkingSet)
    // -------------------------------------------------------------------------

    private static void FlushOut()
    {
        Console.Out.WriteLine(OutBuf.ToString());
        Console.Out.Flush();
        if (OutBuf.Capacity > 262144) OutBuf.Capacity = 32768;
        OutBuf.Length = 0;
    }

    private static void AppendJsonString(StringBuilder sb, string s)
    {
        if (s == null)
        {
            sb.Append("null");
            return;
        }
        sb.Append('"');
        for (int i = 0; i < s.Length; i++)
        {
            char c = s[i];
            if (c == '"') sb.Append("\\\"");
            else if (c == '\\') sb.Append("\\\\");
            else if (c == '\b') sb.Append("\\b");
            else if (c == '\f') sb.Append("\\f");
            else if (c == '\n') sb.Append("\\n");
            else if (c == '\r') sb.Append("\\r");
            else if (c == '\t') sb.Append("\\t");
            else if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4"));
            else sb.Append(c);
        }
        sb.Append('"');
    }

    private static void AppendId(StringBuilder sb, string idRaw)
    {
        sb.Append("\"id\":");
        if (string.IsNullOrEmpty(idRaw)) sb.Append("null");
        else sb.Append(idRaw);
    }

    private static void WriteError(string idRaw, string message)
    {
        OutBuf.Length = 0;
        OutBuf.Append('{');
        AppendId(OutBuf, idRaw);
        OutBuf.Append(",\"ok\":false,\"error\":");
        AppendJsonString(OutBuf, message ?? "Error");
        OutBuf.Append('}');
        FlushOut();
    }

    private static Dictionary<string, string> ParseFlatJson(string text)
    {
        Dictionary<string, string> map = new Dictionary<string, string>();
        int i = 0;
        int n = text.Length;
        SkipWs(text, ref i);
        if (i >= n || text[i] != '{') return map;
        i++;
        while (i < n)
        {
            SkipWs(text, ref i);
            if (i >= n || text[i] == '}') break;
            if (text[i] == ',') { i++; continue; }
            if (text[i] != '"') break;
            string key = ReadJsonString(text, ref i);
            SkipWs(text, ref i);
            if (i >= n || text[i] != ':') break;
            i++;
            SkipWs(text, ref i);
            if (i >= n) break;
            string val;
            if (text[i] == '"')
            {
                val = "S:" + ReadJsonString(text, ref i);
            }
            else
            {
                int start = i;
                while (i < n && text[i] != ',' && text[i] != '}' && !char.IsWhiteSpace(text[i])) i++;
                val = "R:" + text.Substring(start, i - start);
            }
            map[key] = val;
        }
        return map;
    }

    private static void SkipWs(string s, ref int i)
    {
        while (i < s.Length && char.IsWhiteSpace(s[i])) i++;
    }

    private static string ReadJsonString(string s, ref int i)
    {
        i++; // saltar comilla inicial
        StringBuilder sb = new StringBuilder();
        while (i < s.Length)
        {
            char c = s[i++];
            if (c == '"') break;
            if (c == '\\' && i < s.Length)
            {
                char e = s[i++];
                if (e == '"') sb.Append('"');
                else if (e == '\\') sb.Append('\\');
                else if (e == '/') sb.Append('/');
                else if (e == 'b') sb.Append('\b');
                else if (e == 'f') sb.Append('\f');
                else if (e == 'n') sb.Append('\n');
                else if (e == 'r') sb.Append('\r');
                else if (e == 't') sb.Append('\t');
                else if (e == 'u' && i + 4 <= s.Length)
                {
                    int code;
                    if (int.TryParse(s.Substring(i, 4), NumberStyles.HexNumber, CultureInfo.InvariantCulture, out code))
                    {
                        sb.Append((char)code);
                    }
                    i += 4;
                }
                else sb.Append(e);
            }
            else
            {
                sb.Append(c);
            }
        }
        return sb.ToString();
    }

    private static string GetRawToken(Dictionary<string, string> cmd, string key)
    {
        string v;
        if (cmd == null || !cmd.TryGetValue(key, out v)) return null;
        if (v.StartsWith("R:")) return v.Substring(2);
        if (v.StartsWith("S:"))
        {
            StringBuilder tmp = new StringBuilder();
            AppendJsonString(tmp, v.Substring(2));
            return tmp.ToString();
        }
        return null;
    }

    private static string GetStrArg(Dictionary<string, string> cmd, string key)
    {
        string v;
        if (cmd == null || !cmd.TryGetValue(key, out v)) return null;
        if (v.StartsWith("S:")) return v.Substring(2);
        if (v == "R:null") return null;
        if (v.StartsWith("R:")) return v.Substring(2);
        return null;
    }

    private static bool? GetBoolArg(Dictionary<string, string> cmd, string key)
    {
        string v;
        if (cmd == null || !cmd.TryGetValue(key, out v)) return null;
        if (v == "R:true") return true;
        if (v == "R:false") return false;
        return null;
    }

    private static double? GetDoubleArg(Dictionary<string, string> cmd, string key)
    {
        string v;
        if (cmd == null || !cmd.TryGetValue(key, out v) || !v.StartsWith("R:")) return null;
        string raw = v.Substring(2);
        if (raw == "null") return null;
        double d;
        if (double.TryParse(raw, NumberStyles.Float, CultureInfo.InvariantCulture, out d)) return d;
        return null;
    }

    [MTAThread]
    private static int Main()
    {
        Console.OutputEncoding = Encoding.UTF8;
        Console.InputEncoding = Encoding.UTF8;
        try
        {
            string line;
            while ((line = Console.ReadLine()) != null)
            {
                if (string.IsNullOrWhiteSpace(line)) continue;
                string idRaw = null;
                try
                {
                    Dictionary<string, string> cmd = ParseFlatJson(line);
                    idRaw = GetRawToken(cmd, "id");
                    string command = GetStrArg(cmd, "cmd") ?? "";
                    if (command == "info")
                    {
                        WriteInfo(idRaw);
                    }
                    else if (command == "poll")
                    {
                        WritePoll(idRaw);
                    }
                    else if (command == "control")
                    {
                        WriteControl(idRaw, cmd);
                    }
                    else if (command == "system")
                    {
                        WriteSystem(idRaw, cmd);
                    }
                    else
                    {
                        WriteError(idRaw, "Comando desconocido: " + command);
                    }
                }
                catch (Exception ex)
                {
                    WriteError(idRaw, ex.Message);
                }
            }
            return 0;
        }
        finally
        {
            CleanupNative();
        }
    }

    private static void DetachTrackedSession(TrackedSession item)
    {
        if (item == null || item.Session == null || item.PropsHandler == null) return;
        try { item.Session.MediaPropertiesChanged -= item.PropsHandler; } catch (Exception) { }
        item.PropsHandler = null;
    }

    private static void CleanupNative()
    {
        for (int i = 0; i < TrackedSessions.Count; i++)
        {
            DetachTrackedSession(TrackedSessions[i]);
        }
        TrackedSessions.Clear();
        if (manager != null && hasManagerSessionsHandler)
        {
            try { manager.SessionsChanged -= OnSessionsChanged; } catch (Exception) { }
            hasManagerSessionsHandler = false;
        }
        if (procBuffer != IntPtr.Zero)
        {
            Marshal.FreeHGlobal(procBuffer);
            procBuffer = IntPtr.Zero;
            procBufferSize = 0;
        }
        if (nvmlReady && fnNvmlShutdown != null)
        {
            try { fnNvmlShutdown(); } catch (Exception) { }
            nvmlReady = false;
        }
        if (nvmlLib != IntPtr.Zero)
        {
            try { FreeLibrary(nvmlLib); } catch (Exception) { }
            nvmlLib = IntPtr.Zero;
        }
        ResetGenericGpu();
    }

    // -------------------------------------------------------------------------
    // SMTC (musica)
    // -------------------------------------------------------------------------

    private static void OnSessionsChanged(GlobalSystemMediaTransportControlsSessionManager sender, SessionsChangedEventArgs args)
    {
        Interlocked.Exchange(ref sessionsDirty, 1);
    }

    private static GlobalSystemMediaTransportControlsSessionManager EnsureManager()
    {
        if (manager != null) return manager;
        IAsyncOperation<GlobalSystemMediaTransportControlsSessionManager> op = null;
        try
        {
            op = GlobalSystemMediaTransportControlsSessionManager.RequestAsync();
            manager = Await(op, 4000);
            if (manager != null)
            {
                try
                {
                    manager.SessionsChanged += OnSessionsChanged;
                    hasManagerSessionsHandler = true;
                }
                catch (Exception)
                {
                    hasManagerSessionsHandler = false;
                }
                Interlocked.Exchange(ref sessionsDirty, 1);
            }
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine("SMTC sin administrador: " + ex.GetType().FullName + " 0x" + ex.HResult.ToString("X8") + " " + ex.Message);
            manager = null;
        }
        finally
        {
            SafeReleaseCom(op);
        }
        return manager;
    }

    private static void SyncTrackedSessions(GlobalSystemMediaTransportControlsSessionManager mgr)
    {
        IReadOnlyList<GlobalSystemMediaTransportControlsSession> current = null;
        try
        {
            current = mgr.GetSessions();
            Dictionary<string, int> seen = new Dictionary<string, int>();
            List<TrackedSession> nextList = new List<TrackedSession>();
            HashSet<TrackedSession> reused = new HashSet<TrackedSession>();

            if (current != null)
            {
                for (int i = 0; i < current.Count; i++)
                {
                    GlobalSystemMediaTransportControlsSession session = current[i];
                    if (session == null) continue;
                    string appId;
                    try
                    {
                        appId = session.SourceAppUserModelId ?? "";
                    }
                    catch (Exception)
                    {
                        continue;
                    }
                    int idx = 0;
                    if (seen.ContainsKey(appId)) idx = seen[appId] + 1;
                    seen[appId] = idx;
                    string sid = idx == 0 ? appId : appId + "#" + idx;

                    TrackedSession match = null;
                    for (int j = 0; j < TrackedSessions.Count; j++)
                    {
                        TrackedSession candidate = TrackedSessions[j];
                        if (!reused.Contains(candidate) && ReferenceEquals(candidate.Session, session))
                        {
                            match = candidate;
                            break;
                        }
                    }

                    if (match != null)
                    {
                        match.Sid = sid;
                        match.AppId = appId;
                        reused.Add(match);
                        nextList.Add(match);
                    }
                    else
                    {
                        TrackedSession created = new TrackedSession();
                        created.Sid = sid;
                        created.AppId = appId;
                        created.Session = session;
                        created.PropsDirty = 1;
                        TrackedSession captured = created;
                        created.PropsHandler = (s, e) => { Interlocked.Exchange(ref captured.PropsDirty, 1); };
                        try
                        {
                            session.MediaPropertiesChanged += created.PropsHandler;
                        }
                        catch (Exception)
                        {
                            created.PropsHandler = null;
                        }
                        nextList.Add(created);
                    }
                }
            }

            for (int j = 0; j < TrackedSessions.Count; j++)
            {
                if (!reused.Contains(TrackedSessions[j]))
                {
                    DetachTrackedSession(TrackedSessions[j]);
                }
            }
            TrackedSessions.Clear();
            TrackedSessions.AddRange(nextList);
        }
        finally
        {
            SafeReleaseCom(current);
        }
    }

    private static void WritePoll(string idRaw)
    {
        GlobalSystemMediaTransportControlsSessionManager mgr = EnsureManager();
        if (mgr == null)
        {
            WriteError(idRaw, "Sin acceso a las sesiones de medios de Windows");
            return;
        }
        pollCounter++;
        // Resincroniza sesiones cuando cambia SMTC o periodicamente como respaldo sin llamar TryGetMediaPropertiesAsync si no cambio nada.
        if (Interlocked.Exchange(ref sessionsDirty, 0) != 0 || (pollCounter % 5) == 1)
        {
            SyncTrackedSessions(mgr);
        }

        OutBuf.Length = 0;
        OutBuf.Append('{');
        AppendId(OutBuf, idRaw);
        OutBuf.Append(",\"ok\":true,\"sessions\":[");
        // Las sesiones de audio se leen una vez por poll y se comparten entre todas las sesiones SMTC.
        List<AudioSessionEntry> audioSessions = TrackedSessions.Count > 0 ? ReadAudioSessions() : null;
        try
        {
            bool first = true;
            for (int i = 0; i < TrackedSessions.Count; i++)
            {
                TrackedSession tracked = TrackedSessions[i];
                int mark = OutBuf.Length;
                try
                {
                    if (!first) OutBuf.Append(',');
                    AppendSession(OutBuf, tracked, audioSessions);
                    first = false;
                }
                catch (Exception ex)
                {
                    OutBuf.Length = mark;
                    Interlocked.Exchange(ref sessionsDirty, 1);
                    Console.Error.WriteLine("SMTC sesion omitida: " + ex.Message);
                }
            }
        }
        finally
        {
            ReleaseAudioSessions(audioSessions);
        }
        OutBuf.Append("]}");
        FlushOut();

        // Recoleccion acotada cada 20 sondeos para devolver RCWs nativos transitorios de WinRT
        // y evitar picos puntuales de memoria privada (P2-5).
        if ((pollCounter % 20) == 0)
        {
            GC.Collect();
            GC.WaitForPendingFinalizers();
        }
    }

    private static string Str(string value)
    {
        return value ?? "";
    }

    private static string NormalizeStatus(GlobalSystemMediaTransportControlsSessionPlaybackInfo info)
    {
        if (info == null) return "unknown";
        string raw = info.PlaybackStatus.ToString().ToLowerInvariant();
        if (raw == "playing" || raw == "paused" || raw == "stopped" || raw == "closed") return raw;
        return "unknown";
    }

    private static string NormalizeRepeat(MediaPlaybackAutoRepeatMode? mode)
    {
        if (!mode.HasValue) return null;
        if (mode.Value == MediaPlaybackAutoRepeatMode.Track) return "track";
        if (mode.Value == MediaPlaybackAutoRepeatMode.List) return "list";
        return "none";
    }

    private sealed class ThumbResult
    {
        public string Url;
        public string Key = "";
        public bool Unchanged;
    }

    private static string DetectMime(byte[] b)
    {
        if (b.Length >= 4 && b[0] == 0x89 && b[1] == 0x50 && b[2] == 0x4E && b[3] == 0x47) return "image/png";
        if (b.Length >= 3 && b[0] == 0xFF && b[1] == 0xD8 && b[2] == 0xFF) return "image/jpeg";
        if (b.Length >= 12 && b[0] == 0x52 && b[1] == 0x49 && b[2] == 0x46 && b[3] == 0x46 && b[8] == 0x57 && b[9] == 0x45 && b[10] == 0x42 && b[11] == 0x50) return "image/webp";
        return null;
    }

    private static void TouchSent(string key)
    {
        LinkedListNode<string> existing;
        if (SentThumbNodes.TryGetValue(key, out existing))
        {
            SentThumbLru.Remove(existing);
            SentThumbLru.AddLast(existing);
            return;
        }
        SentThumbs.Add(key);
        LinkedListNode<string> node = SentThumbLru.AddLast(key);
        SentThumbNodes[key] = node;
        while (SentThumbLru.Count > 32)
        {
            string oldest = SentThumbLru.First.Value;
            SentThumbLru.RemoveFirst();
            SentThumbNodes.Remove(oldest);
            SentThumbs.Remove(oldest);
        }
    }

    private static bool TryGetThumbCached(string baseKey, out string url)
    {
        if (!ThumbCache.TryGetValue(baseKey, out url)) return false;
        LinkedListNode<string> node;
        if (ThumbCacheNodes.TryGetValue(baseKey, out node))
        {
            ThumbCacheLru.Remove(node);
            ThumbCacheLru.AddLast(node);
        }
        return true;
    }

    private static void PutThumbCache(string baseKey, string url)
    {
        ThumbCache[baseKey] = url;
        LinkedListNode<string> existing;
        if (ThumbCacheNodes.TryGetValue(baseKey, out existing))
        {
            ThumbCacheLru.Remove(existing);
            ThumbCacheLru.AddLast(existing);
            return;
        }
        LinkedListNode<string> node = ThumbCacheLru.AddLast(baseKey);
        ThumbCacheNodes[baseKey] = node;
        while (ThumbCacheLru.Count > 32)
        {
            string oldest = ThumbCacheLru.First.Value;
            ThumbCacheLru.RemoveFirst();
            ThumbCacheNodes.Remove(oldest);
            ThumbCache.Remove(oldest);
        }
    }

    private static string ThumbKeyFor(string baseKey, string url)
    {
        int take = url.Length < 64 ? url.Length : 64;
        return baseKey + "|" + url.Length + "|" + url.Substring(0, take);
    }

    private static ThumbResult ResolveCachedThumbnail(string baseKey)
    {
        ThumbResult result = new ThumbResult();
        string url;
        if (!TryGetThumbCached(baseKey, out url)) return result;
        result.Key = ThumbKeyFor(baseKey, url);
        if (SentThumbs.Contains(result.Key))
        {
            TouchSent(result.Key);
            result.Unchanged = true;
            return result;
        }
        TouchSent(result.Key);
        result.Url = url;
        return result;
    }

    private static ThumbResult ReadThumbnail(GlobalSystemMediaTransportControlsSessionMediaProperties props, string baseKey, bool refresh)
    {
        ThumbResult result = new ThumbResult();
        string url = null;
        if (refresh)
        {
            // P2-1: cuando MediaPropertiesChanged vuelve a disparar para el mismo titulo/artista/album
            // (ej. Spotify envia primero el titulo y luego la caratula nueva), releemos los bytes;
            // si son identicos a los ya enviados, SentThumbs sigue evitando retransmitirlos.
            string fresh = ReadThumbnailBytes(props);
            if (fresh != null)
            {
                PutThumbCache(baseKey, fresh);
                url = fresh;
            }
            else if (!TryGetThumbCached(baseKey, out url))
            {
                return result;
            }
        }
        else if (!TryGetThumbCached(baseKey, out url))
        {
            url = ReadThumbnailBytes(props);
            if (url == null) return result;
            PutThumbCache(baseKey, url);
        }
        result.Key = ThumbKeyFor(baseKey, url);
        if (SentThumbs.Contains(result.Key))
        {
            TouchSent(result.Key);
            result.Unchanged = true;
            return result;
        }
        TouchSent(result.Key);
        result.Url = url;
        return result;
    }

    private static string ReadThumbnailBytes(GlobalSystemMediaTransportControlsSessionMediaProperties props)
    {
        if (props == null) return null;
        IRandomAccessStreamReference thumbRef = null;
        IAsyncOperation<IRandomAccessStreamWithContentType> openOp = null;
        IRandomAccessStreamWithContentType stream = null;
        DataReader reader = null;
        try
        {
            thumbRef = props.Thumbnail;
            if (thumbRef == null) return null;
            openOp = thumbRef.OpenReadAsync();
            stream = Await(openOp, 2500);
            if (stream == null) return null;
            ulong size = stream.Size;
            if (size == 0 || size > 2097152UL) return null;
            reader = new DataReader(stream);
            DataReaderLoadOperation loadOp = reader.LoadAsync((uint)size);
            try
            {
                Await(loadOp, 2500);
            }
            finally
            {
                SafeReleaseCom(loadOp);
            }
            byte[] bytes = new byte[size];
            reader.ReadBytes(bytes);
            string mime = DetectMime(bytes);
            if (mime == null) return null;
            return "data:" + mime + ";base64," + Convert.ToBase64String(bytes);
        }
        catch (Exception)
        {
            return null;
        }
        finally
        {
            if (reader != null) { try { reader.Dispose(); } catch (Exception) { } SafeReleaseCom(reader); }
            if (stream != null) { try { stream.Dispose(); } catch (Exception) { } SafeReleaseCom(stream); }
            SafeReleaseCom(openOp);
            SafeReleaseCom(thumbRef);
        }
    }

    private static void AppendBool(StringBuilder sb, bool value)
    {
        sb.Append(value ? "true" : "false");
    }

    private static void AppendSession(StringBuilder sb, TrackedSession tracked, List<AudioSessionEntry> audio)
    {
        GlobalSystemMediaTransportControlsSession session = tracked.Session;
        string sid = tracked.Sid;
        string appId = tracked.AppId;

        GlobalSystemMediaTransportControlsSessionPlaybackInfo info = null;
        GlobalSystemMediaTransportControlsSessionPlaybackControls controls = null;
        GlobalSystemMediaTransportControlsSessionTimelineProperties tl = null;
        try
        {
            info = session.GetPlaybackInfo();
            controls = info != null ? info.Controls : null;
            tl = session.GetTimelineProperties();

            string status = NormalizeStatus(info);
            if (status == "closed") Interlocked.Exchange(ref sessionsDirty, 1);

            double startSec = tl != null ? tl.StartTime.TotalSeconds : 0.0;
            double positionSec = tl != null ? Math.Max(0.0, tl.Position.TotalSeconds - startSec) : 0.0;
            double durationSec = tl != null ? Math.Max(0.0, tl.EndTime.TotalSeconds - startSec) : 0.0;
            long lastUpdatedMs = tl != null ? Math.Max(0L, (tl.LastUpdatedTime.UtcTicks - EpochTicks) / 10000L) : 0L;

            bool durationChanged = tracked.HasMediaProps && tracked.LastDurationSec >= 0.0 && Math.Abs(durationSec - tracked.LastDurationSec) > 0.5;
            long nowTicks = DateTime.UtcNow.Ticks;
            bool emptyRetry = (!tracked.HasMediaProps || tracked.Title.Length == 0) && (nowTicks - tracked.LastPropsReadTicks) >= 2L * 10000000L;
            bool eventFired = Interlocked.Exchange(ref tracked.PropsDirty, 0) != 0;
            // P2-2: respaldo defensivo si MediaPropertiesChanged no pudo suscribirse, y ventana corta tras control.
            bool handlerMissingPoll = tracked.PropsHandler == null && (pollCounter % 5) == 0;
            bool postControlWindow = tracked.ForcePropsUntilTicks > nowTicks;
            bool needProps = eventFired || !tracked.HasMediaProps || durationChanged || emptyRetry || handlerMissingPoll || postControlWindow;

            ThumbResult thumb;
            if (needProps)
            {
                IAsyncOperation<GlobalSystemMediaTransportControlsSessionMediaProperties> propsOp = null;
                GlobalSystemMediaTransportControlsSessionMediaProperties props = null;
                try
                {
                    propsOp = session.TryGetMediaPropertiesAsync();
                    props = Await(propsOp, 2500);
                    if (props != null)
                    {
                        tracked.Title = Str(props.Title);
                        tracked.Artist = Str(props.Artist);
                        tracked.Album = Str(props.AlbumTitle);
                        tracked.ThumbBaseKey = sid + "|" + tracked.Title + "|" + tracked.Artist + "|" + tracked.Album;
                        tracked.HasMediaProps = true;
                        tracked.LastDurationSec = durationSec;
                        tracked.LastPropsReadTicks = nowTicks;
                        thumb = ReadThumbnail(props, tracked.ThumbBaseKey, eventFired);
                    }
                    else
                    {
                        thumb = tracked.ThumbBaseKey.Length > 0 ? ResolveCachedThumbnail(tracked.ThumbBaseKey) : new ThumbResult();
                    }
                }
                catch (Exception)
                {
                    tracked.LastPropsReadTicks = nowTicks;
                    thumb = tracked.ThumbBaseKey.Length > 0 ? ResolveCachedThumbnail(tracked.ThumbBaseKey) : new ThumbResult();
                }
                finally
                {
                    SafeReleaseCom(props);
                    SafeReleaseCom(propsOp);
                }
            }
            else
            {
                tracked.LastDurationSec = durationSec;
                thumb = tracked.ThumbBaseKey.Length > 0 ? ResolveCachedThumbnail(tracked.ThumbBaseKey) : new ThumbResult();
            }

            bool? shuffleActive = null;
            string repeatMode = null;
            if (info != null)
            {
                try { shuffleActive = info.IsShuffleActive; } catch (Exception) { }
                try { repeatMode = NormalizeRepeat(info.AutoRepeatMode); } catch (Exception) { }
            }

            sb.Append("{\"sessionId\":"); AppendJsonString(sb, sid);
            sb.Append(",\"appId\":"); AppendJsonString(sb, appId);
            sb.Append(",\"title\":"); AppendJsonString(sb, tracked.Title);
            sb.Append(",\"artist\":"); AppendJsonString(sb, tracked.Artist);
            sb.Append(",\"album\":"); AppendJsonString(sb, tracked.Album);
            sb.Append(",\"status\":"); AppendJsonString(sb, status);
            sb.Append(",\"positionSec\":"); sb.Append(positionSec.ToString("R", CultureInfo.InvariantCulture));
            sb.Append(",\"durationSec\":"); sb.Append(durationSec.ToString("R", CultureInfo.InvariantCulture));
            sb.Append(",\"lastUpdatedMs\":"); sb.Append(lastUpdatedMs);
            sb.Append(",\"canPlay\":"); AppendBool(sb, controls != null && controls.IsPlayEnabled);
            sb.Append(",\"canPause\":"); AppendBool(sb, controls != null && controls.IsPauseEnabled);
            sb.Append(",\"canNext\":"); AppendBool(sb, controls != null && controls.IsNextEnabled);
            sb.Append(",\"canPrevious\":"); AppendBool(sb, controls != null && controls.IsPreviousEnabled);
            sb.Append(",\"canSeek\":"); AppendBool(sb, controls != null && controls.IsPlaybackPositionEnabled);
            sb.Append(",\"canShuffle\":"); AppendBool(sb, controls != null && controls.IsShuffleEnabled);
            sb.Append(",\"canRepeat\":"); AppendBool(sb, controls != null && controls.IsRepeatEnabled);
            sb.Append(",\"shuffleActive\":");
            if (shuffleActive.HasValue) AppendBool(sb, shuffleActive.Value); else sb.Append("null");
            sb.Append(",\"repeatMode\":"); AppendJsonString(sb, repeatMode);
            sb.Append(",\"thumbnail\":"); AppendJsonString(sb, thumb.Url);
            sb.Append(",\"thumbnailKey\":"); AppendJsonString(sb, thumb.Key);
            sb.Append(",\"thumbnailUnchanged\":"); AppendBool(sb, thumb.Unchanged);
            AudioSessionEntry audioEntry = null;
            try
            {
                List<AudioSessionEntry> audioMatches = MatchAudioSessions(audio, ParseAudioAppIdentity(appId));
                audioEntry = PickAudioRepresentative(audioMatches);
            }
            catch (Exception)
            {
                audioEntry = null;
            }
            sb.Append(",\"canVolume\":"); AppendBool(sb, audioEntry != null);
            sb.Append(",\"volume\":");
            if (audioEntry != null)
            {
                double audioLevel = audioEntry.Level;
                if (double.IsNaN(audioLevel) || double.IsInfinity(audioLevel)) audioLevel = 0.0;
                if (audioLevel < 0.0) audioLevel = 0.0;
                if (audioLevel > 1.0) audioLevel = 1.0;
                sb.Append(Math.Round(audioLevel, 3).ToString("R", CultureInfo.InvariantCulture));
            }
            else
            {
                sb.Append("null");
            }
            sb.Append(",\"muted\":"); AppendBool(sb, audioEntry != null && audioEntry.Muted);
            sb.Append('}');
        }
        finally
        {
            SafeReleaseCom(controls);
            SafeReleaseCom(info);
            SafeReleaseCom(tl);
        }
    }

    private static TrackedSession FindTrackedById(GlobalSystemMediaTransportControlsSessionManager mgr, string requested)
    {
        if (TrackedSessions.Count == 0 || Interlocked.CompareExchange(ref sessionsDirty, 0, 0) != 0)
        {
            SyncTrackedSessions(mgr);
        }
        for (int i = 0; i < TrackedSessions.Count; i++)
        {
            if (TrackedSessions[i].Sid == requested) return TrackedSessions[i];
        }
        return null;
    }

    private static TrackedSession FindTrackedBySession(GlobalSystemMediaTransportControlsSessionManager mgr, GlobalSystemMediaTransportControlsSession session)
    {
        if (session == null) return null;
        if (TrackedSessions.Count == 0 || Interlocked.CompareExchange(ref sessionsDirty, 0, 0) != 0)
        {
            SyncTrackedSessions(mgr);
        }
        for (int i = 0; i < TrackedSessions.Count; i++)
        {
            if (ReferenceEquals(TrackedSessions[i].Session, session)) return TrackedSessions[i];
        }
        string appId = "";
        try { appId = session.SourceAppUserModelId ?? ""; } catch (Exception) { appId = ""; }
        for (int i = 0; i < TrackedSessions.Count; i++)
        {
            if (TrackedSessions[i].AppId == appId) return TrackedSessions[i];
        }
        return null;
    }

    private static bool Invoke(GlobalSystemMediaTransportControlsSession session, string action, Dictionary<string, string> cmd)
    {
        switch (action)
        {
            case "toggle":
                return Await(session.TryTogglePlayPauseAsync());
            case "play":
                return Await(session.TryPlayAsync());
            case "pause":
                return Await(session.TryPauseAsync());
            case "next":
                return Await(session.TrySkipNextAsync());
            case "previous":
                return Await(session.TrySkipPreviousAsync());
            case "shuffle":
            {
                bool? explicitVal = GetBoolArg(cmd, "shuffle");
                bool targetShuffle;
                if (explicitVal.HasValue)
                {
                    targetShuffle = explicitVal.Value;
                }
                else
                {
                    GlobalSystemMediaTransportControlsSessionPlaybackInfo info = session.GetPlaybackInfo();
                    bool cur = info != null && info.IsShuffleActive.HasValue && info.IsShuffleActive.Value;
                    targetShuffle = !cur;
                }
                return Await(session.TryChangeShuffleActiveAsync(targetShuffle));
            }
            case "repeat":
            {
                MediaPlaybackAutoRepeatMode targetMode = MediaPlaybackAutoRepeatMode.List;
                string req = (GetStrArg(cmd, "repeatMode") ?? "").ToLowerInvariant();
                if (req == "none") targetMode = MediaPlaybackAutoRepeatMode.None;
                else if (req == "list") targetMode = MediaPlaybackAutoRepeatMode.List;
                else if (req == "track") targetMode = MediaPlaybackAutoRepeatMode.Track;
                else
                {
                    GlobalSystemMediaTransportControlsSessionPlaybackInfo info = session.GetPlaybackInfo();
                    MediaPlaybackAutoRepeatMode? cur = info != null ? info.AutoRepeatMode : null;
                    if (cur == MediaPlaybackAutoRepeatMode.List) targetMode = MediaPlaybackAutoRepeatMode.Track;
                    else if (cur == MediaPlaybackAutoRepeatMode.Track) targetMode = MediaPlaybackAutoRepeatMode.None;
                    else targetMode = MediaPlaybackAutoRepeatMode.List;
                }
                return Await(session.TryChangeAutoRepeatModeAsync(targetMode));
            }
            case "seek":
            {
                double? reqSec = GetDoubleArg(cmd, "positionSec");
                if (!reqSec.HasValue) throw new Exception("Falta positionSec para buscar");
                GlobalSystemMediaTransportControlsSessionTimelineProperties tl = session.GetTimelineProperties();
                double durationSec = Math.Max(0.0, (tl.EndTime - tl.StartTime).TotalSeconds);
                double clampedSec = Math.Max(0.0, Math.Min(reqSec.Value, durationSec));
                long ticks = tl.StartTime.Ticks + (long)(clampedSec * 10000000.0);
                return Await(session.TryChangePlaybackPositionAsync(ticks));
            }
            default:
                throw new Exception("Accion desconocida: " + action);
        }
    }

    private static void WriteControl(string idRaw, Dictionary<string, string> cmd)
    {
        GlobalSystemMediaTransportControlsSessionManager mgr = EnsureManager();
        if (mgr == null)
        {
            WriteError(idRaw, "Sin acceso a las sesiones de medios de Windows");
            return;
        }
        string requested = GetStrArg(cmd, "sessionId") ?? "";
        string action = GetStrArg(cmd, "action") ?? "";
        GlobalSystemMediaTransportControlsSession target = null;
        TrackedSession tracked = null;
        if (requested.Length > 0)
        {
            tracked = FindTrackedById(mgr, requested);
            if (tracked == null)
            {
                WriteError(idRaw, "No encontre la sesion: " + requested);
                return;
            }
            target = tracked.Session;
        }
        else
        {
            try { target = mgr.GetCurrentSession(); } catch (Exception) { target = null; }
            if (target == null)
            {
                WriteError(idRaw, "No hay sesion de musica activa");
                return;
            }
            tracked = FindTrackedBySession(mgr, target);
        }

        bool ok;
        if (action == "volume" || action == "mute")
        {
            string appId = tracked != null ? tracked.AppId : "";
            if (appId.Length == 0)
            {
                try { appId = target.SourceAppUserModelId ?? ""; } catch (Exception) { appId = ""; }
            }
            string audioError = ApplyAudioControl(appId, action, cmd);
            if (audioError != null)
            {
                WriteError(idRaw, audioError);
                return;
            }
            ok = true;
        }
        else
        {
            ok = Invoke(target, action, cmd);
        }
        if (ok)
        {
            // Despues de cambiar pista o estado, releemos propiedades en el siguiente poll y durante 1,2 s (P2-2).
            if (action == "next" || action == "previous" || action == "play" || action == "toggle")
            {
                long untilTicks = DateTime.UtcNow.Ticks + 12L * 1000000L;
                for (int i = 0; i < TrackedSessions.Count; i++)
                {
                    Interlocked.Exchange(ref TrackedSessions[i].PropsDirty, 1);
                    TrackedSessions[i].ForcePropsUntilTicks = untilTicks;
                }
            }
            OutBuf.Length = 0;
            OutBuf.Append('{');
            AppendId(OutBuf, idRaw);
            OutBuf.Append(",\"ok\":true}");
            FlushOut();
        }
        else
        {
            WriteError(idRaw, "La app no acepto la accion: " + action);
        }
    }

    // -------------------------------------------------------------------------
    // Sistema (red, disco E/S, GPU NVML, procesos NtQuerySystemInformation)
    // -------------------------------------------------------------------------

    private static void WriteSystem(string idRaw, Dictionary<string, string> cmd)
    {
        DetectArchitectures();
        bool wantNet = GetBoolArg(cmd, "net") ?? true;
        bool wantDisk = GetBoolArg(cmd, "disk") ?? true;
        bool wantGpu = GetBoolArg(cmd, "gpu") ?? true;
        bool wantProcesses = GetBoolArg(cmd, "processes") ?? false;
        string gpuMode = (GetStrArg(cmd, "gpuMode") ?? Environment.GetEnvironmentVariable("ORCA_NOW_PLAYING_GPU_SOURCE") ?? "auto").Trim().ToLowerInvariant();
        string gpuFilter = (GetStrArg(cmd, "gpuFilter") ?? Environment.GetEnvironmentVariable("ORCA_NOW_PLAYING_GPU_FILTER") ?? "").Trim();

        long ts = (DateTime.UtcNow.Ticks - EpochTicks) / 10000L;
        OutBuf.Length = 0;
        OutBuf.Append('{');
        AppendId(OutBuf, idRaw);
        OutBuf.Append(",\"ok\":true,\"ts\":"); OutBuf.Append(ts);
        OutBuf.Append(",\"cpuCount\":"); OutBuf.Append(Environment.ProcessorCount);
        OutBuf.Append(",\"hostArch\":"); AppendJsonString(OutBuf, archHostCached);
        OutBuf.Append(",\"helperArch\":"); AppendJsonString(OutBuf, archHelperCached);
        if (wantNet)
        {
            OutBuf.Append(",\"net\":");
            AppendNetwork(OutBuf);
        }
        if (wantDisk)
        {
            OutBuf.Append(",\"disk\":");
            AppendDiskIo(OutBuf);
        }
        if (wantGpu)
        {
            string gpuSource = "none";
            OutBuf.Append(",\"gpu\":");
            AppendGpu(OutBuf, gpuMode == "generic", gpuFilter, out gpuSource);
            OutBuf.Append(",\"gpuSource\":"); AppendJsonString(OutBuf, gpuSource);
        }
        if (wantProcesses)
        {
            long idleTime, kernelTime, userTime;
            long sysTotalTicks = 0;
            if (GetSystemTimes(out idleTime, out kernelTime, out userTime))
            {
                sysTotalTicks = kernelTime + userTime;
            }
            OutBuf.Append(",\"sysTotalTicks\":"); OutBuf.Append(sysTotalTicks);
            OutBuf.Append(",\"processes\":");
            AppendProcesses(OutBuf);
        }
        OutBuf.Append('}');
        FlushOut();
    }

    // Red: GetIfTable2 (contadores de 64 bits). Filtra loopback, tuneles, interfaces caidas y
    // adaptadores de filtro NDIS/WFP para no duplicar trafico.
    private static void AppendNetwork(StringBuilder sb)
    {
        IntPtr tablePtr = IntPtr.Zero;
        try
        {
            if (GetIfTable2(out tablePtr) != 0 || tablePtr == IntPtr.Zero)
            {
                sb.Append("null");
                return;
            }
            uint count = (uint)Marshal.ReadInt32(tablePtr, 0);
            // MIB_IF_TABLE2 (64 bits: x64 y ARM64, modelo LLP64): NumEntries (4) + pad (4) -> Table[0] en offset 8.
            // MIB_IF_ROW2 mide 1352 bytes: InOctets en 1208, OutOctets en 1280.
            const int ROW_SIZE = 1352;
            const int OFF_TYPE = 1128;
            const int OFF_FLAGS = 1152;
            const int OFF_OPER_STATUS = 1156;
            const int OFF_IN_OCTETS = 1208;
            const int OFF_OUT_OCTETS = 1280;

            ulong rx = 0;
            ulong tx = 0;
            int ifCount = 0;
            ulong fallbackRx = 0;
            ulong fallbackTx = 0;
            int fallbackCount = 0;

            for (uint i = 0; i < count; i++)
            {
                IntPtr row = new IntPtr(tablePtr.ToInt64() + 8 + ((long)i * ROW_SIZE));
                int operStatus = Marshal.ReadInt32(row, OFF_OPER_STATUS);
                if (operStatus != 1) continue; // IfOperStatusUp

                int ifType = Marshal.ReadInt32(row, OFF_TYPE);
                if (ifType == 24 || ifType == 131) continue; // Loopback (24) y Tunnel (131)

                byte flags = Marshal.ReadByte(row, OFF_FLAGS);
                bool isHardware = (flags & 0x01) != 0;
                bool isFilter = (flags & 0x02) != 0;
                if (isFilter) continue; // Evita duplicar por filtros WFP/QoS/NDIS

                ulong inOctets = (ulong)Marshal.ReadInt64(row, OFF_IN_OCTETS);
                ulong outOctets = (ulong)Marshal.ReadInt64(row, OFF_OUT_OCTETS);

                if (isHardware)
                {
                    rx += inOctets;
                    tx += outOctets;
                    ifCount++;
                }
                else if (inOctets > 0 || outOctets > 0)
                {
                    fallbackRx += inOctets;
                    fallbackTx += outOctets;
                    fallbackCount++;
                }
            }

            if (ifCount == 0 && fallbackCount > 0)
            {
                rx = fallbackRx;
                tx = fallbackTx;
                ifCount = fallbackCount;
            }

            sb.Append("{\"rxBytes\":"); sb.Append(rx);
            sb.Append(",\"txBytes\":"); sb.Append(tx);
            sb.Append(",\"ifCount\":"); sb.Append(ifCount);
            sb.Append('}');
        }
        catch (Exception)
        {
            sb.Append("null");
        }
        finally
        {
            if (tablePtr != IntPtr.Zero) FreeMibTable(tablePtr);
        }
    }

    // Disco E/S: IOCTL_DISK_PERFORMANCE con acceso 0 (sin privilegios de administrador).
    private static int[] ActivePhysicalDrives()
    {
        long now = DateTime.UtcNow.Ticks;
        if (cachedDrives != null && (now - cachedDrivesAt) < 60L * 10000000L)
        {
            return cachedDrives;
        }
        List<int> found = new List<int>();
        for (int i = 0; i < 16; i++)
        {
            IntPtr h = CreateFile("\\\\.\\PhysicalDrive" + i, 0, FILE_SHARE_READ | FILE_SHARE_WRITE, IntPtr.Zero, OPEN_EXISTING, 0, IntPtr.Zero);
            if (h == INVALID_HANDLE_VALUE) continue;
            try
            {
                uint returned;
                if (DeviceIoControl(h, IOCTL_DISK_PERFORMANCE, IntPtr.Zero, 0, DiskPerfBuf, DiskPerfBuf.Length, out returned, IntPtr.Zero) && returned >= 16)
                {
                    found.Add(i);
                }
            }
            finally
            {
                CloseHandle(h);
            }
        }
        cachedDrives = found.ToArray();
        cachedDrivesAt = now;
        return cachedDrives;
    }

    private static void AppendDiskIo(StringBuilder sb)
    {
        try
        {
            int[] drives = ActivePhysicalDrives();
            if (drives.Length == 0)
            {
                sb.Append("null");
                return;
            }
            long readBytes = 0;
            long writeBytes = 0;
            int okCount = 0;
            for (int idx = 0; idx < drives.Length; idx++)
            {
                IntPtr h = CreateFile("\\\\.\\PhysicalDrive" + drives[idx], 0, FILE_SHARE_READ | FILE_SHARE_WRITE, IntPtr.Zero, OPEN_EXISTING, 0, IntPtr.Zero);
                if (h == INVALID_HANDLE_VALUE) continue;
                try
                {
                    uint returned;
                    if (DeviceIoControl(h, IOCTL_DISK_PERFORMANCE, IntPtr.Zero, 0, DiskPerfBuf, DiskPerfBuf.Length, out returned, IntPtr.Zero) && returned >= 16)
                    {
                        readBytes += BitConverter.ToInt64(DiskPerfBuf, 0);
                        writeBytes += BitConverter.ToInt64(DiskPerfBuf, 8);
                        okCount++;
                    }
                }
                finally
                {
                    CloseHandle(h);
                }
            }
            if (okCount == 0)
            {
                sb.Append("null");
                return;
            }
            sb.Append("{\"readBytes\":"); sb.Append(readBytes);
            sb.Append(",\"writeBytes\":"); sb.Append(writeBytes);
            sb.Append(",\"drives\":"); sb.Append(okCount);
            sb.Append('}');
        }
        catch (Exception)
        {
            sb.Append("null");
        }
    }

    // GPU: P/Invoke dinamico a nvml.dll (si no existe, queda en null sin error).
    private static T LoadProc<T>(IntPtr lib, string name) where T : class
    {
        IntPtr ptr = GetProcAddress(lib, name);
        if (ptr == IntPtr.Zero) return null;
        return Marshal.GetDelegateForFunctionPointer(ptr, typeof(T)) as T;
    }

    private static bool EnsureNvml()
    {
        if (nvmlChecked) return nvmlReady;
        nvmlChecked = true;
        try
        {
            nvmlLib = LoadLibrary("nvml.dll");
            if (nvmlLib == IntPtr.Zero)
            {
                nvmlLib = LoadLibrary(@"C:\Program Files\NVIDIA Corporation\NVSMI\nvml.dll");
            }
            if (nvmlLib == IntPtr.Zero) return false;

            NvmlInitFn init = LoadProc<NvmlInitFn>(nvmlLib, "nvmlInit_v2") ?? LoadProc<NvmlInitFn>(nvmlLib, "nvmlInit");
            fnNvmlShutdown = LoadProc<NvmlShutdownFn>(nvmlLib, "nvmlShutdown");
            NvmlDeviceGetCountFn getCount = LoadProc<NvmlDeviceGetCountFn>(nvmlLib, "nvmlDeviceGetCount_v2") ?? LoadProc<NvmlDeviceGetCountFn>(nvmlLib, "nvmlDeviceGetCount");
            NvmlDeviceGetHandleByIndexFn getHandle = LoadProc<NvmlDeviceGetHandleByIndexFn>(nvmlLib, "nvmlDeviceGetHandleByIndex_v2") ?? LoadProc<NvmlDeviceGetHandleByIndexFn>(nvmlLib, "nvmlDeviceGetHandleByIndex");
            NvmlDeviceGetNameFn getName = LoadProc<NvmlDeviceGetNameFn>(nvmlLib, "nvmlDeviceGetName");
            fnNvmlUtil = LoadProc<NvmlDeviceGetUtilizationRatesFn>(nvmlLib, "nvmlDeviceGetUtilizationRates");
            fnNvmlMem = LoadProc<NvmlDeviceGetMemoryInfoFn>(nvmlLib, "nvmlDeviceGetMemoryInfo");
            fnNvmlTemp = LoadProc<NvmlDeviceGetTemperatureFn>(nvmlLib, "nvmlDeviceGetTemperature");

            if (init == null || getCount == null || getHandle == null || fnNvmlUtil == null || fnNvmlMem == null)
            {
                FreeLibrary(nvmlLib);
                nvmlLib = IntPtr.Zero;
                return false;
            }
            if (init() != 0)
            {
                FreeLibrary(nvmlLib);
                nvmlLib = IntPtr.Zero;
                return false;
            }
            uint count;
            if (getCount(out count) != 0 || count == 0)
            {
                if (fnNvmlShutdown != null) fnNvmlShutdown();
                FreeLibrary(nvmlLib);
                nvmlLib = IntPtr.Zero;
                return false;
            }
            IntPtr dev;
            if (getHandle(0, out dev) != 0 || dev == IntPtr.Zero)
            {
                if (fnNvmlShutdown != null) fnNvmlShutdown();
                FreeLibrary(nvmlLib);
                nvmlLib = IntPtr.Zero;
                return false;
            }
            nvmlDevice = dev;
            if (getName != null)
            {
                byte[] nameBuf = new byte[96];
                if (getName(dev, nameBuf, (uint)nameBuf.Length) == 0)
                {
                    int len = Array.IndexOf<byte>(nameBuf, 0);
                    if (len < 0) len = nameBuf.Length;
                    nvmlGpuName = Encoding.UTF8.GetString(nameBuf, 0, len).Trim();
                }
            }
            nvmlReady = true;
            return true;
        }
        catch (Exception)
        {
            nvmlReady = false;
            return false;
        }
    }

    private static void ReleaseRawCom(IntPtr ptr)
    {
        if (ptr == IntPtr.Zero) return;
        try
        {
            IntPtr vtable = Marshal.ReadIntPtr(ptr);
            IntPtr relPtr = Marshal.ReadIntPtr(vtable, 2 * IntPtr.Size);
            ComReleaseFn rel = Marshal.GetDelegateForFunctionPointer(relPtr, typeof(ComReleaseFn)) as ComReleaseFn;
            if (rel != null) rel(ptr);
        }
        catch (Exception)
        {
        }
    }

    private static void ResetGenericGpu()
    {
        if (genericPdhQuery != IntPtr.Zero)
        {
            try { PdhCloseQuery(genericPdhQuery); } catch (Exception) { }
            genericPdhQuery = IntPtr.Zero;
        }
        genericPdhDedCounter = IntPtr.Zero;
        genericPdhShrCounter = IntPtr.Zero;
        genericPdhEngCounter = IntPtr.Zero;
        genericPdhPrimed = false;
        genericGpuPrevNodes = null;
        genericGpuPrevTicks = 0;
        genericGpuReady = false;
        genericGpuUseD3d = false;
    }

    private static List<GpuAdapterCandidate> EnumerateDxgiAdapters()
    {
        List<GpuAdapterCandidate> list = new List<GpuAdapterCandidate>();
        IntPtr factory = IntPtr.Zero;
        try
        {
            Guid iidFactory1 = new Guid("770aae78-f26f-4dba-a829-253c83d1b387");
            if (CreateDXGIFactory1(ref iidFactory1, out factory) != 0 || factory == IntPtr.Zero)
            {
                return list;
            }
            IntPtr factoryVtable = Marshal.ReadIntPtr(factory);
            IntPtr enumPtr = Marshal.ReadIntPtr(factoryVtable, 12 * IntPtr.Size);
            DxgiEnumAdapters1Fn enumAdapters1 = Marshal.GetDelegateForFunctionPointer(enumPtr, typeof(DxgiEnumAdapters1Fn)) as DxgiEnumAdapters1Fn;
            if (enumAdapters1 == null) return list;

            for (uint idx = 0; idx < 16; idx++)
            {
                IntPtr adapter = IntPtr.Zero;
                int hr = enumAdapters1(factory, idx, out adapter);
                if (hr != 0 || adapter == IntPtr.Zero) break;
                try
                {
                    IntPtr adapterVtable = Marshal.ReadIntPtr(adapter);
                    IntPtr descPtr = Marshal.ReadIntPtr(adapterVtable, 10 * IntPtr.Size);
                    DxgiGetDesc1Fn getDesc1 = Marshal.GetDelegateForFunctionPointer(descPtr, typeof(DxgiGetDesc1Fn)) as DxgiGetDesc1Fn;
                    if (getDesc1 == null) continue;
                    DXGI_ADAPTER_DESC1 desc;
                    if (getDesc1(adapter, out desc) != 0) continue;
                    if ((desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE) != 0) continue;
                    if (desc.VendorId == 0x1414) continue; // Microsoft Basic Render Driver
                    string name = (desc.Description ?? "").Trim();
                    if (name.Length == 0) continue;
                    ulong ded = desc.DedicatedVideoMemory.ToUInt64();
                    ulong shr = desc.SharedSystemMemory.ToUInt64();
                    GpuAdapterCandidate cand = new GpuAdapterCandidate();
                    cand.Name = name;
                    cand.VendorId = desc.VendorId;
                    cand.Dedicated = ded;
                    cand.Shared = shr;
                    cand.LuidLow = desc.AdapterLuidLow;
                    cand.LuidHigh = desc.AdapterLuidHigh;
                    cand.IsDiscrete = ded >= INTEGRATED_DEDICATED_THRESHOLD;
                    list.Add(cand);
                }
                finally
                {
                    ReleaseRawCom(adapter);
                }
            }
        }
        catch (Exception)
        {
        }
        finally
        {
            ReleaseRawCom(factory);
        }
        return list;
    }

    private static void WriteInt32Le(byte[] buf, int offset, int value)
    {
        buf[offset] = (byte)(value & 0xFF);
        buf[offset + 1] = (byte)((value >> 8) & 0xFF);
        buf[offset + 2] = (byte)((value >> 16) & 0xFF);
        buf[offset + 3] = (byte)((value >> 24) & 0xFF);
    }

    private static bool QueryD3dAdapterNodeCount(uint luidLow, int luidHigh, out int nodeCount)
    {
        nodeCount = 0;
        if (IntPtr.Size != 8) return false;
        Array.Clear(D3dQueryBuf, 0, D3dQueryBuf.Length);
        // D3DKMT_QUERYSTATISTICS (64 bits: x64 y ARM64, modelo LLP64):
        // Type=0 (ADAPTER) en offset 0, AdapterLuid en offset 4 (LowPart 4, HighPart 8),
        // QueryResult en offset 24 (NodeCount en offset 28), QueryNode.NodeId en offset 800.
        WriteInt32Le(D3dQueryBuf, 0, 0);
        WriteInt32Le(D3dQueryBuf, 4, unchecked((int)luidLow));
        WriteInt32Le(D3dQueryBuf, 8, luidHigh);
        if (D3DKMTQueryStatistics(D3dQueryBuf) != 0) return false;
        uint count = BitConverter.ToUInt32(D3dQueryBuf, 28);
        if (count == 0) return false;
        nodeCount = count > 64 ? 64 : (int)count;
        return true;
    }

    private static long[] QueryD3dNodeRunningTimes(uint luidLow, int luidHigh)
    {
        int count;
        if (!QueryD3dAdapterNodeCount(luidLow, luidHigh, out count)) return null;
        long[] times = new long[count];
        for (int node = 0; node < count; node++)
        {
            Array.Clear(D3dQueryBuf, 0, D3dQueryBuf.Length);
            WriteInt32Le(D3dQueryBuf, 0, 5); // D3DKMT_QUERYSTATISTICS_NODE = 5
            WriteInt32Le(D3dQueryBuf, 4, unchecked((int)luidLow));
            WriteInt32Le(D3dQueryBuf, 8, luidHigh);
            WriteInt32Le(D3dQueryBuf, 800, node);
            if (D3DKMTQueryStatistics(D3dQueryBuf) != 0) return null;
            times[node] = BitConverter.ToInt64(D3dQueryBuf, 24);
        }
        return times;
    }

    private static double? ReadPdhDouble(IntPtr counter)
    {
        if (counter == IntPtr.Zero) return null;
        uint type;
        PDH_FMT_COUNTERVALUE_DOUBLE val;
        if (PdhGetFormattedCounterValue(counter, PDH_FMT_DOUBLE | PDH_FMT_NOCAP100, out type, out val) != 0) return null;
        if (val.CStatus > 1 || double.IsNaN(val.DoubleValue) || double.IsInfinity(val.DoubleValue)) return null;
        return val.DoubleValue;
    }

    private static double? ReadPdhEngineMaxPercent(IntPtr counter)
    {
        if (counter == IntPtr.Zero) return null;
        uint size = 0;
        uint count = 0;
        uint fmt = PDH_FMT_DOUBLE | PDH_FMT_NOCAP100;
        if (PdhGetFormattedCounterArrayW(counter, fmt, ref size, out count, IntPtr.Zero) != PDH_MORE_DATA || size == 0)
        {
            return null;
        }
        IntPtr buf = Marshal.AllocHGlobal((int)size);
        try
        {
            if (PdhGetFormattedCounterArrayW(counter, fmt, ref size, out count, buf) != 0) return null;
            int itemSize = IntPtr.Size + 16; // szName (IntPtr) + CStatus (4) + pad (4) + double (8)
            Dictionary<string, double> byType = new Dictionary<string, double>();
            for (uint i = 0; i < count; i++)
            {
                IntPtr item = new IntPtr(buf.ToInt64() + ((long)i * itemSize));
                uint cstatus = (uint)Marshal.ReadInt32(item, IntPtr.Size);
                if (cstatus > 1) continue;
                IntPtr namePtr = Marshal.ReadIntPtr(item, 0);
                if (namePtr == IntPtr.Zero) continue;
                string name = Marshal.PtrToStringUni(namePtr) ?? "";
                int idx = name.IndexOf("engtype_", StringComparison.OrdinalIgnoreCase);
                string engType = idx >= 0 ? name.Substring(idx + 8) : "other";
                double v = BitConverter.Int64BitsToDouble(Marshal.ReadInt64(item, IntPtr.Size + 8));
                if (double.IsNaN(v) || double.IsInfinity(v) || v < 0) continue;
                double cur;
                byType.TryGetValue(engType, out cur);
                byType[engType] = cur + v;
            }
            double peak = 0.0;
            foreach (KeyValuePair<string, double> kv in byType)
            {
                if (kv.Value > peak) peak = kv.Value;
            }
            return peak > 100.0 ? 100.0 : peak;
        }
        finally
        {
            Marshal.FreeHGlobal(buf);
        }
    }

    private static bool EnsureGenericGpu(string filter)
    {
        string normFilter = (filter ?? "").Trim().ToLowerInvariant();
        if (normFilter != genericGpuFilterKey)
        {
            ResetGenericGpu();
            genericGpuChecked = false;
            genericGpuRetryAfterTicks = 0;
            genericGpuFilterKey = normFilter;
        }
        if (genericGpuReady) return true;
        long nowTicks = DateTime.UtcNow.Ticks;
        if (genericGpuChecked && nowTicks < genericGpuRetryAfterTicks) return false;
        genericGpuChecked = true;
        genericGpuRetryAfterTicks = nowTicks + 30L * 10000000L;

        try
        {
            List<GpuAdapterCandidate> adapters = EnumerateDxgiAdapters();
            if (adapters.Count == 0) return false;

            if (normFilter.Length > 0)
            {
                List<GpuAdapterCandidate> filtered = new List<GpuAdapterCandidate>();
                for (int i = 0; i < adapters.Count; i++)
                {
                    if (adapters[i].Name.ToLowerInvariant().Contains(normFilter)) filtered.Add(adapters[i]);
                }
                if (filtered.Count > 0) adapters = filtered;
            }

            // Seleccion estable y determinista entre varias GPU:
            // 1) discreta (>= 512 MB dedicados) antes que integrada;
            // 2) mayor memoria dedicada; 3) mayor memoria compartida; 4) orden alfabetico y LUID.
            adapters.Sort(delegate(GpuAdapterCandidate a, GpuAdapterCandidate b)
            {
                if (a.IsDiscrete != b.IsDiscrete) return b.IsDiscrete ? 1 : -1;
                int c = b.Dedicated.CompareTo(a.Dedicated);
                if (c != 0) return c;
                c = b.Shared.CompareTo(a.Shared);
                if (c != 0) return c;
                c = string.Compare(a.Name, b.Name, StringComparison.OrdinalIgnoreCase);
                if (c != 0) return c;
                return a.LuidLow.CompareTo(b.LuidLow);
            });

            GpuAdapterCandidate chosen = null;
            long[] initialNodes = null;
            for (int i = 0; i < adapters.Count; i++)
            {
                long[] nodes = QueryD3dNodeRunningTimes(adapters[i].LuidLow, adapters[i].LuidHigh);
                if (nodes != null && nodes.Length > 0)
                {
                    chosen = adapters[i];
                    initialNodes = nodes;
                    break;
                }
            }
            if (chosen == null) chosen = adapters[0];

            genericGpuName = chosen.Name;
            genericGpuLuidLow = chosen.LuidLow;
            genericGpuLuidHigh = chosen.LuidHigh;
            genericGpuDedicatedTotal = chosen.Dedicated;
            genericGpuSharedLimit = chosen.Shared;
            genericGpuIntegrated = !chosen.IsDiscrete;
            genericGpuUseD3d = initialNodes != null && initialNodes.Length > 0;
            genericGpuPrevNodes = initialNodes;
            genericGpuPrevTicks = DateTime.UtcNow.Ticks;

            string luidToken = string.Format(CultureInfo.InvariantCulture, "luid_0x{0:X8}_0x{1:X8}_phys_0", unchecked((uint)chosen.LuidHigh), chosen.LuidLow);
            IntPtr query;
            if (PdhOpenQueryW(null, IntPtr.Zero, out query) == 0 && query != IntPtr.Zero)
            {
                genericPdhQuery = query;
                IntPtr cDed;
                if (PdhAddEnglishCounterW(query, "\\GPU Adapter Memory(" + luidToken + ")\\Dedicated Usage", IntPtr.Zero, out cDed) == 0)
                {
                    genericPdhDedCounter = cDed;
                }
                IntPtr cShr;
                if (PdhAddEnglishCounterW(query, "\\GPU Adapter Memory(" + luidToken + ")\\Shared Usage", IntPtr.Zero, out cShr) == 0)
                {
                    genericPdhShrCounter = cShr;
                }
                if (!genericGpuUseD3d)
                {
                    IntPtr cEng;
                    if (PdhAddEnglishCounterW(query, "\\GPU Engine(pid_*_" + luidToken + "_*)\\Utilization Percentage", IntPtr.Zero, out cEng) == 0)
                    {
                        genericPdhEngCounter = cEng;
                    }
                }
                PdhCollectQueryData(query);
                genericPdhPrimed = true;
            }

            if (!genericGpuUseD3d && genericPdhEngCounter == IntPtr.Zero)
            {
                ResetGenericGpu();
                return false;
            }
            genericGpuReady = true;
            return true;
        }
        catch (Exception)
        {
            ResetGenericGpu();
            return false;
        }
    }

    private static bool TryAppendGenericGpu(StringBuilder sb, string filter, out string source)
    {
        source = "none";
        if (!EnsureGenericGpu(filter)) return false;
        try
        {
            double util = 0.0;
            if (genericGpuUseD3d)
            {
                long nowTicks = DateTime.UtcNow.Ticks;
                long[] curNodes = QueryD3dNodeRunningTimes(genericGpuLuidLow, genericGpuLuidHigh);
                if (curNodes == null || curNodes.Length == 0)
                {
                    // El adaptador pudo cambiar de LUID tras actualizar driver: reiniciar y reintentar luego.
                    ResetGenericGpu();
                    return false;
                }
                if (genericGpuPrevNodes != null && genericGpuPrevNodes.Length == curNodes.Length)
                {
                    long dt = nowTicks - genericGpuPrevTicks;
                    if (dt > 10000L) // >= 1 ms en ticks de 100 ns
                    {
                        double maxPct = 0.0;
                        for (int i = 0; i < curNodes.Length; i++)
                        {
                            long d = curNodes[i] - genericGpuPrevNodes[i];
                            if (d <= 0) continue;
                            double pct = ((double)d / (double)dt) * 100.0;
                            if (pct > maxPct) maxPct = pct;
                        }
                        util = maxPct > 100.0 ? 100.0 : maxPct;
                    }
                }
                genericGpuPrevNodes = curNodes;
                genericGpuPrevTicks = nowTicks;
                source = "generic-d3dkmt";
            }

            ulong memUsed = 0;
            if (genericPdhQuery != IntPtr.Zero)
            {
                PdhCollectQueryData(genericPdhQuery);
                if (!genericGpuUseD3d)
                {
                    double? engPct = ReadPdhEngineMaxPercent(genericPdhEngCounter);
                    if (engPct.HasValue) util = engPct.Value;
                    source = "generic-pdh";
                }
                double? dedVal = ReadPdhDouble(genericPdhDedCounter);
                double? shrVal = ReadPdhDouble(genericPdhShrCounter);
                ulong dedBytes = dedVal.HasValue && dedVal.Value > 0 ? (ulong)dedVal.Value : 0UL;
                ulong shrBytes = shrVal.HasValue && shrVal.Value > 0 ? (ulong)shrVal.Value : 0UL;
                memUsed = genericGpuIntegrated ? (shrBytes + dedBytes) : dedBytes;
            }

            sb.Append("{\"name\":"); AppendJsonString(sb, genericGpuName);
            sb.Append(",\"util\":"); sb.Append(Math.Round(util, 1).ToString(CultureInfo.InvariantCulture));
            sb.Append(",\"memUsed\":"); sb.Append(memUsed);
            if (genericGpuIntegrated)
            {
                // GPU integrada: no inventar VRAM total; informar memoria compartida usada y limite compartido.
                sb.Append(",\"memTotal\":null,\"memKind\":\"shared\"");
                sb.Append(",\"sharedLimit\":"); sb.Append(genericGpuSharedLimit);
            }
            else
            {
                sb.Append(",\"memTotal\":"); sb.Append(genericGpuDedicatedTotal);
                sb.Append(",\"memKind\":\"dedicated\"");
            }
            sb.Append(",\"temp\":null,\"source\":"); AppendJsonString(sb, source);
            sb.Append('}');
            return true;
        }
        catch (Exception)
        {
            return false;
        }
    }

    private static void AppendGpu(StringBuilder sb, bool forceGeneric, string gpuFilter, out string gpuSource)
    {
        gpuSource = "none";
        if (!forceGeneric && string.IsNullOrEmpty(gpuFilter) && EnsureNvml())
        {
            try
            {
                NvmlUtilization util;
                NvmlMemory mem;
                if (fnNvmlUtil(nvmlDevice, out util) == 0 && fnNvmlMem(nvmlDevice, out mem) == 0)
                {
                    uint temp = 0;
                    bool hasTemp = fnNvmlTemp != null && fnNvmlTemp(nvmlDevice, 0, out temp) == 0;
                    gpuSource = "nvml";
                    sb.Append("{\"name\":"); AppendJsonString(sb, nvmlGpuName);
                    sb.Append(",\"util\":"); sb.Append(util.gpu);
                    sb.Append(",\"memUsed\":"); sb.Append(mem.used);
                    sb.Append(",\"memTotal\":"); sb.Append(mem.total);
                    sb.Append(",\"memKind\":\"dedicated\"");
                    sb.Append(",\"temp\":");
                    if (hasTemp) sb.Append(temp); else sb.Append("null");
                    sb.Append(",\"source\":\"nvml\"}");
                    return;
                }
            }
            catch (Exception)
            {
                // Si NVML falla en lectura, intentamos la via generica WDDM.
            }
        }
        if (!TryAppendGenericGpu(sb, gpuFilter, out gpuSource))
        {
            gpuSource = "none";
            sb.Append("null");
        }
    }

    // Procesos: NtQuerySystemInformation(SystemProcessInformation) en una sola llamada,
    // sin abrir handles de procesos. Offsets de 64 bits validos en x64 y ARM64 (modelo LLP64).
    // Serializa directo al StringBuilder sin crear diccionarios.
    private static void AppendProcesses(StringBuilder sb)
    {
        if (IntPtr.Size != 8)
        {
            sb.Append("null");
            return;
        }
        if (procBufferSize == 0)
        {
            procBufferSize = 512 * 1024;
            procBuffer = Marshal.AllocHGlobal(procBufferSize);
        }
        int needed = 0;
        int status = NtQuerySystemInformation(SystemProcessInformation, procBuffer, procBufferSize, out needed);
        int tries = 0;
        while (status == STATUS_INFO_LENGTH_MISMATCH && tries < 6)
        {
            int nextSize = needed > procBufferSize ? needed + 65536 : procBufferSize * 2;
            Marshal.FreeHGlobal(procBuffer);
            procBuffer = IntPtr.Zero;
            procBufferSize = 0;
            procBuffer = Marshal.AllocHGlobal(nextSize);
            procBufferSize = nextSize;
            status = NtQuerySystemInformation(SystemProcessInformation, procBuffer, procBufferSize, out needed);
            tries++;
        }
        if (status != 0)
        {
            sb.Append("null");
            return;
        }

        sb.Append('[');
        long offset = 0;
        bool first = true;
        for (;;)
        {
            IntPtr entry = new IntPtr(procBuffer.ToInt64() + offset);
            int nextOffset = Marshal.ReadInt32(entry, 0);
            long pid = Marshal.ReadInt64(entry, 80);
            if (pid > 0) // Excluye Idle (PID 0)
            {
                long createTime = Marshal.ReadInt64(entry, 32);
                long userTime = Marshal.ReadInt64(entry, 40);
                long kernelTime = Marshal.ReadInt64(entry, 48);
                ushort nameLenBytes = (ushort)Marshal.ReadInt16(entry, 56);
                IntPtr namePtr = Marshal.ReadIntPtr(entry, 64);
                // WorkingSetPrivateSize (offset 8) coincide con el Administrador de tareas sin inflar DLLs compartidas.
                long workingSet = Marshal.ReadInt64(entry, 8);
                if (workingSet <= 0) workingSet = Marshal.ReadInt64(entry, 144);
                if (nameLenBytes > 0 && namePtr != IntPtr.Zero)
                {
                    string name = Marshal.PtrToStringUni(namePtr, nameLenBytes / 2);
                    if (name.Length > 0)
                    {
                        if (!first) sb.Append(',');
                        first = false;
                        sb.Append("{\"p\":"); sb.Append(pid);
                        sb.Append(",\"c\":"); sb.Append(createTime);
                        sb.Append(",\"n\":"); AppendJsonString(sb, name);
                        sb.Append(",\"t\":"); sb.Append(userTime + kernelTime);
                        sb.Append(",\"m\":"); sb.Append(workingSet);
                        sb.Append('}');
                    }
                }
            }
            if (nextOffset == 0) break;
            offset += nextOffset;
        }
        sb.Append(']');
    }
}
