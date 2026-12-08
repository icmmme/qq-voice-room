Option Explicit
Dim shell, i, cmd, arg
Set shell = CreateObject("WScript.Shell")
If WScript.Arguments.Count < 1 Then
  WScript.Quit 2
End If
cmd = "powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File """ & WScript.Arguments(0) & """"
For i = 1 To WScript.Arguments.Count - 1
  arg = Replace(WScript.Arguments(i), """", "\""")
  cmd = cmd & " """ & arg & """"
Next
' 0 = SW_HIDE (prevents Windows Terminal / conhost popup), True = wait so Task Scheduler tracks Running state
WScript.Quit shell.Run(cmd, 0, True)
