using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.Extensions.Options;
using RestoranPos.CallerBridge.Configuration;
using RestoranPos.CallerBridge.Devices;
using RestoranPos.CallerBridge.Logging;

namespace RestoranPos.CallerBridge.Http;

/// <summary>
/// Thin HTTP client for POST /bridge/caller-id/incoming.
/// Auth: X-Bridge-Token header. Preferred: a tenant-bound `cb1_` key (ADR-052) — the API
/// resolves the tenant from the key itself; X-Tenant-Id is optional but must match it.
/// Transitional: the legacy shared BRIDGE_TOKEN, accepted only with X-Tenant-Id equal to the
/// API's live TENANT_ID (removed in ADR-052 PR-5).
/// </summary>
public sealed class BridgeApiClient : IBridgeApiClient
{
    private readonly HttpClient _http;
    private readonly ILogger<BridgeApiClient> _logger;
    private readonly BridgeOptions _options;

    public BridgeApiClient(
        HttpClient http,
        ILogger<BridgeApiClient> logger,
        IOptions<BridgeOptions> options)
    {
        _http = http;
        _logger = logger;
        _options = options.Value;

        if (string.IsNullOrWhiteSpace(_options.ApiBaseUrl))
            throw new InvalidOperationException("Bridge:ApiBaseUrl is required.");
        if (string.IsNullOrWhiteSpace(_options.BridgeToken))
            throw new InvalidOperationException("Bridge:BridgeToken is required.");
        if (string.IsNullOrWhiteSpace(_options.TenantId))
            throw new InvalidOperationException("Bridge:TenantId is required.");

        _http.BaseAddress = new Uri(_options.ApiBaseUrl.TrimEnd('/') + "/");
        _http.DefaultRequestHeaders.Add("X-Bridge-Token", _options.BridgeToken);
        // ADR-016 Amd2 (S85): API /incoming `requireTenantHeader` → X-Tenant-Id ZORUNLU;
        // eksikti → her POST 400 (kontrat kırığı, hiç uçtan-uca koşulmamıştı).
        _http.DefaultRequestHeaders.Add("X-Tenant-Id", _options.TenantId);
        _http.Timeout = TimeSpan.FromSeconds(10);
    }

    private static bool IsRejected(string reply, out string? reason)
    {
        reason = null;
        try
        {
            using var doc = JsonDocument.Parse(reply);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object ||
                !root.TryGetProperty("accepted", out var accepted) ||
                accepted.ValueKind != JsonValueKind.False)
                return false;
            if (root.TryGetProperty("reason", out var r) && r.ValueKind == JsonValueKind.String)
                reason = r.GetString();
            // A repeat of the same ring is normal, not a refusal.
            return reason != "duplicate";
        }
        catch (JsonException)
        {
            return false;
        }
    }

    public async Task<bool> PostIncomingAsync(IncomingCallEvent evt, CancellationToken ct)
    {
        // API contract: { rawPhone, lineNumber, receivedAt } — body keys are camelCase.
        var body = new
        {
            rawPhone = evt.RawPhone,
            lineNumber = evt.LineNumber,
            receivedAt = evt.ReceivedAt.ToUniversalTime().ToString("O"),
        };

        var masked = PhoneMasking.Mask(evt.RawPhone);
        try
        {
            using var resp = await _http.PostAsJsonAsync("bridge/caller-id/incoming", body, ct);
            if (resp.IsSuccessStatusCode)
            {
                // 200 only means "received": a locked subscription or a masked number
                // comes back as accepted=false, and the log must not read as shown.
                var reply = await resp.Content.ReadAsStringAsync(ct);
                if (IsRejected(reply, out var reason))
                    _logger.LogWarning(
                        "Incoming call not accepted (reason={Reason} phone={Masked})", reason, masked);
                else
                    _logger.LogInformation(
                        "Incoming call posted (phone={Masked} line={Line})", masked, evt.LineNumber);
                return true;
            }

            _logger.LogWarning(
                "Bridge POST non-success (status={Status} phone={Masked})",
                (int)resp.StatusCode, masked);
            return false;
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Bridge POST failed (phone={Masked})", masked);
            return false;
        }
    }
}
