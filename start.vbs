' Beopseung hub launcher for the Lawtalk inquiry helper (no console window).
' Runs: update check, then the server in managed mode. Waits until the server ends
' and returns its exit code, so the hub can watch it and restart it if it stops.
' (ASCII only: wscript reads this file in the system code page)
Option Explicit
Dim sh, fso, dir, code
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = dir
If Not fso.FolderExists(dir & "\data") Then fso.CreateFolder(dir & "\data")
sh.Run "cmd /c set GIT_TERMINAL_PROMPT=0& node src\update.mjs > data\update.log 2>&1", 0, True
code = sh.Run("cmd /c node src\server.mjs --managed > data\server.log 2> data\server-error.log", 0, True)
WScript.Quit code
