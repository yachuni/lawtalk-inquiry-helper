' Beopseung hub launcher for the Lawtalk inquiry helper (no console window).
' 1) refresh PATH from the registry (Node/Git may have been installed after the hub started)
' 2) update check  3) npm install if node_modules is missing  4) run the server in managed mode
' Waits for the server and returns its exit code, so the hub can watch/restart it.
' Problems are written to data\launcher.log.
' (ASCII only: wscript reads this file in the system code page)
Option Explicit
Dim sh, fso, dir, code, sysPath, usrPath, envp
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = dir
If Not fso.FolderExists(dir & "\data") Then fso.CreateFolder(dir & "\data")

Sub LogLine(msg)
  Dim f
  Set f = fso.OpenTextFile(dir & "\data\launcher.log", 8, True)
  f.WriteLine Now & "  " & msg
  f.Close
End Sub

Set envp = sh.Environment("PROCESS")
sysPath = sh.Environment("SYSTEM")("Path")
usrPath = sh.Environment("USER")("Path")
envp("Path") = sh.ExpandEnvironmentStrings(sysPath & ";" & usrPath) & ";" & envp("Path")
envp("GIT_TERMINAL_PROMPT") = "0"

If sh.Run("cmd /c where node >nul 2>nul", 0, True) <> 0 Then
  LogLine "node.exe not found. Install Node.js LTS (run setup again)."
  WScript.Quit 2
End If

sh.Run "cmd /c node src\update.mjs > data\update.log 2>&1", 0, True

If Not fso.FolderExists(dir & "\node_modules\playwright-core") Then
  LogLine "node_modules missing -> npm install"
  code = sh.Run("cmd /c npm install --no-audit --no-fund > data\npm-install.log 2>&1", 0, True)
  If code <> 0 Then
    LogLine "npm install failed (" & code & "). See data\npm-install.log"
    WScript.Quit 3
  End If
End If

code = sh.Run("cmd /c node src\server.mjs --managed > data\server.log 2> data\server-error.log", 0, True)
If code <> 0 And code <> 75 Then LogLine "server exited with code " & code & ". See data\server-error.log"
WScript.Quit code
