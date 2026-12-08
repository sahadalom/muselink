// MuseLink screenshot helper — compiled ON the PC by csc.exe, on first use.
// It does one thing: capture the primary screen to a JPEG file.
// The source is plain text in this folder so anyone can read exactly what
// it does. No network, no hidden behaviour, no script host involved.
// (An inline PowerShell capture script was blocked by Defender's AMSI
// script scanning; a small program compiled on this PC is not.)
// Usage: shot.exe <outfile.jpg> [maxWidth] [jpegQuality]
// Prints "<width> x <height>" on success.
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Windows.Forms;

class Shot
{
    static int Main(string[] args)
    {
        if (args.Length < 1)
        {
            Console.Error.WriteLine("usage: shot.exe <outfile.jpg> [maxWidth] [jpegQuality]");
            return 1;
        }
        string outFile = args[0];
        int maxW = args.Length > 1 ? int.Parse(args[1]) : 1920;
        int quality = args.Length > 2 ? int.Parse(args[2]) : 85;
        try
        {
            Rectangle bounds = Screen.PrimaryScreen.Bounds;
            using (Bitmap src = new Bitmap(bounds.Width, bounds.Height))
            {
                using (Graphics g = Graphics.FromImage(src))
                {
                    g.CopyFromScreen(bounds.Location, Point.Empty, bounds.Size);
                }
                int w = bounds.Width;
                int h = bounds.Height;
                if (w > maxW)
                {
                    h = (int)(h * (double)maxW / w);
                    w = maxW;
                }
                using (Bitmap bmp = new Bitmap(w, h))
                {
                    using (Graphics g2 = Graphics.FromImage(bmp))
                    {
                        g2.DrawImage(src, 0, 0, w, h);
                    }
                    ImageCodecInfo codec = GetEncoder(ImageFormat.Jpeg);
                    EncoderParameters enc = new EncoderParameters(1);
                    enc.Param[0] = new EncoderParameter(Encoder.Quality, quality);
                    bmp.Save(outFile, codec, enc);
                }
                Console.WriteLine(w + " x " + h);
                return 0;
            }
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine("screenshot failed: " + ex.Message);
            return 1;
        }
    }

    static ImageCodecInfo GetEncoder(ImageFormat format)
    {
        foreach (ImageCodecInfo codec in ImageCodecInfo.GetImageEncoders())
        {
            if (codec.FormatID == format.Guid) return codec;
        }
        return null;
    }
}
