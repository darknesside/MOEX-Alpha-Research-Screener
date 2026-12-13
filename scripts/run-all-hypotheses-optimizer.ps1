param(
  [string]$BaseUrl = "http://127.0.0.1:3000",
  [string]$DateFrom = "2022-01-03",
  [string]$TrainEndDate = "2025-06-30",
  [string]$DateTo = "2026-12-07",
  [int]$BroadCandidates = 150,
  [int]$RefinementCandidates = 0,
  [int]$Finalists = 3,
  [int]$Workers = 8,
  [int]$MaxRuntimeMinutes = 120,
  [string[]]$StrategyCodes = @("H1","H2","H3","H4","H5","H6","H7"),
  [int]$PollSeconds = 30,
  [int]$StaleWarningSeconds = 180
)

$ErrorActionPreference = "Stop"
$logPath = Join-Path (Get-Location) ("optimizer-all-hypotheses-" + (Get-Date -Format "yyyyMMdd-HHmmss") + ".log")
$summaryPath = Join-Path (Get-Location) "optimizer-all-hypotheses-results.csv"

function Write-Log([string]$Message) {
  $line = "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $Message"
  Write-Host $line
  Add-Content -Path $logPath -Value $line -Encoding UTF8
}

function Get-RunDetails([int]$RunId) {
  Invoke-RestMethod -Method Get -Uri "$BaseUrl/api/optimizer/runs/$RunId" -TimeoutSec 45
}

if ($DateFrom -ge $TrainEndDate -or $TrainEndDate -ge $DateTo) {
  throw "Invalid date split. Required: DateFrom < TrainEndDate < DateTo."
}
if ($BroadCandidates -lt 10 -or $BroadCandidates -gt 500 -or $RefinementCandidates -ne 0 -or $Finalists -lt 1 -or $Finalists -gt 3 -or $Workers -lt 1 -or $Workers -gt 8) {
  throw "Staged optimizer limits: broad 10..500, refinement 0, finalists 1..3, workers 1..8."
}
if ($MaxRuntimeMinutes -lt 5 -or $MaxRuntimeMinutes -gt 360) {
  throw "MaxRuntimeMinutes must be between 5 and 360."
}
if ($PollSeconds -lt 5 -or $StaleWarningSeconds -lt 60) {
  throw "PollSeconds must be >=5 and StaleWarningSeconds >=60."
}

Write-Log "Checking local MOEX Alpha API at $BaseUrl"
$strategies = Invoke-RestMethod -Method Get -Uri "$BaseUrl/api/strategies" -TimeoutSec 30
$selected = @()
if ($StrategyCodes.Count -lt 1 -or @($StrategyCodes | Where-Object { $_ -notin @("H1","H2","H3","H4","H5","H6","H7") }).Count -gt 0) {
  throw "StrategyCodes must contain one or more of H1..H7."
}
if (@($StrategyCodes | Select-Object -Unique).Count -ne $StrategyCodes.Count) {
  throw "StrategyCodes must not contain duplicates."
}
foreach ($code in $StrategyCodes) {
  $strategy = $strategies | Where-Object { $_.code -eq $code } | Select-Object -First 1
  if (-not $strategy) { throw "Strategy $code is missing from /api/strategies." }
  if (-not $strategy.defaultParams) { throw "Strategy $code has no defaultParams." }
  $selected += $strategy
}
Write-Log "Selected hypotheses: $($StrategyCodes -join ', '). Range: $DateFrom .. $DateTo; TRAIN ends $TrainEndDate."
Write-Log "Budget per hypothesis: $BroadCandidates TRAIN screens; top 10-20 Walk-Forward; up to 5 portfolio checks; up to $Finalists final TEST. CPU workers: $Workers."
Write-Log "Planned cheap screens: $(($StrategyCodes.Count * $BroadCandidates).ToString('N0')); expensive validation is bounded by the shortlist."
Write-Log "Runtime budget: $MaxRuntimeMinutes minutes. Polling every $PollSeconds sec. Heartbeat older than $StaleWarningSeconds sec triggers a visible warning."

$existingRuns = Invoke-RestMethod -Method Get -Uri "$BaseUrl/api/optimizer/runs" -TimeoutSec 30
$busy = @($existingRuns | Where-Object { $_.status -in @("QUEUED","RUNNING") })
if ($busy.Count -gt 0) {
  $ids = ($busy | ForEach-Object { "$($_.id):$($_.strategyCode):$($_.status)" }) -join ", "
  throw "Existing optimizer jobs are active ($ids). Batch was not started."
}

