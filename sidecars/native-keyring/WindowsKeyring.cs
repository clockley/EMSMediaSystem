using System.Runtime.InteropServices;

namespace Ems.Keyring;

internal sealed class WindowsKeyring : IKeyring
{
    private const uint Generic = 1, Enterprise = 3;
    private const int NotFound = 1168;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct NativeCredential
    {
        public uint Flags, Type;
        public string TargetName;
        public nint Comment;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
        public uint BlobSize;
        public nint Blob;
        public uint Persist, AttributeCount;
        public nint Attributes, TargetAlias;
        public string UserName;
    }

    public byte[]? Access(string service, string account, Operation operation, byte[]? secret)
    {
        string target = $"{account}.{service}";
        if (operation == Operation.Delete)
        {
            if (!CredDeleteW(target, Generic, 0) && Marshal.GetLastWin32Error() != NotFound) throw new IOException();
            return null;
        }
        if (operation == Operation.Set)
        {
            var pinned = GCHandle.Alloc(secret, GCHandleType.Pinned);
            try
            {
                var entry = new NativeCredential
                {
                    Type = Generic, TargetName = target, UserName = account, Persist = Enterprise,
                    BlobSize = (uint)secret!.Length, Blob = pinned.AddrOfPinnedObject()
                };
                if (!CredWriteW(ref entry, 0)) throw new IOException();
                return null;
            }
            finally { pinned.Free(); }
        }

        if (!CredReadW(target, Generic, 0, out nint pointer))
        {
            if (Marshal.GetLastWin32Error() == NotFound) return null;
            throw new IOException();
        }
        try
        {
            var entry = Marshal.PtrToStructure<NativeCredential>(pointer);
            try { return NativeKeyring.CopySecret(entry.Blob, entry.BlobSize); }
            finally
            {
                if (entry.BlobSize != 0) Marshal.Copy(new byte[entry.BlobSize], 0, entry.Blob, (int)entry.BlobSize);
            }
        }
        finally { CredFree(pointer); }
    }

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern bool CredReadW(string target, uint type, uint flags, out nint entry);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern bool CredWriteW(ref NativeCredential entry, uint flags);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern bool CredDeleteW(string target, uint type, uint flags);
    [DllImport("advapi32.dll")] private static extern void CredFree(nint entry);
}
