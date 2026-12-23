using Serilog;

namespace RestoranPos.CallerBridge.Usb;

/// <summary>
/// ADR-016 §12 Amd5 — Windows applies the recovery actions (<c>sc.exe failure</c>) only when the
/// process ends without reporting a clean stop. <c>StopApplication()</c> reports one (exit code
/// 0), which left the service stopped until the next reboot. Exiting with a non-zero code is the
/// documented way to trigger the recovery.
/// </summary>
public sealed class ExitCodeServiceRestarter : IServiceRestarter
{
    public const int RestartExitCode = 1;

    private readonly Action<int> _exit;

    public ExitCodeServiceRestarter()
        : this(Environment.Exit)
    {
    }

    public ExitCodeServiceRestarter(Action<int> exit) => _exit = exit;

    public void RequestRestart()
    {
        // Program.cs' finally block does not run on Environment.Exit: flush the reason first.
        Log.CloseAndFlush();
        _exit(RestartExitCode);
    }
}
