param([int]$Port = 8765)
$ErrorActionPreference = 'Stop'

# Trova il processo in ascolto sulla porta di Indice e lo arresta (con i figli).
$pids = @()
try {
    $pids = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction Stop |
        Select-Object -ExpandProperty OwningProcess -Unique)
} catch {
    $pids = @(netstat -ano -p tcp |
        Select-String -Pattern ":$Port\s" |
        Select-String -Pattern 'LISTENING' |
        ForEach-Object { ($_ -split '\s+')[-1] } |
        Sort-Object -Unique)
}

$pids = @($pids | Where-Object { $_ -and $_ -ne 0 -and $_ -ne $PID })

if (!$pids.Count) {
    Write-Host "Indice non risulta attivo sulla porta $Port."
    Start-Sleep -Seconds 2
    exit 0
}

function Stop-Tree([int]$ProcessId) {
    Get-CimInstance Win32_Process -Filter "ParentProcessId = $ProcessId" -ErrorAction SilentlyContinue |
        ForEach-Object { Stop-Tree ([int]$_.ProcessId) }
    try {
        $p = Get-Process -Id $ProcessId -ErrorAction Stop
        Stop-Process -Id $ProcessId -Force -ErrorAction Stop
        Write-Host "Arrestato $($p.ProcessName) (PID $ProcessId)."
    } catch {
        # Il processo era già terminato.
    }
}

foreach ($processId in $pids) { Stop-Tree ([int]$processId) }

# Attende che la porta torni libera.
for ($i = 0; $i -lt 20; $i++) {
    $still = $null
    try { $still = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue } catch {}
    if (!$still) { break }
    Start-Sleep -Milliseconds 250
}

Write-Host "Indice chiuso (porta $Port libera)."
Start-Sleep -Seconds 2
