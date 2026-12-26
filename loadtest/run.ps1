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
$k6Exit = $LASTEXITCODE

Write-Host '==> verifying against the ledger (the only proof of 0 oversell)' -ForegroundColor Cyan
$sql = @"
SELECT section_id, capacity, sold, held,
       capacity - sold - held AS available
FROM section_capacity
WHERE event_id = '$EventId'
ORDER BY section_id;
"@
$counts = docker compose --file (Join-Path $root 'docker-compose.yml') `
    exec -T postgres psql -U sro -d inventory -t -A -F '|' -c $sql
if ($LASTEXITCODE -ne 0) { throw 'Ledger query failed; this is not a passing run.' }

$counts | Tee-Object -FilePath (Join-Path $reportDir "$stamp-$Scenario.txt")
$ledger = @($counts | Where-Object { $_ } | ForEach-Object {
    $fields = $_.Split('|')
    if ($fields.Count -ne 5) { throw "Unexpected ledger row: $_" }
    [pscustomobject]@{
        Section = $fields[0]; Capacity = [long]$fields[1]; Sold = [long]$fields[2]
        Held = [long]$fields[3]; Available = [long]$fields[4]
    }
})
if ($k6Exit -ne 0) { throw "FAIL: k6 thresholds failed (exit $k6Exit)." }
if ($Scenario -eq 'stampede') {
    if ($ledger.Count -ne 1 -or $ledger[0].Section -ne $Section) {
        throw 'FAIL: expected exactly one GA section ledger row.'
    }
    $row = $ledger[0]
    $allocated = $row.Sold + $row.Held
    if ($row.Capacity -ne 500 -or $allocated -ne 500 -or
        $row.Sold -lt 0 -or $row.Held -lt 0 -or $row.Available -lt 0) {
        throw "FAIL: GA ledger must allocate exactly 500 seats with no oversell or negative inventory; got capacity=$($row.Capacity) sold=$($row.Sold) held=$($row.Held) available=$($row.Available)"
    }
    Write-Host 'PASS: k6 thresholds and exact GA allocation (sold + held = 500) verified.' -ForegroundColor Green
}
Write-Host "report written to $reportDir" -ForegroundColor Green
