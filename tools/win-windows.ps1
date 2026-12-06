# Lists the visible top-level windows that belong to a process tree, and the console hosts in it.
# Used by the hidden-window test and the M2 measurement: `win-windows.ps1 -RootPid <wrapper pid>`.
# `-Snapshot` instead lists every visible top-level window (hwnd, pid, class, title), to compare before and after a run.
# Output: one JSON object { "tree": [pids], "visibleWindows": [{pid, class, title}], "consoleHosts": [{pid, parentPid, name}] }.
param([int]$RootPid = 0, [switch]$Snapshot)
$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class KbWin {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  public static List<string[]> Visible() {
    var r = new List<string[]>();
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      uint pid; GetWindowThreadProcessId(h, out pid);
      var c = new StringBuilder(256); GetClassName(h, c, 256);
      var t = new StringBuilder(256); GetWindowText(h, t, 256);
      r.Add(new string[] { pid.ToString(), c.ToString(), t.ToString(), h.ToInt64().ToString() });
      return true;
    }, IntPtr.Zero);
    return r;
  }
}
'@

if ($Snapshot) {
  # Every visible top-level window: a console that a terminal app hosts belongs to the terminal, not to the process tree.
  $rows = @(); foreach ($w in [KbWin]::Visible()) { $rows += [pscustomobject]@{ hwnd = $w[3]; pid = [int]$w[0]; class = $w[1]; title = $w[2] } }
  ConvertTo-Json -InputObject $rows -Compress -Depth 3
  exit 0
}

$all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name
$tree = New-Object System.Collections.Generic.HashSet[int]
[void]$tree.Add($RootPid)
$grew = $true
while ($grew) {
  $grew = $false
  foreach ($p in $all) {
    if ($tree.Contains([int]$p.ParentProcessId) -and -not $tree.Contains([int]$p.ProcessId)) { [void]$tree.Add([int]$p.ProcessId); $grew = $true }
  }
}
$visible = @()
foreach ($w in [KbWin]::Visible()) {
  if ($tree.Contains([int]$w[0])) { $visible += [pscustomobject]@{ pid = [int]$w[0]; class = $w[1]; title = $w[2] } }
}
# A console host started for a process of the tree is a child of that process (conhost) or of the console owner (OpenConsole).
$hosts = @()
foreach ($p in $all) {
  if (($p.Name -eq 'conhost.exe' -or $p.Name -eq 'OpenConsole.exe') -and $tree.Contains([int]$p.ParentProcessId)) {
    $hosts += [pscustomobject]@{ pid = [int]$p.ProcessId; parentPid = [int]$p.ParentProcessId; name = $p.Name }
  }
}
[pscustomobject]@{ tree = @($tree); visibleWindows = $visible; consoleHosts = $hosts } | ConvertTo-Json -Compress -Depth 4
