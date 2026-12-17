#Requires -Version 7.0
<#
    Runs the ADR-0010 acceptance scenarios and writes a report.

    Prerequisites: Docker Desktop, k6 on PATH, psql on PATH (or run the query
    through the postgres container instead).
#>
param(
    [string]$Scenario = 'stampede',
    [string]$EventId  = 'evt_loadtest',
    [string]$Section  = 'ga-main'
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$reportDir = Join-Path $PSScriptRoot 'reports'
New-Item -ItemType Directory -Force -Path $reportDir | Out-Null

Write-Host '==> starting infrastructure' -ForegroundColor Cyan
docker compose --file (Join-Path $root 'docker-compose.yml') up -d
Start-Sleep -Seconds 5

Write-Host '==> seeding test event (ledger must be empty)' -ForegroundColor Cyan
$seedBody = @{
    eventId  = $EventId
    sections = @(
        @{ sectionId = $Section; capacity = 500 }
    )
} | ConvertTo-Json -Depth 4
Invoke-RestMethod -Method Post -Uri 'http://localhost:8002/admin/seed' -ContentType 'application/json' -Body $seedBody | Out-Null

Write-Host "==> running k6 scenario: $Scenario" -ForegroundColor Cyan
$env:EVENT_ID = $EventId
$env:SECTION_ID = $Section
k6 run (Join-Path $PSScriptRoot "k6\$Scenario.js")

Write-Host '==> verifying against the ledger (the only proof of 0 oversell)' -ForegroundColor Cyan
$sql = @"
SELECT section_id, capacity, sold, held,
       capacity - sold - held AS available,
       (sold + held <= capacity) AS within_capacity
FROM section_capacity
WHERE event_id = '$EventId'
ORDER BY section_id;
SELECT state, COUNT(*) AS holds
FROM holds
WHERE event_id = '$EventId'
GROUP BY state
ORDER BY state;
"@
$counts = docker compose --file (Join-Path $root 'docker-compose.yml') `
    exec -T postgres psql -U sro -d inventory -c $sql

$counts | Tee-Object -FilePath (Join-Path $reportDir "$stamp -$Scenario.txt")

Write-Host '',
'==> manual gate: compare the table above to ADR-0010.' -ForegroundColor Yellow
Write-Host '    held + sold must be <= capacity (zero oversell); holds are expected after the stampede.' -ForegroundColor Yellow
Write-Host "    report written to $reportDir" -ForegroundColor Green
