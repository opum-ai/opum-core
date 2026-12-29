# Opens a real console window, types into it with SendInput and reads its screen back.
# Dot-source it. Results go to $script:Log; nothing is written to this process's console.
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class Win {
  delegate bool Handler(uint type);
  [DllImport("kernel32.dll")] static extern bool SetConsoleCtrlHandler(Handler h, bool add);
  static Handler keep;
  public static int Received;
  static bool OnCtrl(uint type) { if (type > 1) return false; Received++; return true; }
  // A Ctrl-C that reaches this process is counted instead of ending it.
  public static void Catch() { keep = OnCtrl; SetConsoleCtrlHandler(keep, true); }
  [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort vk; public ushort scan; public uint flags; public uint time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx; public int dy; public uint data; public uint flags; public uint time; public IntPtr extra; }
  [StructLayout(LayoutKind.Explicit)] struct UNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public UNION u; }
  [StructLayout(LayoutKind.Sequential)] struct COORD { public short X; public short Y; }
  [StructLayout(LayoutKind.Sequential)] struct RECT { public short L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] struct INFO { public COORD size; public COORD cursor; public ushort attr; public RECT window; public COORD max; }
  [DllImport("user32.dll", SetLastError=true)] static extern uint SendInput(uint n, INPUT[] i, int size);
  [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint type);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool AttachConsole(uint pid);
  [DllImport("kernel32.dll")] public static extern bool FreeConsole();
  [DllImport("kernel32.dll")] static extern IntPtr GetConsoleWindow();
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateFileW(string n, uint access, uint share, IntPtr sec, uint disp, uint flags, IntPtr t);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")] static extern bool GetConsoleScreenBufferInfo(IntPtr h, out INFO info);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern bool ReadConsoleOutputCharacterW(IntPtr h, [Out] char[] buf, uint len, COORD at, out uint read);
  [DllImport("kernel32.dll")] public static extern bool SetConsoleCtrlHandler(IntPtr h, bool add);
  [DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags);

  // The screen as text. A row that is filled to its end is joined to the next one.
  public static string Read(uint pid, out IntPtr window) {
    FreeConsole();
    window = IntPtr.Zero;
    if (!AttachConsole(pid)) return null;
    try {
      window = GetConsoleWindow();
      IntPtr h = CreateFileW("CONOUT$", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
      try {
        INFO i;
        if (!GetConsoleScreenBufferInfo(h, out i)) return null;
        var text = new StringBuilder();
        var row = new char[i.size.X];
        for (short y = 0; y <= i.cursor.Y; y++) {
          uint got; COORD at; at.X = 0; at.Y = y;
          ReadConsoleOutputCharacterW(h, row, (uint)row.Length, at, out got);
          string s = new string(row, 0, (int)got);
          if (s.EndsWith(" ")) text.Append(s.TrimEnd()).Append('\n'); else text.Append(s);
        }
        return text.ToString();
      } finally { CloseHandle(h); }
    } finally { FreeConsole(); }
  }

  static INPUT Key(ushort vk, ushort scan, uint flags) {
    var i = new INPUT(); i.type = 1; i.u.ki.vk = vk; i.u.ki.scan = scan; i.u.ki.flags = flags; return i;
  }
  static void Send(params INPUT[] i) {
    uint n = SendInput((uint)i.Length, i, Marshal.SizeOf(typeof(INPUT)));
    if (n != i.Length) throw new Exception("SendInput sent " + n + " of " + i.Length + ", error " + Marshal.GetLastWin32Error());
  }
  static INPUT Vk(ushort vk, bool up) { return Key(vk, (ushort)MapVirtualKey(vk, 0), up ? 2u : 0u); }
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern short VkKeyScanW(char c);
  // Real key presses where the layout has the character: PSReadLine in Windows PowerShell 5.1 drops
  // the "unicode packet" kind. Other characters (an accented letter) still go as a packet.
  public static void Text(string s) {
    foreach (char c in s) {
      short v = VkKeyScanW(c);
      if (c > 126 || v == -1 || (v >> 8) > 1) { Send(Key(0, c, 4), Key(0, c, 6)); }
      else {
        ushort vk = (ushort)(v & 0xff);
        if ((v >> 8) == 1) Send(Vk(16, false), Vk(vk, false), Vk(vk, true), Vk(16, true));
        else Send(Vk(vk, false), Vk(vk, true));
      }
      System.Threading.Thread.Sleep(5);
    }
  }
  public static void Enter() { Send(Vk(13, false), Vk(13, true)); }
  public static void CtrlC() { Send(Vk(17, false), Vk(67, false), Vk(67, true), Vk(17, true)); }
  public static void CtrlKey(ushort vk) { Send(Vk(17, false), Vk(vk, false), Vk(vk, true), Vk(17, true)); }
  [DllImport("user32.dll", SetLastError=true)] static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  // What the close button of the window sends.
  public static bool CloseButton(IntPtr h) { return PostMessage(h, 0x10, IntPtr.Zero, IntPtr.Zero); }
  public static void Alt() { Send(Vk(18, false), Vk(18, true)); }
}
'@

