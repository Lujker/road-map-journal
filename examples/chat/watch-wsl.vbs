' A GUI host hides the console before PowerShell starts. Propagate the probe's exit code.
Option Explicit
Dim shell, script, command
Set shell = CreateObject("WScript.Shell")
script = Left(WScript.ScriptFullName, Len(WScript.ScriptFullName) - 3) & "ps1"
command = """%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"" -NoProfile -NonInteractive -WindowStyle Hidden -File """ & script & """"
WScript.Quit shell.Run(command, 0, True)
