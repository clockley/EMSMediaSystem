using System;
using System.Globalization;

internal static class Program
{
    private static int Main(string[] args)
    {
        ulong raw;
        uint pid;
        if (args.Length != 3 ||
            !ulong.TryParse(args[0], NumberStyles.None, CultureInfo.InvariantCulture, out raw) ||
            !uint.TryParse(args[1], NumberStyles.None, CultureInfo.InvariantCulture, out pid) ||
            (IntPtr.Size == 4 && raw > uint.MaxValue) ||
            (args[2] != "0" && args[2] != "1"))
            return 2;
        try
        {
            IntPtr hwnd = IntPtr.Size == 8
                ? new IntPtr(unchecked((long)raw))
                : new IntPtr(unchecked((int)raw));
            int[] result = AeroPeek.Set(hwnd, pid, args[2] == "1");
            Console.WriteLine("{{\"excludedHresult\":{0},\"disallowedHresult\":{1}}}",
                result[0], result[1]);
            return 0; // Individual DWM failures are reported in JSON.
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine(ex.Message);
            return 3;
        }
    }
}
