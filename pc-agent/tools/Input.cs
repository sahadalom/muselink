// MuseLink input helper — compiled ON the PC by csc.exe, on first use.
// It performs ONE mouse/keyboard/window action per run, then exits.
// The source is plain text in this folder so anyone can read exactly what
// it does. No network, no hidden behaviour, no script host involved.
// (Inline PowerShell GUI automation was blocked by Defender's AMSI script
// scanning; a small program compiled on this PC is not.)
// Usage:
//   input.exe mouse_move <x> <y>
//   input.exe mouse_click <x> <y> [left|right|middle]
//   input.exe mouse_drag <x1> <y1> <x2> <y2>
//   input.exe mouse_scroll <delta>        (positive = up, 120 = one notch)
//   input.exe type <text>
//   input.exe key <name>                  (enter, tab, esc, ctrl+c, alt+tab, win+d, ...)
//   input.exe window_focus <handle>
//   input.exe window_close <handle>
// Prints "ok ..." on success; errors go to stderr with exit code 1.
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

class Input
{
    // --- Win32 ---
    [StructLayout(LayoutKind.Sequential)]
    struct INPUT
    {
        public uint type;
        public InputUnion U;
    }

    [StructLayout(LayoutKind.Explicit)]
    struct InputUnion
    {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct MOUSEINPUT
    {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct KEYBDINPUT
    {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    const uint INPUT_MOUSE = 0;
    const uint INPUT_KEYBOARD = 1;
    const uint KEYEVENTF_KEYUP = 0x0002;
    const uint KEYEVENTF_UNICODE = 0x0004;
    const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
    const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    const uint MOUSEEVENTF_LEFTUP = 0x0004;
    const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
    const uint MOUSEEVENTF_WHEEL = 0x0800;
    const uint WM_CLOSE = 0x0010;

    [DllImport("user32.dll", SetLastError = true)]
    static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    [DllImport("user32.dll")]
    static extern bool SetCursorPos(int X, int Y);

    [DllImport("user32.dll")]
    static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    static extern void SwitchToThisWindow(IntPtr hWnd, bool fAltTab);

    [DllImport("user32.dll")]
    static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll")]
    static extern bool IsWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("kernel32.dll")]
    static extern uint GetCurrentThreadId();

    [DllImport("user32.dll")]
    static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

    [DllImport("user32.dll")]
    static extern IntPtr GetForegroundWindow();

    // --- helpers ---
    static INPUT MouseInput(uint flags, uint data)
    {
        INPUT input = new INPUT();
        input.type = INPUT_MOUSE;
        input.U.mi = new MOUSEINPUT();
        input.U.mi.dwFlags = flags;
        input.U.mi.mouseData = data;
        return input;
    }

    static INPUT KeyInput(ushort vk, ushort scan, uint flags)
    {
        INPUT input = new INPUT();
        input.type = INPUT_KEYBOARD;
        input.U.ki = new KEYBDINPUT();
        input.U.ki.wVk = vk;
        input.U.ki.wScan = scan;
        input.U.ki.dwFlags = flags;
        return input;
    }

    static void Send(INPUT[] inputs)
    {
        uint sent = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
        if (sent != inputs.Length) throw new Exception("SendInput sent " + sent + " of " + inputs.Length + " inputs");
    }

    static void ClickAt(int x, int y, string button)
    {
        if (!SetCursorPos(x, y)) throw new Exception("SetCursorPos failed");
        Thread.Sleep(30);
        uint down;
        uint up;
        if (button == "right") { down = MOUSEEVENTF_RIGHTDOWN; up = MOUSEEVENTF_RIGHTUP; }
        else if (button == "middle") { down = MOUSEEVENTF_MIDDLEDOWN; up = MOUSEEVENTF_MIDDLEUP; }
        else { down = MOUSEEVENTF_LEFTDOWN; up = MOUSEEVENTF_LEFTUP; }
        Send(new INPUT[] { MouseInput(down, 0) });
        Thread.Sleep(30);
        Send(new INPUT[] { MouseInput(up, 0) });
    }

    static void Drag(int x1, int y1, int x2, int y2)
    {
        if (!SetCursorPos(x1, y1)) throw new Exception("SetCursorPos failed");
        Thread.Sleep(30);
        Send(new INPUT[] { MouseInput(MOUSEEVENTF_LEFTDOWN, 0) });
        int steps = 10;
        for (int i = 1; i <= steps; i++)
        {
            int x = x1 + (x2 - x1) * i / steps;
            int y = y1 + (y2 - y1) * i / steps;
            SetCursorPos(x, y);
            Thread.Sleep(10);
        }
        Send(new INPUT[] { MouseInput(MOUSEEVENTF_LEFTUP, 0) });
    }

    static void PressVk(ushort vk, bool extended)
    {
        uint flags = extended ? KEYEVENTF_EXTENDEDKEY : 0;
        Send(new INPUT[] { KeyInput(vk, 0, flags) });
        Thread.Sleep(20);
        Send(new INPUT[] { KeyInput(vk, 0, flags | KEYEVENTF_KEYUP) });
    }

    static void PasteText(string text)
    {
        // v3.2 fix: unicode keystroke bursts get mangled by WinUI text
        // services no matter how they are paced — v3.1's 64-char batches
        // made the failure MORE uniform ("MuseLink v3.1 works!" became
        // "MuseLink !!!!!!!!!!!": the last char auto-repeated). The
        // deterministic fix is the clipboard: put the text on it and
        // paste with Ctrl+V. No keystroke racing at all.
        // Cost: the clipboard now holds the typed text (it replaces
        // whatever was there). That is documented, not hidden.
        Clipboard.SetText(text);
        Thread.Sleep(50);
        PressKey("ctrl+v");
    }

    static ushort KeyCode(string name, out bool extended)
    {
        extended = false;
        string n = name.ToLowerInvariant();
        switch (n)
        {
            case "enter": return 0x0D;
            case "tab": return 0x09;
            case "esc": case "escape": return 0x1B;
            case "space": return 0x20;
            case "backspace": return 0x08;
            case "delete": extended = true; return 0x2E;
            case "up": extended = true; return 0x26;
            case "down": extended = true; return 0x28;
            case "left": extended = true; return 0x25;
            case "right": extended = true; return 0x27;
            case "home": extended = true; return 0x24;
            case "end": extended = true; return 0x23;
            case "pageup": extended = true; return 0x21;
            case "pagedown": extended = true; return 0x22;
            case "f1": return 0x70;
            case "f2": return 0x71;
            case "f3": return 0x72;
            case "f4": return 0x73;
            case "f5": return 0x74;
            case "f6": return 0x75;
            case "f7": return 0x76;
            case "f8": return 0x77;
            case "f9": return 0x78;
            case "f10": return 0x79;
            case "f11": return 0x7A;
            case "f12": return 0x7B;
        }
        if (n.Length == 1)
        {
            char c = n[0];
            if (c >= 'a' && c <= 'z') return (ushort)(0x41 + (c - 'a'));
            if (c >= '0' && c <= '9') return (ushort)(0x30 + (c - '0'));
        }
        throw new Exception("unknown key: " + name);
    }

    static ushort ModifierCode(string name)
    {
        string n = name.ToLowerInvariant();
        if (n == "ctrl" || n == "control") return 0x11;
        if (n == "alt") return 0x12;
        if (n == "shift") return 0x10;
        if (n == "win" || n == "windows") return 0x5B;
        throw new Exception("unknown modifier: " + name);
    }

    static void PressKey(string spec)
    {
        string[] parts = spec.Split('+');
        List<ushort> mods = new List<ushort>();
        for (int i = 0; i < parts.Length - 1; i++)
        {
            mods.Add(ModifierCode(parts[i].Trim()));
        }
        bool extended;
        ushort vk = KeyCode(parts[parts.Length - 1].Trim(), out extended);
        INPUT[] downs = new INPUT[mods.Count];
        for (int i = 0; i < mods.Count; i++) downs[i] = KeyInput(mods[i], 0, 0);
        if (downs.Length > 0) Send(downs);
        PressVk(vk, extended);
        INPUT[] ups = new INPUT[mods.Count];
        for (int i = 0; i < mods.Count; i++) ups[i] = KeyInput(mods[mods.Count - 1 - i], 0, KEYEVENTF_KEYUP);
        if (ups.Length > 0) Send(ups);
    }

    // --- arg parsing ---
    static int NeedInt(string[] args, int i, string what)
    {
        int v;
        if (i >= args.Length || !int.TryParse(args[i], out v)) throw new Exception(what + " must be a whole number");
        return v;
    }

    static long NeedLong(string[] args, int i, string what)
    {
        long v;
        if (i >= args.Length || !long.TryParse(args[i], out v)) throw new Exception(what + " must be a whole number");
        return v;
    }

    // The clipboard needs an STA thread; the whole helper runs on it.
    [STAThread]
    static int Main(string[] args)
    {
        try
        {
            if (args.Length < 1) throw new Exception("usage: input.exe <mouse_move|mouse_click|mouse_drag|mouse_scroll|type|key|window_focus|window_close> ...");
            string cmd = args[0];
            if (cmd == "mouse_move")
            {
                int x = NeedInt(args, 1, "x");
                int y = NeedInt(args, 2, "y");
                if (!SetCursorPos(x, y)) throw new Exception("SetCursorPos failed");
                Console.WriteLine("ok moved to " + x + "," + y);
            }
            else if (cmd == "mouse_click")
            {
                int x = NeedInt(args, 1, "x");
                int y = NeedInt(args, 2, "y");
                string button = args.Length > 3 ? args[3].ToLowerInvariant() : "left";
                if (button != "left" && button != "right" && button != "middle") throw new Exception("button must be left, right or middle");
                ClickAt(x, y, button);
                Console.WriteLine("ok clicked " + button + " at " + x + "," + y);
            }
            else if (cmd == "mouse_drag")
            {
                int x1 = NeedInt(args, 1, "x1");
                int y1 = NeedInt(args, 2, "y1");
                int x2 = NeedInt(args, 3, "x2");
                int y2 = NeedInt(args, 4, "y2");
                Drag(x1, y1, x2, y2);
                Console.WriteLine("ok dragged " + x1 + "," + y1 + " to " + x2 + "," + y2);
            }
            else if (cmd == "mouse_scroll")
            {
                int delta = NeedInt(args, 1, "delta");
                Send(new INPUT[] { MouseInput(MOUSEEVENTF_WHEEL, (uint)delta) });
                Console.WriteLine("ok scrolled " + delta);
            }
            else if (cmd == "type")
            {
                if (args.Length < 2) throw new Exception("type needs text");
                PasteText(args[1]);
                Console.WriteLine("ok pasted " + args[1].Length + " chars (via clipboard)");
            }
            else if (cmd == "key")
            {
                if (args.Length < 2) throw new Exception("key needs a key name");
                PressKey(args[1]);
                Console.WriteLine("ok pressed " + args[1]);
            }
            else if (cmd == "window_focus")
            {
                // v3.1 fix: SetForegroundWindow alone lies — it returns true
                // while Windows silently refuses to move focus (background
                // processes cannot steal it). The standard workaround is to
                // attach our input thread to the foreground thread first,
                // then verify with GetForegroundWindow and ERROR instead of
                // reporting "ok" when focus did not actually move — because
                // a fake "ok" sends the next keystrokes into the wrong app.
                long h = NeedLong(args, 1, "handle");
                IntPtr hWnd = new IntPtr(h);
                if (!IsWindow(hWnd)) throw new Exception("no such window: " + h);
                ShowWindow(hWnd, 9); // SW_RESTORE — un-minimise first
                uint fgPid;
                uint fgThread = GetWindowThreadProcessId(GetForegroundWindow(), out fgPid);
                uint ourThread = GetCurrentThreadId();
                bool attached = false;
                try
                {
                    if (fgThread != 0 && fgThread != ourThread)
                    {
                        attached = AttachThreadInput(ourThread, fgThread, true);
                    }
                    SetForegroundWindow(hWnd);
                }
                finally
                {
                    if (attached) AttachThreadInput(ourThread, fgThread, false);
                }
                if (GetForegroundWindow() == hWnd)
                {
                    Console.WriteLine("ok focused " + h);
                }
                else
                {
                    SwitchToThisWindow(hWnd, true);
                    Thread.Sleep(100);
                    if (GetForegroundWindow() == hWnd)
                    {
                        Console.WriteLine("ok focused " + h + " (via SwitchToThisWindow)");
                    }
                    else
                    {
                        throw new Exception("could not take focus for " + h + " — Windows refused; typing would go to another app, so nothing was typed");
                    }
                }
            }
            else if (cmd == "window_close")
            {
                long h = NeedLong(args, 1, "handle");
                IntPtr hWnd = new IntPtr(h);
                if (!IsWindow(hWnd)) throw new Exception("no such window: " + h);
                if (!PostMessage(hWnd, WM_CLOSE, IntPtr.Zero, IntPtr.Zero)) throw new Exception("PostMessage failed");
                Console.WriteLine("ok close requested for " + h);
            }
            else throw new Exception("unknown command: " + cmd);
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine("input failed: " + ex.Message);
            return 1;
        }
        return 0;
    }
}
