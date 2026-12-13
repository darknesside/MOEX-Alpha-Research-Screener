param(
  [string]$BaseUrl = "http://127.0.0.1:3000",
  [string]$DateFrom = "2022-01-03",
  [string]$TrainEndDate = "2025-06-30",
  [string]$DateTo = (Get-Date).ToString("yyyy-MM-dd"),
  [int]$BroadCandidates = 25000,
  [int]$RefinementCandidates = 25000,
  [int]$Finalists = 25,
  [int]$PollSeconds = 30
)

$ErrorActionPreference = "Stop"
$logPath = Join-Path (Get-Location) ("optimizer-all-hypotheses-" + (Get-Date -Format "yyyyMMdd-HHmmss") + ".log")

function Write-Log([string]$Message) {
  $line = "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $Message"
  Write-Host $line
  Add-Content -Path $logPath -Value $line -Encoding UTF8
}

if ($DateFrom -ge $TrainEndDate -or $TrainEndDate -ge $DateTo) {
  throw "Invalid date split. Required: DateFrom < TrainEndDate < DateTo."
}
if ($BroadCandidates -lt 10 -or $BroadCandidates -gt 25000 -or $RefinementCandidates -lt 0 -or $RefinementCandidates -gt 25000) {
  throw "Optimizer limits: broad 10..25000, refinement 0..25000."
}

Write-Log "Checking local MOEX Alpha API at $BaseUrl"
$strategies = Invoke-RestMethod -Method Get -Uri "$BaseUrl/api/strategies" -TimeoutSec 30
$selected = @()
foreach ($code in @("H1","H2","H3","H4","H5","H6","H7")) {
  $strategy = $strategies | Where-Object { $_.code -eq $code } | Select-Object -First 1
  if (-not $strategy) { throw "Strategy $code is missing from /api/strategies." }
  if (-not $strategy.defaultParams) { throw "Strategy $code has no defaultParams." }
  $selected += $strategy
}
Write-Log "Found all seven hypotheses. Range: $DateFrom .. $DateTo; TRAIN ends $TrainEndDate."
Write-Log "Budget per hypothesis: $BroadCandidates broad + $RefinementCandidates refinement; finalists=$Finalists."
Write-Log "Total planned candidate evaluations: $((7 * ($BroadCandidates + $RefinementCandidates)).ToString('N0'))."

$existingRuns = Invoke-RestMethod -Method Get -Uri "$BaseUrl/api/optimizer/runs" -TimeoutSec 30
$busy = @($existingRuns | Where-Object { $_.status -in @("QUEUED","RUNNING") })
if ($busy.Count -gt 0) {
  $ids = ($busy | ForEach-Object { "$($_.id):$($_.strategyCode):$($_.status)" }) -join ", "
  throw "Existing optimizer jobs are active ($ids). Stop or finish them before starting the seven-run batch."
}

$results = @()
foreach ($strategy in $selected) {
  $code = $strategy.code
  Write-Log "Starting $code"
  $body = @{
    broadCandidateCount = $BroadCandidates
    refinementCandidateCount = $RefinementCandidates
    finalistCount = $Finalists
    baseRequest = @{
      strategyCode = $code
      params = $strategy.defaultParams
      dateFrom = $DateFrom
      trainEndDate = $TrainEndDate
      dateTo = $DateTo
      commissionBuyBps = 3.45
      commissionSellBps = 3.45
      exchangeFeeBps = 0
      futuresContractFeeRub = 1.5
      fundingMode = "cbr_dynamic"
      brokerBorrowSpreadPct = 2.5
      slippageModel = "fixed"
      slippageBps = 3
      runWalkForward = $true
      marketImpactCoefficientBps = 10
    }
  } | ConvertTo-Json -Depth 30

  $run = Invoke-RestMethod -Method Post -Uri "$BaseUrl/api/optimizer/runs" -ContentType "application/json; charset=utf-8" -Body $body -TimeoutSec 60
  $runId = [int]$run.id
  if (-not $runId) { throw "API did not return a run id for $code." }
  Write-Log "Created $code run id=$runId code=$($run.runCode)."

  while ($true) {
    Start-Sleep -Seconds $PollSeconds
    $runs = Invoke-RestMethod -Method Get -Uri "$BaseUrl/api/optimizer/runs" -TimeoutSec 30
    $current = $runs | Where-Object { $_.id -eq $runId } | Select-Object -First 1
    if (-not $current) {
      Write-Log "Run $runId is not in the latest run list yet; waiting."
      continue
    }
    Write-Log "$code id=$runId status=$($current.status) phase=$($current.currentPhase) candidates=$($current.completedCandidates)/$($current.totalCandidates)"
    if ($current.status -eq "COMPLETED") {
      $results += [pscustomobject]@{ Strategy=$code; RunId=$runId; RunCode=$current.runCode; Status=$current.status }
      Write-Log "$code completed. Moving to the next hypothesis."
      break
    }
    if ($current.status -in @("FAILED","CANCELLED","PAUSED")) {
      $results += [pscustomobject]@{ Strategy=$code; RunId=$runId; RunCode=$current.runCode; Status=$current.status }
      $results | Format-Table -AutoSize
      throw "Batch halted at $code with status $($current.status). Inspect run $runId, resume/fix it, then continue."
    }
  }
}

Write-Log "All seven optimizer runs completed."
$results | Format-Table -AutoSize
$results | Export-Csv -NoTypeInformation -Encoding UTF8 (Join-Path (Get-Location) "optimizer-all-hypotheses-results.csv")
Write-Log "Saved results to optimizer-all-hypotheses-results.csv"
