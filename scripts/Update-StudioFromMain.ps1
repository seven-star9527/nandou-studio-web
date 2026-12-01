<#
.SYNOPSIS
  从 GitHub origin/main 一键拉取并更新南斗 Studio 前端静态资源与网关代码（保留现有网关启动参数与 --trusted-proxy，不中断 ComfyUI 推理进程）。
#>
param(
  [string]$StudioRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path,
  [switch]$RestartGateway
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

function Invoke-Checked([string]$Label, [scriptblock]$Command) {
  Write-Host $Label
  & $Command
  if ($LASTEXITCODE -ne 0) {
    throw "步骤失败 ($LASTEXITCODE): $Label"
  }
}

Set-Location $StudioRoot

Invoke-Checked "[1/4] 拉取 GitHub main 最新提交..." {
  git fetch origin main
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  git checkout main
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  git pull --ff-only origin main
}

if (Test-Path "runtime/venv-gateway/Scripts/python.exe") {
  Invoke-Checked "[2/4] 同步网关锁定依赖..." {
    & "runtime/venv-gateway/Scripts/python.exe" -m pip install -q -r gateway/requirements-lock.txt
  }
}

Invoke-Checked "[3/4] 构建前端..." {
  pnpm --dir frontend --ignore-workspace install --frozen-lockfile
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  pnpm --dir frontend --ignore-workspace build
}

if (-not (Test-Path "frontend/dist/index.html")) {
  throw "frontend/dist/index.html 未生成，中止覆盖静态目录。"
}

$targetDir = Join-Path $StudioRoot "server/SwarmUI/src/wwwroot/studio"
$stagingDir = Join-Path $StudioRoot "server/SwarmUI/src/wwwroot/studio.next"
if (Test-Path $stagingDir) { Remove-Item -LiteralPath $stagingDir -Recurse -Force }
New-Item -ItemType Directory -Path $stagingDir -Force | Out-Null
Copy-Item -Path "frontend/dist/*" -Destination $stagingDir -Recurse -Force
New-Item -ItemType Directory -Path $targetDir -Force | Out-Null
Copy-Item -Path "$stagingDir/*" -Destination $targetDir -Recurse -Force
Remove-Item -LiteralPath $stagingDir -Recurse -Force

if ($RestartGateway) {
  Write-Host "[4/4] 平滑重启 :7801 账号网关（继承原进程命令行参数与 --trusted-proxy）..."
  $gwProcs = @(Get-CimInstance Win32_Process | Where-Object {
    $_.CommandLine -and $_.CommandLine -match "gateway\.server" -and $_.CommandLine -match [regex]::Escape($StudioRoot)
  })
  if ($gwProcs.Count -eq 0) {
    throw "未找到当前运行中的 gateway.server 进程，为避免丢失 --trusted-proxy 等生产参数，请按部署文档启动或手动确认参数。"
  }
  $firstProc = $gwProcs[0]
  $exePath = $firstProc.ExecutablePath
  if (-not $exePath) {
    $exePath = Join-Path $StudioRoot "runtime/venv-gateway/Scripts/python.exe"
  }
  $cmdLine = $firstProc.CommandLine
  $idx = $cmdLine.IndexOf("-m gateway.server")
  if ($idx -lt 0) {
    throw "无法从现有网关进程提取启动参数: $cmdLine"
  }
  $preservedArgs = $cmdLine.Substring($idx)

  foreach ($proc in $gwProcs) {
    Stop-Process -Id $proc.ProcessId -Force -ErrorAction Stop
  }
  Start-Sleep -Milliseconds 600
  Start-Process -FilePath $exePath -ArgumentList $preservedArgs -WorkingDirectory $StudioRoot -WindowStyle Hidden

  $healthy = $false
  for ($i = 0; $i -lt 15; $i++) {
    Start-Sleep -Seconds 1
    try {
      $resp = Invoke-WebRequest -Uri "http://127.0.0.1:7801/health" -UseBasicParsing -TimeoutSec 2
      if ($resp.StatusCode -eq 200) {
        $healthy = $true
        break
      }
    } catch {}
  }
  if (-not $healthy) {
    throw "网关重启后 http://127.0.0.1:7801/health 未就绪，请立即检查日志。"
  }
}

Write-Host "南斗 Studio 已安全更新至 $(git rev-parse --short HEAD)。"
