using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Moq;
using RestoranPos.CallerBridge.Configuration;
using RestoranPos.CallerBridge.Usb;
using Xunit;

namespace RestoranPos.CallerBridge.Tests;

/// <summary>
/// ADR-016 §12 Amd4 (C12-USB-01) watchdog decision + escalation logic. Hardware-free: a fake
/// presence probe drives present/absent sequences and a mocked restarter records the restart
/// escalation. The real WMI probe and powercfg P/Invoke stay compile-correct but
/// Doğrulanmamış: (hardware-only, go/no-go gate).
/// </summary>
public class UsbWatchdogTests
{
    // Fake probe returning a scripted sequence of presence readings (last value repeats).
    private sealed class FakeProbe : IDevicePresenceProbe
    {
        private readonly Queue<bool> _readings;
        private bool _last = true;
        public int Calls { get; private set; }

        public FakeProbe(params bool[] readings) => _readings = new Queue<bool>(readings);

        public Task<bool> IsPresentAsync(string deviceHardwareId, CancellationToken ct)
        {
            Calls++;
            if (_readings.Count > 0)
            {
                _last = _readings.Dequeue();
            }
            return Task.FromResult(_last);
        }
    }

    private static IOptions<BridgeOptions> Opts(
        bool enabled = true, string? hardwareId = "VID_1234&PID_5678") =>
        Options.Create(new BridgeOptions
        {
            ApiBaseUrl = "http://localhost",
            BridgeToken = "t",
            UsbResilienceEnabled = enabled,
            DeviceHardwareId = hardwareId,
            WatchdogIntervalSeconds = 60,
        });

    private static (UsbWatchdog wd, Mock<IServiceRestarter> restarter) Build(
        IDevicePresenceProbe probe, IOptions<BridgeOptions> opts)
    {
        var restarter = new Mock<IServiceRestarter>();
        var wd = new UsbWatchdog(probe, restarter.Object, opts, NullLogger<UsbWatchdog>.Instance);
        return (wd, restarter);
    }

    [Fact]
    public async Task Evaluate_ReturnsHealthy_WhenDevicePresent()
    {
        var (wd, _) = Build(new FakeProbe(true), Opts());
        Assert.Equal(WatchdogDecision.Healthy, await wd.EvaluateAsync(CancellationToken.None));
    }

    [Fact]
    public async Task Evaluate_ReturnsDisconnected_OnSustainedAbsent()
    {
        // Two consecutive absent readings cross the sustained-absent threshold.
        var (wd, _) = Build(new FakeProbe(false, false), Opts());
        Assert.Equal(WatchdogDecision.Healthy, await wd.EvaluateAsync(CancellationToken.None));
        Assert.Equal(WatchdogDecision.Disconnected, await wd.EvaluateAsync(CancellationToken.None));
    }

    [Fact]
    public async Task Evaluate_ReturnsDisconnected_OnPresentAbsentPresentCycle()
    {
        // present → absent → present = drop/re-enumerate, escalate even below sustained threshold.
        var (wd, _) = Build(new FakeProbe(true, false, true), Opts());
        Assert.Equal(WatchdogDecision.Healthy, await wd.EvaluateAsync(CancellationToken.None));
        Assert.Equal(WatchdogDecision.Healthy, await wd.EvaluateAsync(CancellationToken.None));
        Assert.Equal(WatchdogDecision.Disconnected, await wd.EvaluateAsync(CancellationToken.None));
    }

    [Fact]
    public async Task Evaluate_StaysHealthy_WhenDeviceRemainsPresent()
    {
        var (wd, _) = Build(new FakeProbe(true, true, true, true), Opts());
        for (var i = 0; i < 4; i++)
        {
            Assert.Equal(WatchdogDecision.Healthy, await wd.EvaluateAsync(CancellationToken.None));
        }
    }

    [Fact]
    public async Task Evaluate_DoesNotProbe_WhenResilienceDisabled()
    {
        var probe = new FakeProbe(false, false);
        var (wd, _) = Build(probe, Opts(enabled: false));
        Assert.Equal(WatchdogDecision.Healthy, await wd.EvaluateAsync(CancellationToken.None));
        Assert.Equal(0, probe.Calls);
    }

    [Fact]
    public async Task Evaluate_DoesNotProbe_WhenHardwareIdMissing()
    {
        var probe = new FakeProbe(false, false);
        var (wd, _) = Build(probe, Opts(hardwareId: null));
        Assert.Equal(WatchdogDecision.Healthy, await wd.EvaluateAsync(CancellationToken.None));
        Assert.Equal(0, probe.Calls);
    }

    [Fact]
    public async Task Tick_RequestsRestart_OnDisconnect()
    {
        var (wd, restarter) = Build(new FakeProbe(false, false), Opts());
        await wd.TickAsync(CancellationToken.None); // healthy (1 absent)
        await wd.TickAsync(CancellationToken.None); // disconnected → escalate
        restarter.Verify(r => r.RequestRestart(), Times.Once);
    }

    [Fact]
    public async Task Tick_EscalatesOnce_AndStopsProbing_AfterDisconnect()
    {
        var probe = new FakeProbe(false, false, false, false);
        var (wd, restarter) = Build(probe, Opts());
        await wd.TickAsync(CancellationToken.None);
        await wd.TickAsync(CancellationToken.None); // escalates here
        var callsAtEscalation = probe.Calls;
        await wd.TickAsync(CancellationToken.None); // no-op after escalation
        await wd.TickAsync(CancellationToken.None);

        restarter.Verify(r => r.RequestRestart(), Times.Once);
        Assert.Equal(callsAtEscalation, probe.Calls); // no further probing once escalated
    }

    [Fact]
    public async Task Tick_DoesNotRequestRestart_WhilePresent()
    {
        var (wd, restarter) = Build(new FakeProbe(true, true, true), Opts());
        for (var i = 0; i < 3; i++)
        {
            await wd.TickAsync(CancellationToken.None);
        }
        restarter.Verify(r => r.RequestRestart(), Times.Never);
    }

    [Fact]
    public void RecordNativeActivity_DoesNotThrow_AndDoesNotEscalate()
    {
        // K2b — beat is a supporting hint only; it must never trigger a restart on its own.
        var (wd, restarter) = Build(new FakeProbe(true), Opts());
        wd.RecordNativeActivity();
        wd.RecordNativeActivity();
        restarter.Verify(r => r.RequestRestart(), Times.Never);
    }

    [Fact]
    public async Task Run_ReturnsImmediately_WhenResilienceDisabled()
    {
        var probe = new FakeProbe(false, false);
        var (wd, restarter) = Build(probe, Opts(enabled: false));
        await wd.RunAsync(CancellationToken.None); // must not loop/probe
        Assert.Equal(0, probe.Calls);
        restarter.Verify(r => r.RequestRestart(), Times.Never);
    }

    [Fact]
    public async Task Run_ReturnsImmediately_WhenHardwareIdMissing()
    {
        var probe = new FakeProbe(false, false);
        var (wd, restarter) = Build(probe, Opts(hardwareId: null));
        await wd.RunAsync(CancellationToken.None);
        Assert.Equal(0, probe.Calls);
        restarter.Verify(r => r.RequestRestart(), Times.Never);
    }

    [Fact]
    public void RequestRestart_ExitsWithNonZeroCode_SoWindowsRestartsTheService()
    {
        // Exit code 0 reads as a normal stop: the recovery actions would not run (Amd5).
        var codes = new List<int>();
        new ExitCodeServiceRestarter(codes.Add).RequestRestart();
        Assert.NotEqual(0, Assert.Single(codes));
    }
}