$script:Log = $null
$script:Fails = 0
function Write-Result([string]$line) { [IO.File]::AppendAllText($script:Log, "$line`r`n", [Text.Encoding]::UTF8) }
function Start-Log([string]$folder, [string]$name) {
  New-Item -ItemType Directory -Force -Path $folder | Out-Null
  $script:Folder = $folder
  $script:Log = Join-Path $folder "$name.log"
  $me = Get-Process -Id $PID
  Write-Result "START $name user=$env:USERNAME session=$($me.SessionId) interactive=$([Environment]::UserInteractive) $(Get-Date -Format o)"
}

# Opens a classic console window (conhost) running the shell, in the home folder.
function Open-Window([string]$shell, [string]$name) {
  # A child inherits these from whatever started this script.
  Remove-Item Env:PSExecutionPolicyPreference -ErrorAction SilentlyContinue
  if ($shell -notlike '*pwsh*') { Remove-Item Env:PSModulePath -ErrorAction SilentlyContinue }
  [void][Win]::SetConsoleCtrlHandler([IntPtr]::Zero, $false)
  [void][Win]::SetThreadExecutionState([uint32]'0x80000003')
  $pidFile = Join-Path $script:Folder "$name.pid"
  Remove-Item -LiteralPath $pidFile -ErrorAction SilentlyContinue
  $arguments = "`"$shell`" -NoLogo -NoExit -Command `"Set-Content -LiteralPath '$pidFile' `$PID`""
  Start-Process -FilePath "$env:SystemRoot\System32\conhost.exe" -ArgumentList $arguments -WorkingDirectory $env:USERPROFILE
  $end = (Get-Date).AddSeconds(90)
  while ((Get-Date) -lt $end -and -not ((Test-Path -LiteralPath $pidFile) -and (Get-Content -LiteralPath $pidFile))) { Start-Sleep -Milliseconds 200 }
  if (-not (Test-Path -LiteralPath $pidFile)) { throw "the window of $shell did not start" }
  $script:W = @{ Name = $name; Id = [uint32](Get-Content -LiteralPath $pidFile); Mark = 0; Hwnd = [IntPtr]::Zero }
  [void](Wait-Screen 'PS [^\n>]*>' 90 'prompt')
  # A window that doesn't take typed text stops its run here, not after every later wait.
  Send-Line "Write-Host ('RE' + 'ADY.')"
  if (-not (Wait-Screen 'READY\.' 30 'typed text arrives')) { throw 'typed text does not arrive in this window' }
}

function Read-Screen {
  $h = [IntPtr]::Zero
  $text = [Win]::Read($script:W.Id, [ref]$h)
  if ($h -ne [IntPtr]::Zero) { $script:W.Hwnd = $h }
  return $text
}

