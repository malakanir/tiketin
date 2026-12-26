#Requires -Version 7.0
param(
    [ValidateSet('stampede', 'expiry', 'payment-kill', 'redis-kill', 'fairness')]
    [string]$Scenario = 'stampede',
    [ValidatePattern('^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$')]
    [string]$EventId = 'evt_loadtest',
    [int]$Vus = 10000,
    [switch]$SkipRecreate
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$compose = Join-Path $root 'docker-compose.yml'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$reportDir = Join-Path $PSScriptRoot 'reports'
New-Item -ItemType Directory -Force -Path $reportDir | Out-Null
$summary = Join-Path $reportDir "$stamp-$Scenario-k6.json"
$ledgerReport = Join-Path $reportDir "$stamp-$Scenario-ledger.json"
$previous = @{}
foreach ($name in 'EVENT_ID', 'LOADTEST_VUS', 'LOADTEST_SUMMARY', 'EDGE_URL', 'INVENTORY_DIRECT_URL') {
    $previous[$name] = [Environment]::GetEnvironmentVariable($name)
}
try {
    if (-not $SkipRecreate) {
        docker compose --file $compose --profile apps up -d --build
        if ($LASTEXITCODE -ne 0) { throw 'Compose failed to build/start the acceptance stack.' }
    }
    $seedEvent = if ($Scenario -eq 'stampede') {
        [uri]::EscapeDataString($EventId)
    } else {
        # The dedicated fixture scripts use their documented event IDs.
        $EventId
    }
    $seedBody = @{ eventId = $EventId; sections = @(
        @{ sectionId = 'ga-main'; capacity = 500; assigned = $false },
        @{ sectionId = 'assigned-main'; capacity = 200; assigned = $true; seatCount = 200 }
    ) } | ConvertTo-Json -Depth 5
    if ($Scenario -eq 'stampede') {
        Invoke-RestMethod -Method Post -Uri 'http://localhost:8002/admin/seed' -ContentType 'application/json' -Body $seedBody | Out-Null
    }
    $env:EVENT_ID = $seedEvent
    $env:LOADTEST_VUS = $Vus.ToString([Globalization.CultureInfo]::InvariantCulture)
    $env:LOADTEST_SUMMARY = $summary
    $env:EDGE_URL = 'http://localhost:8000'
    $env:INVENTORY_DIRECT_URL = 'http://localhost:8002'
    Push-Location $root
    try { & k6 run (Join-Path $PSScriptRoot "k6/$Scenario.js"); $k6Exit = $LASTEXITCODE }
    finally { Pop-Location }

    # Client summaries cannot prove final capacity, SOLD status, or expiry.
    $escapedEvent = $EventId.Replace("'", "''")
    $sql = "SELECT event_id, section_id, sold, held, capacity FROM section_capacity WHERE event_id = '$escapedEvent' ORDER BY section_id; SELECT state, COUNT(*) AS holds FROM holds WHERE event_id = '$escapedEvent' GROUP BY state ORDER BY state;"
    $ledgerText = docker compose --file $compose exec -T postgres psql -U sro -d inventory -t -A -F '|' -c $sql
    if ($LASTEXITCODE -ne 0) { throw 'Ledger query failed; this is not a passing run.' }
    $ledgerText | Set-Content -Path $ledgerReport
    $capacity = @($ledgerText | Where-Object { $_ -like "$EventId|*" } | ForEach-Object {
        $f = $_.Split('|')
        [pscustomobject]@{ Event = $f[0]; Section = $f[1]; Sold = [int]$f[2]; Held = [int]$f[3]; Capacity = [int]$f[4] }
    })
    $results = @($capacity | ForEach-Object {
        $valid = $_.Held -eq 0 -and $_.Sold -eq $_.Capacity -and $_.Capacity -in 200, 500
        [pscustomobject]@{ section = $_.Section; sold = $_.Sold; held = $_.Held; capacity = $_.Capacity; passed = $valid }
    })
    $results | ConvertTo-Json | Set-Content -Path $ledgerReport
    if ($Scenario -eq 'stampede') {
        $ga = @($results | Where-Object section -eq 'ga-main')
        $assigned = @($results | Where-Object section -eq 'assigned-main')
        if ($ga.Count -ne 1 -or -not $ga[0].passed -or $ga[0].sold -ne 500 -or
            $assigned.Count -ne 1 -or -not $assigned[0].passed -or $assigned[0].sold -ne 200) {
            throw "FAIL: final ledger must be exactly GA=500 SOLD and assigned=200 SOLD, no HELD. See $ledgerReport"
        }
        if ($Vus -ne 10000) { throw "Harness-only run ($Vus VUs): NOT an ADR-0010 acceptance run." }
        if ($k6Exit -ne 0) { throw "FAIL: k6 thresholds failed (exit $k6Exit). Full metrics: $summary" }
    } elseif ($k6Exit -ne 0) {
        throw "FAIL: $Scenario client checks failed (exit $k6Exit)."
    }
    Write-Host "PASS: client checks and exact final ledger verified. $ledgerReport" -ForegroundColor Green
    Write-Host "Metrics: $summary" -ForegroundColor Green
} finally {
    foreach ($name in $previous.Keys) { [Environment]::SetEnvironmentVariable($name, $previous[$name]) }
}
