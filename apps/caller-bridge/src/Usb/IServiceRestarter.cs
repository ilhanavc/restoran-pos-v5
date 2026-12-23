namespace RestoranPos.CallerBridge.Usb;

/// <summary>Ends the process so that the Windows Service recovery policy starts it again.</summary>
public interface IServiceRestarter
{
    void RequestRestart();
}
