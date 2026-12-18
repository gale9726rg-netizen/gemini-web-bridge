param(
    [int]$Port = 8765,
    [string]$Workspace = "bridge_workspace",
    [ValidateSet("gemini", "chatgpt", "both")][string]$Provider = "gemini",
    [switch]$Open
)
# 一键启动：首次运行自动建虚拟环境并装依赖
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot
if (-not (Test-Path ".venv")) {
    python -m venv .venv
    .venv\Scripts\python.exe -m pip install -r requirements.txt
}
$cliArgs = @("-m", "gemini_bridge", "serve", "--port", $Port, "--workspace", $Workspace, "--provider", $Provider)
if ($Open) { $cliArgs += "--open" }
.venv\Scripts\python.exe @cliArgs
