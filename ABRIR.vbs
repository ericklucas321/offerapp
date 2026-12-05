Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
Set wsh = CreateObject("WScript.Shell")
wsh.Run "cmd /c """ & dir & "\ABRIR-BG.bat""", 0, False
