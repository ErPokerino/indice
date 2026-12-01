param([int]$Port = 8765, [switch]$NoBrowser)
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
try {
    $running = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/studio" -TimeoutSec 2
    if ($running.models.'gemini-4-hydrogen' -eq 'Hydrogen') {
        Write-Host "Indice è già attivo su http://127.0.0.1:$Port"
        exit 0
    }
} catch {
    # Il servizio si avvia qui sotto quando la porta è libera.
}
uv sync --locked --python 3.12
if ($LASTEXITCODE) { exit $LASTEXITCODE }
if (!(Test-Path -LiteralPath 'node_modules')) {
    npm.cmd ci
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
}
npm.cmd run build
if ($LASTEXITCODE) { exit $LASTEXITCODE }
Write-Host "Indice: http://127.0.0.1:$Port"
if (!$NoBrowser) {
    # Apre la pagina appena il server risponde, senza bloccare l'avvio.
    Start-Job -ArgumentList $Port -ScriptBlock {
        param($Port)
        $url = "http://127.0.0.1:$Port"
        for ($i = 0; $i -lt 60; $i++) {
            try {
                Invoke-WebRequest -Uri "$url/api/studio" -TimeoutSec 2 -UseBasicParsing | Out-Null
                Start-Process $url
                return
            } catch {
                Start-Sleep -Milliseconds 500
            }
        }
    } | Out-Null
}
uv run --no-sync uvicorn server.app:app --host 127.0.0.1 --port $Port
