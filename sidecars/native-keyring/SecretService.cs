using System.Runtime.InteropServices;

namespace Ems.Keyring;

internal sealed class SecretService : IKeyring
{
    private const string Secret = "libsecret-1.so.0";
    private const string GLib = "libglib-2.0.so.0";
    private const uint OpenSession = 2, SearchAll = 2, Unlock = 4, LoadSecrets = 8;

    public byte[]? Access(string service, string account, Operation operation, byte[]? secret)
    {
        nint session = secret_service_get_sync(OpenSession, 0, out var error);
        Check(error, session != 0);
        nint attributes = 0, matches = 0;
        try
        {
            string? algorithm = Marshal.PtrToStringUTF8(secret_service_get_session_algorithms(session));
            if (algorithm != "dh-ietf1024-sha256-aes128-cbc-pkcs7") throw new IOException();

            // Match existing entries by service, username and target across schemas and labels.
            attributes = CreateAttributes(service, account);
            uint flags = SearchAll | Unlock | (operation == Operation.Get ? LoadSecrets : 0);
            matches = secret_service_search_sync(session, 0, attributes, flags, 0, out error);
            Check(error);
            nint item = 0;
            if (matches != 0)
            {
                item = Marshal.ReadIntPtr(matches);
                if (Marshal.ReadIntPtr(matches, IntPtr.Size) != 0 || secret_item_get_locked(item)) throw new IOException();
            }

            if (operation == Operation.Set)
            {
                var contentType = account == NativeKeyring.SigningAccount ? "application/octet-stream" : "text/plain";
                var value = secret_value_new(secret!, secret!.Length, contentType);
                if (value == 0) throw new IOException();
                try
                {
                    bool ok = item == 0
                        ? secret_service_store_sync(session, 0, attributes, 0, service.StartsWith("church.ems.auth.") ? "EMS account" : "EMS Web Bible", value, 0, out error)
                        : secret_item_set_secret_sync(item, value, 0, out error);
                    Check(error, ok);
                }
                finally { secret_value_unref(value); }
                return null;
            }
            if (item == 0) return null;
            if (operation == Operation.Delete)
            {
                bool ok = secret_item_delete_sync(item, 0, out error);
                Check(error, ok);
                return null;
            }
            nint stored = secret_item_get_secret(item);
            if (stored == 0) throw new IOException();
            try
            {
                nint bytes = secret_value_get(stored, out var length);
                return NativeKeyring.CopySecret(bytes, length);
            }
            finally { secret_value_unref(stored); }
        }
        finally
        {
            for (nint node = matches; node != 0; node = Marshal.ReadIntPtr(node, IntPtr.Size))
                g_object_unref(Marshal.ReadIntPtr(node));
            g_list_free(matches);
            if (attributes != 0) g_hash_table_unref(attributes);
            g_object_unref(session);
        }
    }

    private static nint CreateAttributes(string service, string account)
    {
        // The table owns its UTF-8 strings. libsecret can retain the table during the call.
        nint glib = NativeLibrary.Load(GLib);
        try
        {
            var free = NativeLibrary.GetExport(glib, "g_free");
            var table = g_hash_table_new_full(NativeLibrary.GetExport(glib, "g_str_hash"),
                NativeLibrary.GetExport(glib, "g_str_equal"), free, free);
            g_hash_table_insert(table, g_strdup("service"), g_strdup(service));
            g_hash_table_insert(table, g_strdup("username"), g_strdup(account));
            g_hash_table_insert(table, g_strdup("target"), g_strdup("default"));
            return table;
        }
        finally { NativeLibrary.Free(glib); }
    }

    private static void Check(nint error, bool ok = true)
    {
        if (error != 0) g_error_free(error);
        if (error != 0 || !ok) throw new IOException();
    }

    [DllImport(Secret)] private static extern nint secret_service_get_sync(uint flags, nint cancel, out nint error);
    [DllImport(Secret)] private static extern nint secret_service_get_session_algorithms(nint service);
    [DllImport(Secret)] private static extern nint secret_service_search_sync(nint service, nint schema, nint attrs, uint flags, nint cancel, out nint error);
    [DllImport(Secret)] private static extern bool secret_service_store_sync(nint service, nint schema, nint attrs,
        nint collection, string label, nint value, nint cancel, out nint error);
    [DllImport(Secret)] private static extern bool secret_item_get_locked(nint item);
    [DllImport(Secret)] private static extern bool secret_item_delete_sync(nint item, nint cancel, out nint error);
    [DllImport(Secret)] private static extern bool secret_item_set_secret_sync(nint item, nint value, nint cancel, out nint error);
    [DllImport(Secret)] private static extern nint secret_item_get_secret(nint item);
    [DllImport(Secret)] private static extern nint secret_value_get(nint value, out nuint length);
    [DllImport(Secret)] private static extern nint secret_value_new(byte[] bytes, nint length, string contentType);
    [DllImport(Secret)] private static extern void secret_value_unref(nint value);
    [DllImport(GLib)] private static extern nint g_hash_table_new_full(nint hash, nint equal, nint freeKey, nint freeValue);
    [DllImport(GLib)] private static extern bool g_hash_table_insert(nint table, nint key, nint value);
    [DllImport(GLib)] private static extern nint g_strdup(string value);
    [DllImport(GLib)] private static extern void g_hash_table_unref(nint table);
    [DllImport(GLib)] private static extern void g_list_free(nint list);
    [DllImport(GLib)] private static extern void g_error_free(nint error);
    [DllImport("libgobject-2.0.so.0")] private static extern void g_object_unref(nint obj);
}
