Option Explicit

If WScript.Arguments.Count <> 3 Then
  WScript.Quit 2
End If

Dim nodePath, mainPath, workDir, shell, command, exitCode, fso, logDir
nodePath = WScript.Arguments(0)
mainPath = WScript.Arguments(1)
workDir = WScript.Arguments(2)

Set shell = CreateObject("WScript.Shell")
shell.CurrentDirectory = workDir
shell.Environment("PROCESS")("CHROME_MCP_EXIT_WITH_PARENT") = "1"
Set fso = CreateObject("Scripting.FileSystemObject")
logDir = workDir & "\.logs"
If Not fso.FolderExists(logDir) Then
  fso.CreateFolder(logDir)
End If
shell.Environment("PROCESS")("CHROME_MCP_LOG_FILE") = logDir & "\chrome-devtools-mcp.log"
shell.Environment("PROCESS")("CHROME_MCP_BROKER_LOG_FILE") = logDir & "\broker.log"

command = Quote(nodePath) & " " & Quote(mainPath)
exitCode = shell.Run(command, 0, True)
WScript.Quit exitCode

Function Quote(value)
  Quote = Chr(34) & Replace(value, Chr(34), Chr(34) & Chr(34)) & Chr(34)
End Function