$results = @()
foreach ($strategy in $selected) {
  $code = $strategy.code
  Write-Log "------------------------------------------------------------"
  Write-Log "Starting $code"
  $body = @{
    broadCandidateCount = $BroadCandidates
    refinementCandidateCount = $RefinementCandidates
    finalistCount = $Finalists
    workerCount = $Workers
    baseRequest = @{
      strategyCode = $code
      params = $strategy.defaultParams
      dateFrom = $DateFrom
      trainEndDate = $TrainEndDate
      dateTo = $DateTo
      initialCapitalRub = 1000000
      exchangeFeeBps = 0
      marketImpactCoefficientBps = 10
    }
  } | ConvertTo-Json -Depth 30

  $run = Invoke-RestMethod -Method Post -Uri "$BaseUrl/api/optimizer/runs" -ContentType "application/json; charset=utf-8" -Body $body -TimeoutSec 60
  $runId = [int]$run.id
  if (-not $runId) { throw "API did not return a run id for $code." }
  Write-Log "Created $code run id=$runId code=$($run.runCode)."

  $lastProgressSignature = ""
  $lastProgressChange = Get-Date
  $runStartedAt = Get-Date
  $budgetPauseRequested = $false
  $apiErrorCount = 0
  $staleWarningShown = $false

  while ($true) {
    Start-Sleep -Seconds $PollSeconds
    try {
      $current = Get-RunDetails -RunId $runId
      $apiErrorCount = 0
      if (-not $budgetPauseRequested -and $current.status -eq "RUNNING" -and ((Get-Date) - $runStartedAt).TotalMinutes -ge $MaxRuntimeMinutes) {
        Write-Log "TIME BUDGET reached ($MaxRuntimeMinutes min). Requesting a safe pause; in-flight worker batch will finish and persist."
        Invoke-RestMethod -Method Post -Uri "$BaseUrl/api/optimizer/runs/$runId/pause" -TimeoutSec 30 | Out-Null
        $budgetPauseRequested = $true
      }
    } catch {
      $apiErrorCount++
      Write-Log "WARNING: cannot read run $runId status ($apiErrorCount consecutive errors): $($_.Exception.Message)"
      if ($apiErrorCount -ge 10) { throw "Ten consecutive status API failures. Run $runId may still be working; inspect it before restarting." }
      continue
    }

    $progress = $current.progress
    $completed = [int]$progress.completed
    $total = [int]$progress.total
    $percent = [double]$progress.percent
    $phase = if ($current.currentPhase) { $current.currentPhase } else { "UNKNOWN" }
    $rate = [double]$progress.candidatesPerSecond
    $eta = if ($null -ne $progress.etaMs) { [TimeSpan]::FromMilliseconds([double]$progress.etaMs).ToString("d\.hh\:mm\:ss") } else { "calculating" }
    $heartbeatAge = if ($current.heartbeatAt) { [math]::Max(0, ((Get-Date).ToUniversalTime() - ([datetime]$current.heartbeatAt).ToUniversalTime()).TotalSeconds) } else { -1 }
    $finalText = "$($progress.finalTestCompleted)/$($progress.finalTestTotal)"
    $wfText = "$($progress.walkForwardCompleted)/$($progress.walkForwardTotal)"
    $screenText = "$($progress.screenCompleted)/$total"
    Write-Log ("PROGRESS {0} | {1} | screen={2} | WF={3} | {4}/{5} ({6}%) | phase={7} | speed={8}/s | ETA={9} | final TEST={10} | heartbeatAge={11}s" -f $code,$current.status,$screenText,$wfText,$completed,$total,$percent,$phase,$rate,$eta,$finalText,[math]::Round($heartbeatAge))

    $progressSignature = "$phase|$screenText|$wfText|$finalText|$completed"
    if ($progressSignature -ne $lastProgressSignature) {
      $lastProgressSignature = $progressSignature
      $lastProgressChange = Get-Date
      $staleWarningShown = $false
    } elseif ($current.status -eq "RUNNING" -and ((Get-Date) - $lastProgressChange).TotalSeconds -ge $StaleWarningSeconds -and -not $staleWarningShown) {
      Write-Log "WARNING: no visible stage progress for $StaleWarningSeconds sec. Checking heartbeat separately; do not assume completion."
      $staleWarningShown = $true
    }

    if ($heartbeatAge -ge $StaleWarningSeconds -and $current.status -eq "RUNNING") {
      Write-Log "WARNING: optimizer heartbeat is stale ($([math]::Round($heartbeatAge)) sec). Run remains recorded in DB; investigate before any restart."
    }

    if ($current.status -eq "COMPLETED") {
      $results += [pscustomobject]@{
        Strategy=$code; RunId=$runId; RunCode=$current.runCode; Status=$current.status
        Candidates=$total; Completed=$completed; FinalTest="$($progress.finalTestCompleted)/$($progress.finalTestTotal)"
      }
      Write-Log "$code COMPLETED. Full details remain available at $BaseUrl/api/optimizer/runs/$runId"
      break
    }
    if ($current.status -eq "PAUSED" -and $budgetPauseRequested) {
      $results += [pscustomobject]@{ Strategy=$code; RunId=$runId; RunCode=$current.runCode; Status=$current.status; Candidates=$total; Completed=$completed; FinalTest="$($progress.finalTestCompleted)/$($progress.finalTestTotal)" }
      $results | Export-Csv -NoTypeInformation -Encoding UTF8 $summaryPath
      Write-Log "Run safely paused at the $MaxRuntimeMinutes-minute budget. Results are saved; resume is available later."
      break
    }
    if ($current.status -in @("FAILED","CANCELLED","PAUSED")) {
      $results += [pscustomobject]@{ Strategy=$code; RunId=$runId; RunCode=$current.runCode; Status=$current.status; Candidates=$total; Completed=$completed }
      $results | Format-Table -AutoSize
      $results | Export-Csv -NoTypeInformation -Encoding UTF8 $summaryPath
      throw "Batch halted at $code with status $($current.status). Earlier runs are preserved. Inspect/resume this run before proceeding."
    }
  }

  $results | Export-Csv -NoTypeInformation -Encoding UTF8 $summaryPath
  Write-Log "Progress summary updated: $summaryPath"
  if ($budgetPauseRequested) { break }
}

if (@($results | Where-Object { $_.Status -eq "PAUSED" }).Count -gt 0) {
  Write-Log "RUN PAUSED AT TIME BUDGET. The experiment is resumable and has not been marked complete."
} else {
  Write-Log "ALL SELECTED OPTIMIZER RUNS COMPLETED."
}
$results | Format-Table -AutoSize
Write-Log "Final summary: $summaryPath"
Write-Log "Detailed log: $logPath"