# Waits for text after the last text that was waited for.
function Wait-Screen([string]$pattern, [int]$seconds, [string]$what) {
  $end = (Get-Date).AddSeconds($seconds)
  do {
    $text = Read-Screen
    if ($null -ne $text -and $text.Length -gt $script:W.Mark) {
      $m = [regex]::Match($text.Substring($script:W.Mark), $pattern)
      if ($m.Success) {
        $script:W.Mark += $m.Index + $m.Length
        Write-Result "PASS $($script:W.Name) $what"
        return $true
      }
    }
    Start-Sleep -Milliseconds 300
  } while ((Get-Date) -lt $end)
  $script:Fails++
  Write-Result "FAIL $($script:W.Name) $what (waited ${seconds}s for /$pattern/)"
  Save-Screen 'at-fail'
  return $false
}

# Keys go only to the window under test. Anything else in front: nothing is typed.
function Set-Front {
  [void](Read-Screen)
  $h = $script:W.Hwnd
  for ($i = 0; $i -lt 5; $i++) {
    if ($h -ne [IntPtr]::Zero -and [Win]::GetForegroundWindow() -eq $h) { return }
    [Win]::Alt()
    [void][Win]::SetForegroundWindow($h)
    Start-Sleep -Milliseconds 400
  }
  $script:Fails++
  Write-Result "FAIL $($script:W.Name) NOT-IN-FRONT window=$h front=$([Win]::GetForegroundWindow())"
  throw 'the window under test is not in front (locked screen, other window, or no desktop)'
}
function Send-Line([string]$text) { Set-Front; [Win]::Text($text); Start-Sleep -Milliseconds 200; [Win]::Enter() }
# Wait before anything attaches to that console again: a press still on its way would reach this script.
function Send-CtrlC { Set-Front; [Win]::CtrlC(); Start-Sleep -Milliseconds 1500 }

function Assert-Screen([string]$pattern, [bool]$wanted, [string]$what) {
  $found = [regex]::IsMatch("$(Read-Screen)", $pattern)
  if ($found -eq $wanted) { Write-Result "PASS $($script:W.Name) $what" }
  else { $script:Fails++; Write-Result "FAIL $($script:W.Name) $what (/$pattern/ found=$found)" }
}
function Save-Screen([string]$tag) {
  [IO.File]::WriteAllText((Join-Path $script:Folder "$($script:W.Name)-$tag.txt"), "$(Read-Screen)", [Text.Encoding]::UTF8)
}
# Inside the window: the test user's Node in front of the machine's, and on record which file each name finds.
# The machine Path comes before the user Path, so the user's own Path entry would lose.
function Set-TestPath([string]$front) {
  Send-Line "`$env:DISABLE_AUTOUPDATER = '1'; `$env:Path = `"$front;`" + `$env:Path"
  Send-Line 'node -v'
  if (-not (Wait-Screen '(?m)^v22\.\d+\.\d+' 30 'node -v is 22')) { throw 'node in the window is not 22; the run does not start' }
  Send-Line "Get-Command -All -ErrorAction SilentlyContinue node,npm,claude,codex,opum | ForEach-Object { `$_.Name + ' = ' + `$_.Source }; Write-Host ('LIS' + 'TED.')"
  [void](Wait-Screen 'LISTED\.' 60 'listed what node, npm, claude, codex and opum find')
  Save-Screen 'paths'
}
# The window must still answer, and say what the last exit code was.
function Test-StillOpen([string]$code) {
  Start-Sleep -Seconds 1
  Send-Line 'Write-Host "STILL=$LASTEXITCODE."'
  [void](Wait-Screen "STILL=$code\." 30 "window open, exit code $code")
}
function Close-Window {
  Save-Screen 'end'
  Stop-Process -Id $script:W.Id -Force -ErrorAction SilentlyContinue
}
