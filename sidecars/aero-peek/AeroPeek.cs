using System;
using System.Runtime.InteropServices;

internal static class AeroPeek
{
    private const int DisallowPeek = 11;
    private const int ExcludedFromPeek = 12;

    [DllImport("dwmapi.dll", ExactSpelling = true)]
    private static extern int DwmSetWindowAttribute(
        IntPtr hwnd, int attribute, ref int value, uint size);

    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern uint GetWindowThreadProcessId(
        IntPtr hwnd, out uint processId);

    internal static int[] Set(IntPtr hwnd, uint expectedPid, bool enabled)
    {
        uint owner;
        if (hwnd == IntPtr.Zero || expectedPid == 0 ||
            GetWindowThreadProcessId(hwnd, out owner) == 0 ||
            owner != expectedPid)
            throw new ArgumentException("Invalid or foreign window handle");

        int value = enabled ? 1 : 0;
        int excluded = DwmSetWindowAttribute(
            hwnd, ExcludedFromPeek, ref value, 4);
        int disallowed = DwmSetWindowAttribute(
            hwnd, DisallowPeek, ref value, 4);
        return new[] { excluded, disallowed };
    }
}
