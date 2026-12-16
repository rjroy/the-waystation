import { spawnSync } from "node:child_process";
import { sep } from "node:path";

const device = /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i;
const rejected = code => Object.assign(new Error("Windows asset cache rejected."), { code });

export function windowsProfile(path) {
  if (typeof path !== "string" || path.length > 1024 || !path.isWellFormed() ||
      !/^[A-Za-z]:[\\/]/.test(path)) throw rejected("profile");
  const parts = path.slice(3).split(/[\\/]/);
  if (parts.length > 128 || parts.some(part => !part || part.length > 255 ||
      /[\x00-\x1f\x7f<>:"|?*]|[. ]$/.test(part) || device.test(part))) throw rejected("profile");
  return `${path.slice(0, 2)}\\${parts.join("\\")}`;
}

// One non-interactive process per transaction. Only fixed source goes on the
// command line; the profile and authorized bytes are data on a private pipe.
export function windowsCache(root, { files = [], prefix = "", startup, maxCacheBytes, maxCacheEntries, idleMs }) {
  const profile = windowsProfile(root);
  if (sep !== "\\" || files.length > 17 || (prefix && !/^[a-f0-9]{32}$/.test(prefix))) throw rejected("request");
  const lines = [profile, prefix, startup ? 1 : 0, maxCacheBytes, maxCacheEntries, idleMs, files.length];
  for (const { name, bytes } of files) {
    if (!/^[a-f0-9]{64}\.(svg|png)$/.test(name) || bytes.length > 512 * 1024) throw rejected("asset");
    lines.push(name, bytes.toString("base64"));
  }
  const input = Buffer.from(`${lines.join("\n")}\n`);
  // At most 512 KiB of compiled SVGs plus one 512 KiB PNG, base64 and framing.
  if (input.length > 1408 * 1024) throw rejected("size");

  const system = windowsProfile(process.env.SystemRoot);
  const cwd = `${system}\\System32`;
  const powershell = `${cwd}\\WindowsPowerShell\\v1.0`;
  const { USERPROFILE, APPDATA, LOCALAPPDATA, TEMP, TMP } = process.env;
  const result = spawnSync(`${powershell}\\powershell.exe`, [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", helper,
  ], {
    cwd, windowsHide: true, timeout: 4000, maxBuffer: 4096, input, encoding: "utf8",
    env: {
      SystemRoot: system, WINDIR: system, PATH: `${cwd};${system};${powershell}`,
      PSModulePath: `${powershell}\\Modules`, USERPROFILE, APPDATA, LOCALAPPDATA, TEMP, TMP,
    },
  });
  if (result.error) throw result.error;
  if (result.status !== 0 || result.stdout !== "ok") {
    const reason = result.stderr?.trim();
    throw rejected(/^[a-zA-Z0-9:_-]{1,64}$/.test(reason) ? reason : "helper");
  }
}

// Windows PowerShell ships with the .NET Framework compiler. Node's Win32 fs
// API has neither handle-relative opens nor the security descriptor operations
// needed here. Keep this C# 5 compatible. Run reads only the line-framed
// request above; no part of stdin is evaluated by PowerShell.
const helper = String.raw`
$ErrorActionPreference = 'Stop'
try {
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using Handle = Microsoft.Win32.SafeHandles.SafeFileHandle;

public static class WickCache {
    const uint ReadAttributes = 0x80, WriteAttributes = 0x100, Delete = 0x10000;
    const uint ReadControl = 0x20000, Synchronize = 0x100000;
    const uint ListDirectory = 1, ReadData = 1, WriteData = 2;
    const uint OpenExisting = 1, CreateNew = 2, OpenOrCreate = 3;
    const uint DirectoryOnly = 1, Synchronous = 0x20, FileOnly = 0x40, OpenReparsePoint = 0x200000;
    const uint NotFound = 0xc0000034, NoMoreFiles = 0x80000006;
    static readonly string User = WindowsIdentity.GetCurrent().User.Value;
    static readonly Regex Asset = new Regex(@"\A[0-9a-f]{64}\.(svg|png)\z");
    static readonly Regex Temp = new Regex(@"\A\.write-[0-9a-f]{32}\z");

    [StructLayout(LayoutKind.Sequential)]
    struct UnicodeName { public ushort Length, Capacity; public IntPtr Buffer; }
    [StructLayout(LayoutKind.Sequential)]
    struct ObjectAttributes {
        public int Length;
        public IntPtr Parent, Name;
        public uint Flags;
        public IntPtr Security, QualityOfService;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct IoStatus { public IntPtr Status, Information; }
    [StructLayout(LayoutKind.Sequential)]
    struct FileInfo {
        public uint Attributes, CreatedLow, CreatedHigh, AccessLow, AccessHigh, ModifiedLow, ModifiedHigh;
        public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
        public long Modified { get { return ((long)ModifiedHigh << 32) | ModifiedLow; } }
        public long Size { get { return ((long)SizeHigh << 32) | SizeLow; } }
    }

    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern uint QueryDosDevice(string drive, StringBuilder target, int length);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool GetVolumeInformationByHandleW(Handle volume, IntPtr label, int capacity,
        IntPtr serial, IntPtr maxComponent, IntPtr flags, StringBuilder format, int length);
    [DllImport("ntdll.dll")]
    static extern uint NtCreateFile(out Handle file, uint access, ref ObjectAttributes attributes,
        out IoStatus status, IntPtr size, uint flags, uint share, uint disposition,
        uint options, IntPtr extended, uint length);
    [DllImport("ntdll.dll")]
    static extern uint NtQueryDirectoryFile(Handle directory, IntPtr evt, IntPtr routine, IntPtr context,
        out IoStatus status, [Out] byte[] data, int length, int kind, byte single, IntPtr filter, byte restart);
    [DllImport("ntdll.dll")]
    static extern uint NtSetInformationFile(Handle file, out IoStatus status, byte[] data, int length, int kind);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool GetFileInformationByHandle(Handle file, out FileInfo info);
    [DllImport("advapi32.dll", SetLastError=true)]
    static extern bool GetKernelObjectSecurity(Handle file, int sections, [Out] byte[] data, int length, out int needed);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool ReadFile(Handle file, [Out] byte[] data, int length, out int count, IntPtr overlapped);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool WriteFile(Handle file, byte[] data, int length, out int count, IntPtr overlapped);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool SetFileTime(Handle file, IntPtr created, IntPtr accessed, ref long modified);

    static void Require(bool condition, string reason) {
        if (!condition) throw new InvalidDataException(reason);
    }
    static void Win32(bool ok, string operation) {
        if (!ok) throw new InvalidDataException(operation + ":" + Marshal.GetLastWin32Error());
    }
    static void Nt(uint status, string operation) {
        if (status != 0) throw new InvalidDataException(operation + ":" + status.ToString("x8"));
    }

    // Pass a protected DACL at creation, never create publicly and tighten later.
    static byte[] PrivateSecurity(bool directory) {
        string rules = directory ? "OICI" : "";
        var acl = new RawSecurityDescriptor("O:" + User + "D:P(A;" + rules + ";FA;;;" + User + ")");
        var bytes = new byte[acl.BinaryLength];
        acl.GetBinaryForm(bytes, 0);
        return bytes;
    }

    // The first open names a local volume. All others are single-component,
    // relative to an already checked handle. Never reopen a concatenated path.
    static Handle Open(Handle parent, string name, bool directory, uint access, uint disposition, bool optional = false) {
        var length = checked((ushort)(name.Length * 2));
        var text = new UnicodeName { Length = length, Capacity = length, Buffer = Marshal.StringToHGlobalUni(name) };
        var pinned = GCHandle.Alloc(text, GCHandleType.Pinned);
        var security = new GCHandle();
        try {
            var attributes = new ObjectAttributes {
                Length = Marshal.SizeOf(typeof(ObjectAttributes)), Flags = 0x40, // OBJ_CASE_INSENSITIVE
                Parent = parent == null ? IntPtr.Zero : parent.DangerousGetHandle(),
                Name = pinned.AddrOfPinnedObject()
            };
            if (disposition != OpenExisting) {
                security = GCHandle.Alloc(PrivateSecurity(directory), GCHandleType.Pinned);
                attributes.Security = security.AddrOfPinnedObject();
            }
            Handle file;
            IoStatus io;
            // Pin directories against rename. Existing files permit only readers;
            // incomplete writes permit no sharing at all.
            uint share = directory ? 3u : disposition == CreateNew ? 0u : 1u;
            uint status = NtCreateFile(out file, access | Synchronize | ReadAttributes, ref attributes,
                out io, IntPtr.Zero, 0, share, disposition,
                OpenReparsePoint | Synchronous | (directory ? DirectoryOnly : FileOnly), IntPtr.Zero, 0);
            GC.KeepAlive(parent);
            if (optional && status == NotFound) return null;
            Nt(status, directory ? "directory" : "file");
            return file;
        } finally {
            if (security.IsAllocated) security.Free();
            pinned.Free();
            Marshal.FreeHGlobal(text.Buffer);
        }
    }

    static FileInfo Inspect(Handle file, bool directory) {
        FileInfo info;
        Win32(GetFileInformationByHandle(file, out info), "stat");
        Require((info.Attributes & 0x450) == (directory ? 0x10 : 0), "reparseOrDevice");
        Require(directory || (info.Links == 1 && info.Size >= 0), "links");
        return info;
    }

    static void CheckAccess(Handle file, bool profile) {
        int needed;
        var data = new byte[65536];
        Win32(GetKernelObjectSecurity(file, 5, data, data.Length, out needed), "security"); // owner + DACL
        var acl = new RawSecurityDescriptor(data, 0);
        Require(acl.Owner.Value == User && acl.DiscretionaryAcl != null, "owner");
        bool allowed = false;
        foreach (GenericAce entry in acl.DiscretionaryAcl) {
            var ace = entry as CommonAce;
            Require(ace != null && !ace.IsCallback, "ace");
            if (ace.AceQualifier == AceQualifier.AccessDenied) continue;
            Require(ace.AceQualifier == AceQualifier.AccessAllowed, "grant");
            string sid = ace.SecurityIdentifier.Value;
            if (sid == User) allowed = true;
            else if (sid != "S-1-5-18" && sid != "S-1-5-32-544") {
                // The profile may be readable, never writable, by others. The
                // cache and its files must have no other grants whatsoever.
                Require(profile && ((ace.AceFlags & AceFlags.InheritOnly) != 0 ||
                    (ace.AccessMask & 0x500d0156) == 0), "permissions");
            }
        }
        Require(allowed, "user");
    }

    static Handle Profile(string root, List<Handle> path) {
        var target = new StringBuilder(1024);
        Win32(QueryDosDevice(root.Substring(0, 2), target, target.Capacity) != 0, "drive");
        Require(Regex.IsMatch(target.ToString(), @"\A\\Device\\HarddiskVolume[0-9]+\z"), "local");
        // Attribute-only opens don't participate in Windows share checks.
        Handle current = Open(null, target.ToString() + "\\", true, ListDirectory, OpenExisting);
        path.Add(current);
        Inspect(current, true);
        var format = new StringBuilder(64);
        Win32(GetVolumeInformationByHandleW(current, IntPtr.Zero, 0, IntPtr.Zero, IntPtr.Zero,
            IntPtr.Zero, format, format.Capacity), "volume");
        Require(format.ToString() == "NTFS", "format");
        string[] parts = root.Substring(3).Split('\\');
        for (int i = 0; i < parts.Length; ++i) {
            uint access = i == parts.Length - 1 ? ReadControl | ListDirectory : ListDirectory;
            current = Open(current, parts[i], true, access, OpenExisting);
            path.Add(current);
            Inspect(current, true);
        }
        CheckAccess(current, true);
        return current;
    }

    static List<string> Names(Handle directory, int limit) {
        var names = new List<string>();
        var buffer = new byte[1024];
        for (;;) {
            IoStatus io;
            // FileNamesInformation, one entry per call, including "." and "..".
            uint status = NtQueryDirectoryFile(directory, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero,
                out io, buffer, buffer.Length, 12, 1, IntPtr.Zero, 0);
            if (status == NoMoreFiles) return names;
            Nt(status, "list");
            string name = Encoding.Unicode.GetString(buffer, 12, BitConverter.ToInt32(buffer, 8));
            if (name == "." || name == "..") continue;
            Require(Asset.IsMatch(name) || Temp.IsMatch(name), "unexpected");
            names.Add(name);
            Require(names.Count <= limit + 1, "entries");
        }
    }

    static void Remove(Handle file) {
        IoStatus io;
        Nt(NtSetInformationFile(file, out io, new byte[] { 1 }, 1, 13), "delete"); // FileDispositionInformation
    }

    static void Publish(Handle file, Handle directory, string name, byte[] bytes) {
        int count;
        Win32(WriteFile(file, bytes, bytes.Length, out count, IntPtr.Zero), "write");
        Require(count == bytes.Length && Inspect(file, false).Size == count, "shortWrite");
        // FILE_RENAME_INFORMATION: ReplaceIfExists=false, aligned RootDirectory,
        // byte count, then a relative UTF-16 name. No overwrite, even in a race.
        byte[] text = Encoding.Unicode.GetBytes(name);
        int offset = 2 * IntPtr.Size;
        var rename = new byte[offset + 4 + text.Length];
        Array.Copy(BitConverter.GetBytes(directory.DangerousGetHandle().ToInt64()), 0, rename, IntPtr.Size, IntPtr.Size);
        BitConverter.GetBytes(text.Length).CopyTo(rename, offset);
        text.CopyTo(rename, offset + 4);
        IoStatus io;
        Nt(NtSetInformationFile(file, out io, rename, rename.Length, 10), "publish");
        GC.KeepAlive(directory);
    }

    static void Verify(Handle file, FileInfo info, byte[] expected) {
        Require(info.Size == expected.Length, "size");
        var actual = new byte[expected.Length];
        int count;
        Win32(ReadFile(file, actual, actual.Length, out count, IntPtr.Zero), "read");
        Require(count == expected.Length, "shortRead");
        for (int i = 0; i < count; ++i) Require(actual[i] == expected[i], "content");
        long now = DateTime.UtcNow.ToFileTimeUtc();
        Win32(SetFileTime(file, IntPtr.Zero, IntPtr.Zero, ref now), "touch");
    }

    static void Update(Handle directory, string prefix, bool startup, int maxBytes, int maxEntries,
                       int idleMs, Dictionary<string, byte[]> pending) {
        long cutoff = DateTime.UtcNow.AddMilliseconds(-idleMs).ToFileTimeUtc();
        bool installing = pending.Count != 0;
        long size = 0;
        int kept = 0;
        foreach (string name in Names(directory, maxEntries)) {
            bool temp = Temp.IsMatch(name);
            if (!temp && prefix.Length != 0 && !name.StartsWith(prefix, StringComparison.Ordinal)) continue;
            byte[] expected;
            bool warm = pending.TryGetValue(name, out expected);
            uint access = ReadControl | (warm ? ReadData | WriteAttributes : Delete);
            using (Handle file = Open(directory, name, false, access, OpenExisting)) {
                FileInfo info = Inspect(file, false);
                CheckAccess(file, false);
                if (warm) {
                    Verify(file, info, expected);
                    pending.Remove(name);
                } else if (temp || prefix.Length != 0 || startup || info.Modified <= cutoff) {
                    Remove(file);
                    continue;
                }
                size = checked(size + info.Size);
                ++kept;
            }
        }
        if (!installing) return;
        foreach (byte[] bytes in pending.Values) size = checked(size + bytes.Length);
        Require(kept + pending.Count <= maxEntries && size <= maxBytes, "quota");
        var installed = new List<Handle>();
        try {
            foreach (var pair in pending) {
                string temp = ".write-" + Guid.NewGuid().ToString("N");
                Handle file = Open(directory, temp, false, ReadControl | WriteData | Delete, CreateNew);
                installed.Add(file);
                Inspect(file, false);
                CheckAccess(file, false);
                Publish(file, directory, pair.Key, pair.Value);
            }
        } catch {
            foreach (Handle file in installed) Remove(file);
            throw;
        } finally {
            foreach (Handle file in installed) file.Dispose();
        }
    }

    static void Transaction() {
        var input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false, true), false);
        string root = input.ReadLine(), prefix = input.ReadLine();
        bool startup = input.ReadLine() == "1";
        int maxBytes = int.Parse(input.ReadLine()), maxEntries = int.Parse(input.ReadLine());
        int idleMs = int.Parse(input.ReadLine()), count = int.Parse(input.ReadLine());
        var pending = new Dictionary<string, byte[]>();
        for (int i = 0; i < count; ++i) {
            string name = input.ReadLine();
            Require(Asset.IsMatch(name), "name");
            pending.Add(name, Convert.FromBase64String(input.ReadLine()));
        }
        // A kernel mutex serializes adapters across desktop sessions and is
        // abandoned, not left locked, if the process is killed mid-transaction.
        using (var gate = new Mutex(false, @"Global\Waystation-Wick-" + User)) {
            try { Require(gate.WaitOne(1000), "busy"); }
            catch (AbandonedMutexException) { }
            var path = new List<Handle>();
            try {
                Handle profile = Profile(root, path);
                using (Handle cache = Open(profile, "wick-assets", true, ReadControl | ListDirectory,
                        count == 0 ? OpenExisting : OpenOrCreate, count == 0)) {
                    if (cache == null) return;
                    Inspect(cache, true);
                    CheckAccess(cache, false);
                    Update(cache, prefix, startup, maxBytes, maxEntries, idleMs, pending);
                }
            } finally {
                foreach (Handle handle in path) handle.Dispose();
                gate.ReleaseMutex();
            }
        }
    }

    public static void Run() {
        try { Transaction(); Console.Write("ok"); }
        catch (InvalidDataException error) { Console.Error.Write(error.Message); }
    }
}
'@
[WickCache]::Run()
} catch {
    [Console]::Error.Write($_.Exception.GetBaseException().GetType().Name)
    exit 1
}
`;
