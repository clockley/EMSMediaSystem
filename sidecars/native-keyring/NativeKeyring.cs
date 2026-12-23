using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace Ems.Keyring;

public enum Operation { Get, Set, Delete }

public interface IKeyring
{
    // Get returns an owned buffer, or null for an absent entry. All backend failures throw.
    byte[]? Access(string service, string account, Operation operation, byte[]? secret);
}

public static class NativeKeyring
{
    public static IKeyring? Create() =>
        OperatingSystem.IsLinux() ? new SecretService() :
        OperatingSystem.IsWindows() ? new WindowsKeyring() :
        OperatingSystem.IsMacOS() ? new MacKeychain() : null;

    internal static byte[] CopySecret(nint pointer, nuint size)
    {
        if (size > 4096) return []; // Report an oversized entry as corrupt without allocating it.
        var bytes = new byte[(int)size];
        if (bytes.Length != 0) Marshal.Copy(pointer, bytes, 0, bytes.Length);
        return bytes;
    }
    public const string SigningAccount = "request-signing-p256-v1";

    // Keep the v1 service name. Use realpath on Unix and the
    // verbatim (\\?\...) final handle path on Windows, both hashed as UTF-8.
    public static string? ProfileService(string? path, string name)
    {
        if (string.IsNullOrEmpty(path) || !Path.IsPathFullyQualified(path) || !Directory.Exists(path)) return null;
        try
        {
            string? canonical;
            if (OperatingSystem.IsWindows())
            {
                const uint OpenExisting = 3, BackupSemantics = 0x02000000;
                using var handle = CreateFileW(path, 0, FileShare.ReadWrite | FileShare.Delete, 0, OpenExisting, BackupSemantics, 0);
                if (handle.IsInvalid) return null;
                var buffer = new StringBuilder(32768);
                uint length = GetFinalPathNameByHandleW(handle, buffer, (uint)buffer.Capacity, 0);
                if (length == 0 || length >= buffer.Capacity) return null;
                canonical = buffer.ToString();
            }
            else
            {
                nint resolved = realpath(path, 0);
                if (resolved == 0) return null;
                try { canonical = Marshal.PtrToStringUTF8(resolved); }
                finally { free(resolved); }
            }
            if (canonical == null) return null;
            byte[] digest = SHA256.HashData(Encoding.UTF8.GetBytes(canonical));
            return $"church.ems.{name}.credentials.v1." + Convert.ToHexString(digest).ToLowerInvariant();
        }
        catch (Exception) { return null; }
    }

    [DllImport("libc")] private static extern nint realpath(string path, nint buffer);
    [DllImport("libc")] private static extern void free(nint pointer);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern SafeFileHandle CreateFileW(string name, uint access, FileShare share, nint security, uint disposition, uint flags, nint template);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint GetFinalPathNameByHandleW(SafeFileHandle handle, StringBuilder buffer, uint size, uint flags);
}
