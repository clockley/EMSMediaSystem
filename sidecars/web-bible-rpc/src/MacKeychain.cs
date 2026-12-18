using System.Runtime.InteropServices;

namespace WebBibleRpc;

internal sealed class MacKeychain : IKeyring
{
    private const string Security = "/System/Library/Frameworks/Security.framework/Security";
    private const int NotFound = -25300;

    public byte[]? Access(string service, string account, Operation operation, byte[]? secret)
    {
        // Both the hashed service and the provider:UUID account are ASCII.
        int status = SecKeychainFindGenericPassword(0, service.Length, service, account.Length, account,
            out uint size, out nint data, out nint item);
        if (status == NotFound)
        {
            if (operation == Operation.Set && SecKeychainAddGenericPassword(0, service.Length, service,
                account.Length, account, secret!.Length, secret, 0) != 0) throw new IOException();
            return null;
        }
        if (status != 0) throw new IOException();
        try
        {
            if (operation == Operation.Get) return NativeKeyring.CopySecret(data, size);
            int result = operation == Operation.Delete ? SecKeychainItemDelete(item)
                : SecKeychainItemModifyAttributesAndData(item, 0, secret!.Length, secret);
            if (result != 0) throw new IOException();
            return null;
        }
        finally
        {
            SecKeychainItemFreeContent(0, data);
            CFRelease(item);
        }
    }

    [DllImport(Security)] private static extern int SecKeychainFindGenericPassword(nint keychain, int serviceSize, string service,
        int accountSize, string account, out uint size, out nint data, out nint item);
    [DllImport(Security)] private static extern int SecKeychainAddGenericPassword(nint keychain, int serviceSize, string service,
        int accountSize, string account, int size, byte[] data, nint item);
    [DllImport(Security)] private static extern int SecKeychainItemModifyAttributesAndData(nint item, nint attributes, int size, byte[] data);
    [DllImport(Security)] private static extern int SecKeychainItemDelete(nint item);
    [DllImport(Security)] private static extern int SecKeychainItemFreeContent(nint attributes, nint data);
    [DllImport("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")] private static extern void CFRelease(nint item);
}
