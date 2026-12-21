param(
  [int]$Port = 3000
)

$ErrorActionPreference = "Stop"
$BackendDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RootDir = Split-Path -Parent $BackendDir
$DataDir = Join-Path $BackendDir "data"
$FrontendDir = Join-Path $RootDir "frontend"
$StorePath = Join-Path $DataDir "store.json"

$EmergencyProfiles = @{
  cardiac = @{ label = "Cardiac Arrest / Severe Chest Pain (STEMI)"; required_capabilities = @("cath_lab", "icu", "blood_bank"); required_specialist = "cardiologist" }
  stroke = @{ label = "Stroke / Sudden Weakness or Slurred Speech"; required_capabilities = @("neuro_ct", "icu"); required_specialist = "neurosurgeon" }
  trauma = @{ label = "Major Trauma / Accident / Heavy Bleeding"; required_capabilities = @("level1_trauma", "blood_bank", "icu"); required_specialist = "trauma_surgeon" }
  obstetric = @{ label = "Emergency Pregnancy / Obstetric Complication"; required_capabilities = @("obstetric_nicu", "blood_bank"); required_specialist = "obstetrician" }
  burn = @{ label = "Severe Burn / Smoke Inhalation"; required_capabilities = @("burn_unit", "icu"); required_specialist = "trauma_surgeon" }
  general_critical = @{ label = "General Critical Emergency / Unconscious"; required_capabilities = @("icu", "blood_bank"); required_specialist = "anesthetist" }
}

function Now-Iso { (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ") }
function Make-Id($prefix) { "$prefix-" + ([guid]::NewGuid().ToString("N").Substring(0,8).ToUpper()) }

function Load-Json($path) {
  if (Test-Path $path) {
    return (Get-Content $path -Raw -Encoding UTF8 | ConvertFrom-Json)
  }
  return $null
}

function New-InitialStore {
  $hospitals = Load-Json (Join-Path $DataDir "hospitals.json")
  $costs = Load-Json (Join-Path $DataDir "cost_profiles.json")
  return @{
    hospitals = @($hospitals)
    cost_profiles = @($costs)
    cases = @()
    police_requests = @()
    vault_items = @()
    audit_log = @(
      @{ id = (Make-Id "AUD"); timestamp = (Now-Iso); actor = "system"; action = "SEED_INITIALIZED"; detail = "Loaded 8 Mumbai hospitals (real OSM/BMC locations, simulated live bed telemetry)." }
    )
    simulation = @{ hindmata_flood = $false; weh_jam = $false; jvlr_jam = $false }
  }
}

$script:Store = New-InitialStore
if (Test-Path $StorePath) {
  try {
    $loaded = Load-Json $StorePath
    if ($loaded -and $loaded.hospitals) {
      # Convert PSObject tree cleanly via hashtable roundtrip helper
      $script:Store = @{
        hospitals = @($loaded.hospitals)
        cost_profiles = @($loaded.cost_profiles)
        cases = @($loaded.cases)
        police_requests = @($loaded.police_requests)
        vault_items = @($loaded.vault_items)
        audit_log = @($loaded.audit_log)
        simulation = @{
          hindmata_flood = [bool]$loaded.simulation.hindmata_flood
          weh_jam = [bool]$loaded.simulation.weh_jam
          jvlr_jam = [bool]$loaded.simulation.jvlr_jam
        }
      }
    }
  } catch {
    $script:Store = New-InitialStore
  }
}

function Save-Store {
  $json = $script:Store | ConvertTo-Json -Depth 16
  [System.IO.File]::WriteAllText($StorePath, $json, [System.Text.Encoding]::UTF8)
}

function Add-Audit($actor, $action, $detail) {
  $entry = @{ id = (Make-Id "AUD"); timestamp = (Now-Iso); actor = $actor; action = $action; detail = $detail }
  $script:Store.audit_log = @($entry) + @($script:Store.audit_log | Select-Object -First 119)
}

function Get-DistanceKm($lat1, $lng1, $lat2, $lng2) {
  $R = 6371.0
  $dLat = ($lat2 - $lat1) * [Math]::PI / 180.0
  $dLng = ($lng2 - $lng1) * [Math]::PI / 180.0
  $a = [Math]::Pow([Math]::Sin($dLat / 2.0), 2) + [Math]::Cos($lat1 * [Math]::PI / 180.0) * [Math]::Cos($lat2 * [Math]::PI / 180.0) * [Math]::Pow([Math]::Sin($dLng / 2.0), 2)
  return $R * 2.0 * [Math]::Atan2([Math]::Sqrt($a), [Math]::Sqrt(1.0 - $a))
}

function Get-EtaInfo($pLat, $pLng, $h) {
  $dist = [Math]::Max(0.8, (Get-DistanceKm $pLat $pLng ([double]$h.lat) ([double]$h.lng)))
  $roadKm = [Math]::Round($dist * 1.32, 1)
  $speed = 24.0
  $hazards = @()
  if ($script:Store.simulation.hindmata_flood -and ($h.corridor -in @("central_south", "eastern_express"))) {
    $speed *= 0.55; $hazards += "Hindmata waterlogging delay (+10-16 min)"
  }
  if ($script:Store.simulation.weh_jam -and ($h.corridor -in @("western_express", "western_suburbs", "central_west"))) {
    $speed *= 0.62; $hazards += "WEH peak-hour congestion"
  }
  if ($script:Store.simulation.jvlr_jam -and ($h.corridor -in @("jvlr_west", "eastern_suburbs"))) {
    $speed *= 0.60; $hazards += "JVLR gridlock slowdown"
  }
  $base = [Math]::Max(5, [int][Math]::Round(($roadKm / $speed) * 60.0))
  $spread = if ($hazards.Count -gt 0) { [Math]::Max(6, [int][Math]::Round($base * 0.35)) } else { [Math]::Max(3, [int][Math]::Round($base * 0.18)) }
  return @{
    distance_km = $roadKm
    eta_min = $base
    eta_max = $base + $spread
    eta_band = "$base-$(($base + $spread)) min"
    hazards = $hazards
  }
}

function Score-Critical($h, $prof, $pLat, $pLng) {
  $caps = @($h.capabilities)
  $missing = @($prof.required_capabilities | Where-Object { $_ -notin $caps })
  $specName = $prof.required_specialist
  $hasSpec = [bool]$h.specialists_on_call.$specName
  $hasBed = ([int]$h.beds.icu_available -gt 0) -or ([int]$h.beds.er_available -gt 0)
  $qualified = ($missing.Count -eq 0) -and $hasSpec -and $hasBed
  $eta = Get-EtaInfo $pLat $pLng $h
  $confW = if ($h.data_confidence -eq "live_api") { 1.0 } elseif ($h.data_confidence -eq "semi_live") { 0.85 } else { 0.6 }
  $score = 0.0
  $score += if ($qualified) { 50 } else { [Math]::Max(0, 25 - ($missing.Count * 10)) }
  $score += if ($hasSpec) { 18 } else { 0 }
  $score += [Math]::Min(12, ([int]$h.beds.icu_available * 3) + [int]$h.beds.er_available)
  $score += [Math]::Max(0, 30 - ($eta.eta_min + [int]$h.door_to_treatment_min))
  $score += ($confW * 10.0) + ([double]$h.reliability_score * 10.0) - ([double]$h.transfer_risk_rate * 15.0)
  return @{
    hospital = $h
    qualified = $qualified
    missing_capabilities = $missing
    specialist_available = $hasSpec
    eta = $eta
    score = [Math]::Round($score, 1)
  }
}

function Strip-PiiPolice($r) {
  return @{
    request_id = $r.request_id
    case_id = $r.case_id
    division = $r.division
    origin_lat = $r.origin_lat
    origin_lng = $r.origin_lng
    origin_label = $r.origin_label
    hospital_id = $r.hospital_id
    hospital_name = $r.hospital_name
    hospital_lat = $r.hospital_lat
    hospital_lng = $r.hospital_lng
    urgency = $r.urgency
    eta_band = $r.eta_band
    status = $r.status
    junctions = $r.junctions
    notes = $r.notes
    created_at = $r.created_at
    updated_at = $r.updated_at
    privacy_note = "ZERO PATIENT PII SHARED - Route & junctions only"
  }
}

function Send-Json($res, $code, $obj) {
  $res.StatusCode = $code
  $res.ContentType = "application/json; charset=utf-8"
  $res.Headers.Add("Access-Control-Allow-Origin", "*")
  $res.Headers.Add("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS")
  $res.Headers.Add("Access-Control-Allow-Headers", "Content-Type, X-Role, X-Case-Token")
  $bytes = [System.Text.Encoding]::UTF8.GetBytes(($obj | ConvertTo-Json -Depth 16 -Compress))
  $res.ContentLength64 = $bytes.Length
  $res.OutputStream.Write($bytes, 0, $bytes.Length)
  $res.OutputStream.Close()
}

function Read-Body($req) {
  if (-not $req.HasEntityBody) { return @{} }
  $sr = New-Object System.IO.StreamReader($req.InputStream, [System.Text.Encoding]::UTF8)
  $raw = $sr.ReadToEnd()
  $sr.Close()
  if ([string]::IsNullOrWhiteSpace($raw)) { return @{} }
  return ($raw | ConvertFrom-Json)
}

function Get-MimeType($ext) {
  switch ($ext.ToLower()) {
    ".html" { return "text/html; charset=utf-8" }
    ".css"  { return "text/css; charset=utf-8" }
    ".js"   { return "application/javascript; charset=utf-8" }
    ".json" { return "application/json; charset=utf-8" }
    ".svg"  { return "image/svg+xml" }
    ".png"  { return "image/png" }
    ".jpg"  { return "image/jpeg" }
    ".jpeg" { return "image/jpeg" }
    default { return "application/octet-stream" }
  }
}

$listener = New-Object System.Net.HttpListener
$prefix = "http://localhost:$Port/"
$listener.Prefixes.Add($prefix)
$listener.Start()

Write-Host ""
Write-Host "Mumbai Emergency Routing Server (PowerShell Fallback) running at $prefix" -ForegroundColor Green
Write-Host "API Health: http://localhost:$Port/api/health" -ForegroundColor Cyan
Write-Host "Press Ctrl+C to stop." -ForegroundColor Yellow
Write-Host ""

try {
  while ($listener.IsListening) {
    $ctx = $listener.GetContext()
    $req = $ctx.Request
    $res = $ctx.Response
    $path = $req.Url.AbsolutePath
    $method = $req.HttpMethod

    try {
      if ($method -eq "OPTIONS") {
        $res.StatusCode = 204
        $res.Headers.Add("Access-Control-Allow-Origin", "*")
        $res.Headers.Add("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS")
        $res.Headers.Add("Access-Control-Allow-Headers", "Content-Type, X-Role, X-Case-Token")
        $res.OutputStream.Close()
        continue
      }

      if ($path -eq "/api/health" -and $method -eq "GET") {
        Send-Json $res 200 @{
          ok = $true
          service = "Mumbai Emergency Routing API (PowerShell runtime)"
          data_disclosure = @{
            real = @("BMC/MCGM hospital names, wards & coordinates (OSM)", "OpenStreetMap map tiles", "OSRM public routing engine")
            simulated = @("Live ICU/ER beds & specialist feed", "Traffic/flood overlays", "Police green-corridor actions", "Sample vitals & synthetic records")
          }
          simulation = $script:Store.simulation
          counts = @{ hospitals = $script:Store.hospitals.Count; cases = $script:Store.cases.Count; police_requests = $script:Store.police_requests.Count; vault_items = $script:Store.vault_items.Count }
        }
        continue
      }

      if ($path -eq "/api/hospitals" -and $method -eq "GET") {
        Send-Json $res 200 @{ hospitals = $script:Store.hospitals; simulation = $script:Store.simulation }
        continue
      }

      if ($path -match "^/api/hospitals/([^/]+)/beds$" -and $method -eq "PATCH") {
        $id = $Matches[1]
        $body = Read-Body $req
        $h = $script:Store.hospitals | Where-Object { $_.hospital_id -eq $id } | Select-Object -First 1
        if (-not $h) { Send-Json $res 404 @{ error = "Hospital not found" }; continue }
        if ($null -ne $body.icu_available) { $h.beds.icu_available = [Math]::Max(0, [int]$body.icu_available) }
        if ($null -ne $body.er_available) { $h.beds.er_available = [Math]::Max(0, [int]$body.er_available) }
        if ($null -ne $body.cardiology_casualty_available) { $h.beds | Add-Member -NotePropertyName "cardiology_casualty_available" -NotePropertyValue ([Math]::Max(0, [int]$body.cardiology_casualty_available)) -Force }
        if ($null -ne $body.ventilators_free) { $h.beds.ventilators_free = [Math]::Max(0, [int]$body.ventilators_free) }
        if ($body.phone -and -not [string]::IsNullOrWhiteSpace([string]$body.phone)) { $h.phone = ([string]$body.phone).Trim() }
        if ($body.specialists_on_call) {
          if ($null -ne $body.specialists_on_call.cardiologist) { $h.specialists_on_call.cardiologist = [bool]$body.specialists_on_call.cardiologist }
          if ($null -ne $body.specialists_on_call.neurosurgeon) { $h.specialists_on_call.neurosurgeon = [bool]$body.specialists_on_call.neurosurgeon }
          if ($null -ne $body.specialists_on_call.trauma_surgeon) { $h.specialists_on_call.trauma_surgeon = [bool]$body.specialists_on_call.trauma_surgeon }
        }
        if ($body.data_confidence) {
          $h.data_confidence = [string]$body.data_confidence
          $h.data_confidence_label = if ($body.data_confidence -eq "live_api") { "Live Feed (Simulated API)" } elseif ($body.data_confidence -eq "semi_live") { "Nurse Ping (Just now)" } else { "Unverified Fallback (Heuristic)" }
        }
        if ($body.hold_bed -and ([int]$h.beds.icu_available -gt 0)) { $h.beds.icu_available = [int]$h.beds.icu_available - 1 }
        $h.last_updated = Now-Iso
        Add-Audit "hospital_er" "BED_UPDATE" "$($h.short_name): ICU=$($h.beds.icu_available), ER=$($h.beds.er_available)"
        Save-Store
        Send-Json $res 200 @{ hospital = $h }
        continue
      }

      if ($path -eq "/api/cost-profiles" -and $method -eq "GET") {
        Send-Json $res 200 @{ profiles = $script:Store.cost_profiles; emergency_profiles = $EmergencyProfiles }
        continue
      }

      if ($path -eq "/api/route/critical" -and $method -eq "POST") {
        $body = Read-Body $req
        $eType = if ($body.emergency_type -and $EmergencyProfiles.ContainsKey($body.emergency_type)) { $body.emergency_type } else { "cardiac" }
        $prof = $EmergencyProfiles[$eType]
        $oLat = if ($body.origin_lat) { [double]$body.origin_lat } else { 19.0178 }
        $oLng = if ($body.origin_lng) { [double]$body.origin_lng } else { 72.8478 }
        $oLabel = if ($body.origin_label) { [string]$body.origin_label } else { "Dadar East, Mumbai" }

        $ranked = @($script:Store.hospitals | ForEach-Object { Score-Critical $_ $prof $oLat $oLng } | Sort-Object { -$_.score })
        $primary = $ranked[0]
        $backup = $ranked | Where-Object { $_.hospital.hospital_id -ne $primary.hospital.hospital_id -and $_.hospital.corridor -ne $primary.hospital.corridor } | Select-Object -First 1
        if (-not $backup -and $ranked.Count -gt 1) { $backup = $ranked[1] }

        $caseId = Make-Id "EMR"
        $now = Now-Iso
        $randNum = Get-Random -Minimum 100 -Maximum 999
        $newCase = @{
          case_id = $caseId
          ephemeral_token = "tok_" + ([guid]::NewGuid().ToString("N").Substring(0,16))
          token_expires_at = (Get-Date).ToUniversalTime().AddHours(2).ToString("yyyy-MM-ddTHH:mm:ssZ")
          mode = "CRITICAL"
          emergency_type = $eType
          emergency_label = $prof.label
          required_capabilities = $prof.required_capabilities
          patient_summary = @{
            age_bracket = if ($body.age_bracket) { $body.age_bracket } else { "60-70" }
            sex = if ($body.sex) { $body.sex } else { "M" }
            blood_group = if ($body.blood_group) { $body.blood_group } else { "O+" }
            allergies = if ($body.allergies) { @($body.allergies) } else { @("Penicillin") }
            conditions = if ($body.conditions) { @($body.conditions) } else { @("Hypertension", "Prior cardiac check (2024)") }
            medications = if ($body.medications) { @($body.medications) } else { @("Blood thinner (Aspirin 75mg)") }
          }
          origin = @{ lat = $oLat; lng = $oLng; label = $oLabel }
          ambulance_id = "MH-01-108-$randNum"
          ambulance_status = "CALL_PLACED_DISPATCHED"
          boarding_stream_active = $true
          primary_hospital = $primary.hospital
          primary_score = $primary.score
          primary_qualified = $primary.qualified
          primary_missing_capabilities = $primary.missing_capabilities
          primary_eta = $primary.eta
          backup_hospital = if ($backup) { $backup.hospital } else { $null }
          backup_score = if ($backup) { $backup.score } else { $null }
          backup_eta = if ($backup) { $backup.eta } else { $null }
          hospital_acceptance = "PENDING_CONFIRMATION"
          police_request_id = $null
          shared_vault_ids = if ($body.shared_vault_ids) { @($body.shared_vault_ids) } else { @() }
          vitals_stream = @(
            @{ timestamp = $now; bp = "96/62"; hr = 112; spo2 = 93; gcs = "14/15"; note = "Patient boarded 108 ambulance - live T0 stream started automatically to receiving ER."; source = "Ambulance Crew (T0 Boarding)" }
          )
          events = @(
            @{ timestamp = $now; text = "Local 108 ambulance dispatched ($oLabel)." }
            @{ timestamp = $now; text = "Auto-locked $($primary.hospital.short_name) (score $($primary.score), $($primary.eta.eta_band)) - zero user selection required." }
            @{ timestamp = $now; text = "Standby locked: $(if ($backup) { $backup.hospital.short_name } else { 'None' }) on independent corridor." }
          )
          created_at = $now
          updated_at = $now
        }

        $script:Store.cases = @($newCase) + @($script:Store.cases | Select-Object -First 19)
        Add-Audit "dispatch" "CRITICAL_AUTO_ROUTE" "$caseId auto-routed to $($primary.hospital.short_name)"
        Save-Store
        $summary = @($ranked | ForEach-Object { @{ hospital_id = $_.hospital.hospital_id; name = $_.hospital.short_name; tier_label = $_.hospital.tier_label; qualified = $_.qualified; eta_band = $_.eta.eta_band; score = $_.score; icu_available = $_.hospital.beds.icu_available } })
        Send-Json $res 201 @{ case = $newCase; ranked_summary = $summary }
        continue
      }

      if ($path -eq "/api/route/non-critical" -and $method -eq "POST") {
        $body = Read-Body $req
        $code = if ($body.injury_code) { $body.injury_code } else { "simple_fracture_xray" }
        $prof = $script:Store.cost_profiles | Where-Object { $_.injury_code -eq $code } | Select-Object -First 1
        if (-not $prof) { $prof = $script:Store.cost_profiles[0] }
        $maxBudget = if ($null -ne $body.max_budget) { [double]$body.max_budget } else { 100000 }
        $maxRadius = if ($null -ne $body.max_radius_km) { [double]$body.max_radius_km } else { 15 }
        $schemeFilter = if ($body.scheme) { [string]$body.scheme } else { "" }
        $oLat = if ($body.origin_lat) { [double]$body.origin_lat } else { 19.0178 }
        $oLng = if ($body.origin_lng) { [double]$body.origin_lng } else { 72.8478 }

        $opts = @()
        foreach ($h in $script:Store.hospitals) {
          $eta = Get-EtaInfo $oLat $oLng $h
          $tierName = $h.tier
          $costInfo = $prof.tiers.$tierName
          if (-not $costInfo) { $costInfo = $prof.tiers.charitable_mid }
          $caps = @($h.capabilities)
          $reqCaps = @($prof.required_capabilities)
          $missing = @($reqCaps | Where-Object { $_ -notin $caps })
          $qualified = ($missing.Count -eq 0)
          $withinRadius = ($eta.distance_km -le $maxRadius)
          $withinBudget = ([double]$costInfo.min_inr -le $maxBudget)
          $schemeMatch = [string]::IsNullOrEmpty($schemeFilter) -or (@($h.schemes | Where-Object { $_ -like "*$schemeFilter*" }).Count -gt 0)
          if ($qualified -and $withinRadius -and $schemeMatch) {
            $opts += @{
              hospital = $h
              qualified = $qualified
              within_radius = $withinRadius
              within_budget = $withinBudget
              scheme_match = $schemeMatch
              eta = $eta
              cost = @{ min_inr = $costInfo.min_inr; max_inr = $costInfo.max_inr; confidence = $costInfo.confidence; note = $costInfo.note }
            }
          }
        }
        $opts = @($opts | Sort-Object { [double]$_.cost.min_inr }, { [int]$_.eta.eta_min })
        $recTests = if ($prof.recommended_tests) { @($prof.recommended_tests) } else { @() }
        Send-Json $res 200 @{ injury = $prof; recommended_tests = $recTests; disclaimer = "Indicative Mumbai estimates only; final bills depend on diagnostics, room class, and doctor orders."; options = $opts }
        continue
      }

      if ($path -eq "/api/route/non-critical/book" -and $method -eq "POST") {
        $body = Read-Body $req
        $hosp = $script:Store.hospitals | Where-Object { $_.hospital_id -eq $body.hospital_id } | Select-Object -First 1
        if (-not $hosp) { Send-Json $res 404 @{ error = "Selected hospital not found" }; continue }
        $prof = $script:Store.cost_profiles | Where-Object { $_.injury_code -eq $body.injury_code } | Select-Object -First 1
        if (-not $prof) { $prof = $script:Store.cost_profiles[0] }
        $oLat = if ($body.origin_lat) { [double]$body.origin_lat } else { 19.0178 }
        $oLng = if ($body.origin_lng) { [double]$body.origin_lng } else { 72.8478 }
        $oLabel = if ($body.origin_label) { [string]$body.origin_label } else { "Dadar East, Mumbai" }
        $eta = Get-EtaInfo $oLat $oLng $hosp
        $tierName = $hosp.tier
        $costInfo = $prof.tiers.$tierName
        if (-not $costInfo) { $costInfo = $prof.tiers.charitable_mid }
        $caseId = Make-Id "NCB"
        $now = Now-Iso
        $randNum = Get-Random -Minimum 200 -Maximum 999
        $recTests = if ($prof.recommended_tests) { @($prof.recommended_tests) } else { @() }
        $allergiesArr = if ($body.allergies) { @(([string]$body.allergies -split ",") | ForEach-Object { $_.Trim() } | Where-Object { $_ }) } else { @("None reported") }

        $bookedCase = @{
          case_id = $caseId
          ephemeral_token = "tok_" + ([guid]::NewGuid().ToString("N").Substring(0,16))
          token_expires_at = (Get-Date).ToUniversalTime().AddHours(6).ToString("yyyy-MM-ddTHH:mm:ssZ")
          mode = "NON_CRITICAL"
          emergency_type = $prof.injury_code
          emergency_label = $prof.label
          required_capabilities = @($prof.required_capabilities)
          recommended_tests = $recTests
          estimated_cost_band = "Rs $([int]$costInfo.min_inr) - Rs $([int]$costInfo.max_inr)"
          patient_summary = @{
            patient_name = if ($body.patient_name) { [string]$body.patient_name } else { "Registered Patient (Tokenized)" }
            age_bracket = if ($body.age_bracket) { [string]$body.age_bracket } else { "55-65" }
            sex = if ($body.sex) { [string]$body.sex } else { "M" }
            blood_group = if ($body.blood_group) { [string]$body.blood_group } else { "O+" }
            allergies = $allergiesArr
            conditions = @(if ($prof.is_surgery) { "Planned non-critical surgery" } else { "Stable non-critical visit" })
            medications = @("Routine medications")
          }
          origin = @{ lat = $oLat; lng = $oLng; label = $oLabel }
          ambulance_id = "MH-01-AMB-$randNum"
          ambulance_type = if ($body.ambulance_type) { [string]$body.ambulance_type } else { "Standard BLS Ambulance (Non-Critical)" }
          ambulance_status = "BOOKED_EN_ROUTE"
          boarding_stream_active = $true
          primary_hospital = $hosp
          primary_score = 0
          primary_qualified = $true
          primary_missing_capabilities = @()
          primary_eta = $eta
          backup_hospital = $null
          backup_eta = $null
          hospital_acceptance = "PENDING_CONFIRMATION"
          police_request_id = $null
          shared_vault_ids = @()
          vitals_stream = @(
            @{ timestamp = $now; bp = "124/80"; hr = 78; spo2 = 98; gcs = "15/15"; note = "Non-critical ambulance booked ($(if ($body.pickup_time) { $body.pickup_time } else { 'Immediate Pickup' })) - pre-arrival info shared with $($hosp.short_name)."; source = "Patient Booking Portal" }
          )
          events = @(
            @{ timestamp = $now; text = "Non-critical ambulance booked to $($hosp.short_name) ($($eta.eta_band))." }
            @{ timestamp = $now; text = "Estimated budget: Rs $([int]$costInfo.min_inr) - Rs $([int]$costInfo.max_inr)." }
          )
          created_at = $now
          updated_at = $now
        }

        $script:Store.cases = @($bookedCase) + @($script:Store.cases | Select-Object -First 24)
        Add-Audit "patient" "NON_CRITICAL_AMBULANCE_BOOKED" "$caseId -> $($hosp.short_name)"
        Save-Store
        Send-Json $res 201 @{ case = $bookedCase }
        continue
      }

      if ($path -eq "/api/hospitals/search" -and $method -eq "GET") {
        $q = ([string]$req.QueryString["q"]).Trim().ToLower()
        $needScheme = ([string]$req.QueryString["scheme"]).Trim().ToLower()
        $reqRaw = ([string]$req.QueryString["required"]).Trim()
        $reqCaps = if ([string]::IsNullOrEmpty($reqRaw)) { @("basic_er", "xray", "blood_bank", "icu") } else { @($reqRaw -split "," | ForEach-Object { $_.Trim() } | Where-Object { $_ }) }

        $capLabels = @{
          basic_er = "24x7 Basic ER"; xray = "Digital X-Ray"; blood_bank = "Blood Bank"; icu = "ICU Facility";
          cath_lab = "Cath Lab (Cardiac)"; neuro_ct = "Neuro / CT Scan"; level1_trauma = "Level-1 Trauma";
          obstetric_nicu = "Obstetric / NICU"; burn_unit = "Burn Unit"
        }

        $results = @()
        foreach ($h in $script:Store.hospitals) {
          $matchText = [string]::IsNullOrEmpty($q) -or $h.name.ToLower().Contains($q) -or $h.short_name.ToLower().Contains($q) -or $h.area.ToLower().Contains($q) -or $h.ward.ToLower().Contains($q) -or $h.tier_label.ToLower().Contains($q)
          if (-not $matchText) { continue }

          $caps = @($h.capabilities)
          $params = @()
          foreach ($cap in $reqCaps) {
            $lbl = if ($capLabels.ContainsKey($cap)) { $capLabels[$cap] } else { $cap }
            $params += @{ key = $cap; label = $lbl; passed = ($cap -in $caps); detail = "" }
          }
          $ccFree = if ($null -ne $h.beds.cardiology_casualty_available) { [int]$h.beds.cardiology_casualty_available } else { 0 }
          $ccTot = if ($null -ne $h.beds.cardiology_casualty_total) { [int]$h.beds.cardiology_casualty_total } else { 0 }
          $params += @{ key = "cardiology_casualty_bed"; label = "Cardiology Casualty Bed"; passed = ($ccFree -gt 0); detail = "$ccFree / $ccTot free" }
          $params += @{ key = "icu_bed"; label = "ICU Bed Free"; passed = ([int]$h.beds.icu_available -gt 0); detail = "$($h.beds.icu_available) free" }
          $params += @{ key = "er_bed"; label = "ER Bed Free"; passed = ([int]$h.beds.er_available -gt 0); detail = "$($h.beds.er_available) free" }
          $params += @{ key = "live_feed"; label = "Verified Feed"; passed = ($h.data_confidence -ne "fallback"); detail = $h.data_confidence_label }
          if (-not [string]::IsNullOrEmpty($needScheme)) {
            $hasSch = (@($h.schemes | Where-Object { $_.ToLower().Contains($needScheme) }).Count -gt 0)
            $params += @{ key = "scheme"; label = "Accepts $($needScheme.ToUpper())"; passed = $hasSch; detail = "" }
          } else {
            $params += @{ key = "scheme"; label = "Govt / Cashless Scheme"; passed = (@($h.schemes).Count -gt 0); detail = (@($h.schemes) -join ", ") }
          }

          $passedCount = @($params | Where-Object { $_.passed }).Count
          $totalCount = $params.Count
          $pct = [int][Math]::Round(($passedCount * 100.0) / $totalCount)
          $results += @{ hospital = $h; passed_count = $passedCount; total_count = $totalCount; match_pct = $pct; parameters = $params }
        }
        $results = @($results | Sort-Object { -$_.match_pct }, { -$_.passed_count })
        Send-Json $res 200 @{ query = $q; required = $reqCaps; results = $results }
        continue
      }

      if ($path -eq "/api/cases" -and $method -eq "GET") {
        Send-Json $res 200 @{ cases = $script:Store.cases }
        continue
      }

      if ($path -match "^/api/cases/([^/]+)/vitals$" -and $method -eq "POST") {
        $cid = $Matches[1]
        $c = $script:Store.cases | Where-Object { $_.case_id -eq $cid } | Select-Object -First 1
        if (-not $c) { Send-Json $res 404 @{ error = "Case not found" }; continue }
        $body = Read-Body $req
        $entry = @{ timestamp = (Now-Iso); bp = $(if ($body.bp) { $body.bp } else { "104/68" }); hr = $(if ($body.hr) { [int]$body.hr } else { 105 }); spo2 = $(if ($body.spo2) { [int]$body.spo2 } else { 96 }); gcs = $(if ($body.gcs) { $body.gcs } else { "15/15" }); note = $(if ($body.note) { $body.note } else { "En-route update streamed to receiving hospital ER." }); source = $(if ($body.source) { $body.source } else { "Ambulance Telemetry" }) }
        $c.vitals_stream = @($entry) + @($c.vitals_stream)
        $c.events = @(@{ timestamp = $entry.timestamp; text = "Live vitals pushed: BP $($entry.bp), HR $($entry.hr), SpO2 $($entry.spo2)%" }) + @($c.events)
        $c.updated_at = $entry.timestamp
        Save-Store
        Send-Json $res 200 @{ case = $c; vital = $entry }
        continue
      }

      if ($path -match "^/api/cases/([^/]+)/hospital-action$" -and $method -eq "POST") {
        $cid = $Matches[1]
        $c = $script:Store.cases | Where-Object { $_.case_id -eq $cid } | Select-Object -First 1
        if (-not $c) { Send-Json $res 404 @{ error = "Case not found" }; continue }
        $body = Read-Body $req
        $act = if ($body.action) { $body.action } else { "ACCEPT" }
        $targetH = $script:Store.hospitals | Where-Object { $_.hospital_id -eq $c.primary_hospital.hospital_id } | Select-Object -First 1
        $wasAccepted = ($c.hospital_acceptance -eq "ACCEPTED_BED_HELD") -or ($c.hospital_acceptance -eq "TEAM_STAGED")

        if ($act -eq "ACCEPT" -or $act -eq "STAGE_TEAM") {
          $assigned = if ($c.PSObject.Properties["assigned_bed"]) { [string]$c.assigned_bed } else { "" }
          if (-not $wasAccepted -and $targetH) {
            $ccFree = if ($null -ne $targetH.beds.cardiology_casualty_available) { [int]$targetH.beds.cardiology_casualty_available } else { 0 }
            $ccTot = if ($null -ne $targetH.beds.cardiology_casualty_total) { [int]$targetH.beds.cardiology_casualty_total } else { 8 }
            if ($c.emergency_type -eq "cardiac" -and $ccFree -gt 0) {
              $targetH.beds.cardiology_casualty_available = $ccFree - 1
              $bedNo = $ccTot - ($ccFree - 1)
              $assigned = "CC-{0:D2} (Cardiology Casualty)" -f $bedNo
            } elseif ($c.mode -eq "CRITICAL" -and [int]$targetH.beds.icu_available -gt 0) {
              $targetH.beds.icu_available = [int]$targetH.beds.icu_available - 1
              $bedNo = [int]$targetH.beds.icu_total - [int]$targetH.beds.icu_available
              $assigned = "ICU-{0:D2}" -f $bedNo
            } elseif ([int]$targetH.beds.er_available -gt 0) {
              $targetH.beds.er_available = [int]$targetH.beds.er_available - 1
              $bedNo = [int]$targetH.beds.er_total - [int]$targetH.beds.er_available
              $assigned = "ER-{0:D2}" -f $bedNo
            } else {
              $assigned = "ER-Priority Bay"
            }
            $targetH.last_updated = Now-Iso
            $c.primary_hospital = $targetH
          }
          $c | Add-Member -NotePropertyName "assigned_bed" -NotePropertyValue $assigned -Force
          $c.hospital_acceptance = if ($act -eq "ACCEPT") { "ACCEPTED_BED_HELD" } else { "TEAM_STAGED" }
          $cMsg = "Bed $assigned confirmed at $($c.primary_hospital.short_name). You can head towards the hospital now."
          $c | Add-Member -NotePropertyName "confirmation_message" -NotePropertyValue $cMsg -Force
          $msg = "$($c.primary_hospital.short_name) confirmed $assigned. Patient notified to proceed."
        } else {
          $c.hospital_acceptance = "DIVERT_REQUESTED"
          $c | Add-Member -NotePropertyName "confirmation_message" -NotePropertyValue "$($c.primary_hospital.short_name) requested divert due to capacity." -Force
          $msg = "$($c.primary_hospital.short_name) requested DIVERT (capacity loss). Pivot recommended."
        }
        $c.events = @(@{ timestamp = (Now-Iso); text = $msg }) + @($c.events)
        $c.updated_at = Now-Iso
        Add-Audit "hospital_er" "CASE_$act" "$cid @ $($c.primary_hospital.short_name)"
        Save-Store
        Send-Json $res 200 @{ case = $c; hospital = $targetH }
        continue
      }

      if ($path -match "^/api/cases/([^/]+)/pivot$" -and $method -eq "POST") {
        $cid = $Matches[1]
        $c = $script:Store.cases | Where-Object { $_.case_id -eq $cid } | Select-Object -First 1
        if (-not $c -or -not $c.backup_hospital) { Send-Json $res 400 @{ error = "Cannot pivot case" }; continue }
        $body = Read-Body $req
        $oldP = $c.primary_hospital
        $oldEta = $c.primary_eta
        $c.primary_hospital = $c.backup_hospital
        $c.primary_eta = $c.backup_eta
        $c.backup_hospital = $oldP
        $c.backup_eta = $oldEta
        $c.hospital_acceptance = "PENDING_CONFIRMATION"
        $reason = if ($body.reason) { $body.reason } else { "Route spike or ICU capacity loss" }
        $c.events = @(@{ timestamp = (Now-Iso); text = "ONE-TAP PIVOT -> $($c.primary_hospital.short_name). Full clinical packet & encrypted record grant transferred automatically (zero re-triage). Reason: $reason" }) + @($c.events)
        $c.updated_at = Now-Iso
        Add-Audit "dispatch" "PIVOT_TO_BACKUP" "$cid -> $($c.primary_hospital.short_name)"
        Save-Store
        Send-Json $res 200 @{ case = $c }
        continue
      }

      if ($path -match "^/api/cases/([^/]+)/share-vault$" -and $method -eq "POST") {
        $cid = $Matches[1]
        $c = $script:Store.cases | Where-Object { $_.case_id -eq $cid } | Select-Object -First 1
        if (-not $c) { Send-Json $res 404 @{ error = "Case not found" }; continue }
        $body = Read-Body $req
        $ids = if ($body.vault_ids) { @($body.vault_ids) } else { @($script:Store.vault_items | ForEach-Object { $_.id }) }
        $c.shared_vault_ids = $ids
        $c.events = @(@{ timestamp = (Now-Iso); text = "Patient shared $($ids.Count) encrypted medical record(s) with $($c.primary_hospital.short_name) (TTL-limited)." }) + @($c.events)
        Add-Audit "patient" "VAULT_SHARED_EMERGENCY" "$cid shared $($ids.Count) item(s)"
        Save-Store
        Send-Json $res 200 @{ case = $c }
        continue
      }

      if ($path -eq "/api/police/requests" -and $method -eq "GET") {
        $safe = @($script:Store.police_requests | ForEach-Object { Strip-PiiPolice $_ })
        Send-Json $res 200 @{ requests = $safe }
        continue
      }

      if ($path -eq "/api/police/requests" -and $method -eq "POST") {
        $body = Read-Body $req
        $c = if ($body.case_id) { $script:Store.cases | Where-Object { $_.case_id -eq $body.case_id } | Select-Object -First 1 } else { $script:Store.cases | Select-Object -First 1 }
        if (-not $c) { Send-Json $res 400 @{ error = "No active critical case found" }; continue }
        $existing = $script:Store.police_requests | Where-Object { $_.case_id -eq $c.case_id } | Select-Object -First 1
        if ($existing) { Send-Json $res 200 @{ request = (Strip-PiiPolice $existing) }; continue }

        $originArea = ($c.origin.label -split ",")[0]
        $pr = @{
          request_id = Make-Id "POL"
          case_id = $c.case_id
          division = if ($c.primary_hospital.police_division) { $c.primary_hospital.police_division } else { "Mumbai Traffic Control" }
          origin_lat = $c.origin.lat
          origin_lng = $c.origin.lng
          origin_label = $c.origin.label
          hospital_id = $c.primary_hospital.hospital_id
          hospital_name = $c.primary_hospital.short_name
          hospital_lat = $c.primary_hospital.lat
          hospital_lng = $c.primary_hospital.lng
          urgency = "CRITICAL_RED"
          eta_band = $c.primary_eta.eta_band
          status = "REQUESTED"
          junctions = @(
            @{ id = "J-1"; name = "$originArea Main Junction"; status = "pending" }
            @{ id = "J-2"; name = $(if ($c.primary_hospital.corridor -like "*western*") { "Mahim Causeway / Bandra Reclamation" } else { "Sion Circle / Hindmata Flyover" }); status = "pending" }
            @{ id = "J-3"; name = "$($c.primary_hospital.area) Hospital Approach Signal"; status = "pending" }
          )
          notes = if ($body.notes) { $body.notes } else { "Life-critical ambulance requesting green corridor hold on choked junctions." }
          created_at = Now-Iso
          updated_at = Now-Iso
        }
        $script:Store.police_requests = @($pr) + @($script:Store.police_requests)
        $c.police_request_id = $pr.request_id
        $c.events = @(@{ timestamp = (Now-Iso); text = "Green Corridor requested from $($pr.division) ($($pr.request_id)). Zero patient PII shared." }) + @($c.events)
        Add-Audit "dispatch" "POLICE_GREEN_CORRIDOR_REQ" "$($pr.request_id) -> $($pr.division)"
        Save-Store
        Send-Json $res 201 @{ request = (Strip-PiiPolice $pr) }
        continue
      }

      if ($path -match "^/api/police/requests/([^/]+)/action$" -and $method -eq "POST") {
        $rid = $Matches[1]
        $pr = $script:Store.police_requests | Where-Object { $_.request_id -eq $rid } | Select-Object -First 1
        if (-not $pr) { Send-Json $res 404 @{ error = "Police request not found" }; continue }
        $body = Read-Body $req
        $act = if ($body.action) { $body.action } else { "ACCEPT" }
        if ($act -eq "ACCEPT") { $pr.status = "ACCEPTED_CLEARING" }
        elseif ($act -eq "CLEAR_JUNCTION" -and $body.junction_id) {
          foreach ($j in $pr.junctions) { if ($j.id -eq $body.junction_id) { $j.status = "cleared" } }
          $pending = @($pr.junctions | Where-Object { $_.status -ne "cleared" })
          if ($pending.Count -eq 0) { $pr.status = "CORRIDOR_CLEARED" }
        }
        elseif ($act -eq "ESCORT") { $pr.status = "ESCORT_DISPATCHED" }
        elseif ($act -eq "DENY") { $pr.status = "DENIED" }
        $pr.updated_at = Now-Iso
        $c = $script:Store.cases | Where-Object { $_.case_id -eq $pr.case_id } | Select-Object -First 1
        if ($c) {
          $c.events = @(@{ timestamp = (Now-Iso); text = "Police Update ($($pr.division)): $($pr.status)" }) + @($c.events)
        }
        Add-Audit "police" "CORRIDOR_$act" "$rid ($($pr.status))"
        Save-Store
        Send-Json $res 200 @{ request = (Strip-PiiPolice $pr) }
        continue
      }

      if ($path -eq "/api/vault" -and $method -eq "GET") {
        Send-Json $res 200 @{ items = $script:Store.vault_items; encryption_note = "Server stores ONLY AES-256-GCM ciphertext, IV, and PBKDF2 salt." }
        continue
      }

      if ($path -eq "/api/vault/breach-dump" -and $method -eq "GET") {
        $rawList = @($script:Store.vault_items | ForEach-Object {
          $prev = if ($_.ciphertext_b64 -and $_.ciphertext_b64.Length -gt 96) { $_.ciphertext_b64.Substring(0,96) + "..." } else { $_.ciphertext_b64 }
          @{ id = $_.id; created_at = $_.created_at; cipher = $_.cipher; iv_b64 = $_.iv_b64; salt_b64 = $_.salt_b64; ciphertext_b64_preview = $prev; plaintext_exposed = $false }
        })
        Send-Json $res 200 @{ simulated_breach_warning = "THIS IS WHAT AN ATTACKER SEES IF THE DATABASE IS LEAKED:"; raw_server_records = $rawList }
        continue
      }

      if ($path -eq "/api/vault" -and $method -eq "POST") {
        $body = Read-Body $req
        if (-not $body.ciphertext_b64 -or -not $body.iv_b64 -or -not $body.salt_b64) {
          Send-Json $res 400 @{ error = "Rejected: Only client-side encrypted payloads accepted." }; continue
        }
        $item = @{
          id = Make-Id "VLT"
          cipher = $(if ($body.cipher) { $body.cipher } else { "AES-256-GCM" })
          kdf = $(if ($body.kdf) { $body.kdf } else { "PBKDF2-SHA256-120000" })
          doc_type = $(if ($body.doc_type) { $body.doc_type } else { "prescription" })
          record_date = $(if ($body.record_date) { $body.record_date } else { (Get-Date).ToString("yyyy-MM-dd") })
          mime_type = $(if ($body.mime_type) { $body.mime_type } else { "application/json" })
          ciphertext_b64 = $body.ciphertext_b64
          iv_b64 = $body.iv_b64
          salt_b64 = $body.salt_b64
          created_at = Now-Iso
        }
        $script:Store.vault_items = @($item) + @($script:Store.vault_items)
        Add-Audit "patient" "VAULT_ENCRYPTED_UPLOAD" "Stored $($item.id) ($($item.cipher) ciphertext)"
        Save-Store
        Send-Json $res 201 @{ item = $item }
        continue
      }

      if ($path -match "^/api/vault/([^/]+)$" -and $method -eq "DELETE") {
        $vid = $Matches[1]
        $script:Store.vault_items = @($script:Store.vault_items | Where-Object { $_.id -ne $vid })
        Add-Audit "patient" "VAULT_DELETE" "Deleted encrypted record $vid"
        Save-Store
        Send-Json $res 200 @{ ok = $true }
        continue
      }

      if ($path -eq "/api/chat" -and $method -eq "POST") {
        $body = Read-Body $req
        $msg = ([string]$body.message).ToLower()
        if ($msg -match "test|blood test|scan|x-?ray|xray|mri|\bct\b|ecg|checkup|surgery|operation|pre-?op|pre-?surgery|lab") {
          if ($msg -match "surgery|operation|pre-?op|leg|knee|bone|hip|ortho|fracture|joint") {
            Send-Json $res 200 @{
              reply = "Common pre-surgery tests (especially before leg/bone/orthopedic surgery):`n• CBC (blood count & hemoglobin)`n• Blood Group & Cross-Match`n• Coagulation (PT/INR, BT/CT - clotting check)`n• Blood Sugar (Fasting / RBS & HbA1c)`n• Kidney & Liver Function (RFT / LFT, Creatinine)`n• Viral Markers (HIV, HBsAg, Anti-HCV)`n• ECG & Chest X-Ray (anesthesia fitness)`n• Leg X-Ray / CT / Venous Doppler (as advised)`n`nTip: Save your reports in the YELLOW Encrypted Gallery. Always confirm the exact list with your surgeon & anesthetist."
              suggested_action = "VAULT"
            }
          } elseif ($msg -match "heart|cardiac|ecg|echo|bp|chest") {
            Send-Json $res 200 @{
              reply = "Common heart & chest check tests:`n• ECG (heart rhythm check)`n• Troponin-I / T (if active chest discomfort)`n• 2D Echo (heart pumping function)`n• Lipid Profile & HbA1c`n• Chest X-Ray`n`nIf you have severe chest pain right now, tap RED 'CRITICAL' immediately."
              suggested_action = $null
            }
          } elseif ($msg -match "fever|dengue|malaria|infection|urine|cough") {
            Send-Json $res 200 @{
              reply = "Common fever & infection tests:`n• CBC (platelets & white cells)`n• Dengue NS1 / IgM & Malaria Antigen`n• CRP / ESR (infection marker)`n• Urine Routine & Culture`n• Chest X-Ray (if persistent cough)`n`nConfirm exact tests with your doctor."
              suggested_action = "NON_CRITICAL"
            }
          } elseif ($msg -match "sugar|diabetes|thyroid|senior|checkup|weakness") {
            Send-Json $res 200 @{
              reply = "Recommended senior / routine checkup tests:`n• Fasting & Post-Meal Blood Sugar + HbA1c`n• Lipid Profile (cholesterol)`n• Kidney (Creatinine) & Liver Function (LFT)`n• CBC & Thyroid (TSH)`n• ECG & BP check`n• Vitamin D & B12`n`nStore your results safely in the YELLOW Encrypted Gallery."
              suggested_action = "VAULT"
            }
          } else {
            Send-Json $res 200 @{
              reply = "I can list common medical tests for:`n• Pre-surgery / leg or bone operation`n• Heart / BP / chest check`n• Fever / dengue / infection`n• Diabetes & senior routine checkups`n`nTry asking: 'Which tests before leg surgery?' (Always confirm with your doctor.)"
              suggested_action = "VAULT"
            }
          }
        } elseif ($msg -match "chest|heart|attack|stroke|unconscious|bleeding|accident|breath|emergency|ambulance|critical") {
          Send-Json $res 200 @{ reply = "This sounds like it could be CRITICAL. Please tap the big RED 'CRITICAL' button on the home screen right away. The app will immediately call 108 ambulance and route you to the best hospital without making you choose."; suggested_action = "CRITICAL" }
        } elseif ($msg -match "pm-jay|pmjay|mjpjay|ayushman|scheme|free|government|bmc|insurance|cashless") {
          $names = ($script:Store.hospitals | Where-Object { (@($_.schemes) -join " ") -match "MJPJAY|PM-JAY|BMC" } | ForEach-Object { "$($_.short_name) ($($_.area))" }) -join ", "
          Send-Json $res 200 @{ reply = "Hospitals accepting MJPJAY / PM-JAY / BMC schemes: $names. Open 'NON-CRITICAL' to compare expected expenses."; suggested_action = "NON_CRITICAL" }
        } elseif ($msg -match "cost|price|bill|budget|expense|cheap|afford|money|rupee") {
          Send-Json $res 200 @{ reply = "Indicative Mumbai ranges: Public/BMC Rs 0-2,500 | Charitable Trust Rs 1,500-22,000 | Corporate Rs 4,000-45,000+. Tap 'NON-CRITICAL' to filter by your budget."; suggested_action = "NON_CRITICAL" }
        } elseif ($msg -match "vault|gallery|record|report|encrypt|hack|breach|password|safe|privacy") {
          Send-Json $res 200 @{ reply = "Your Medical History Gallery (highlighted YELLOW box) uses client-side AES-256-GCM encryption. Even if the server is breached, attackers only see unreadable ciphertext."; suggested_action = "VAULT" }
        } elseif ($msg -match "police|traffic|green corridor|signal|jam|flood|rain") {
          Send-Json $res 200 @{ reply = "During a Critical emergency, you can request a Mumbai Police Green Corridor with one tap. Police see ONLY the route and choked junctions—never your name or medical records."; suggested_action = $null }
        } else {
          Send-Json $res 200 @{ reply = "Namaste! I am your Health Helper. Ask me about emergencies, MJPJAY/PM-JAY schemes, expected hospital expenses, live bed status, or your encrypted Medical History Gallery."; suggested_action = $null }
        }
        continue
      }

      if ($path -eq "/api/simulate/event" -and $method -eq "POST") {
        $body = Read-Body $req
        $ev = $body.event
        if ($ev -eq "hindmata_flood") { $script:Store.simulation.hindmata_flood = -not $script:Store.simulation.hindmata_flood }
        elseif ($ev -eq "weh_jam") { $script:Store.simulation.weh_jam = -not $script:Store.simulation.weh_jam }
        elseif ($ev -eq "jvlr_jam") { $script:Store.simulation.jvlr_jam = -not $script:Store.simulation.jvlr_jam }
        elseif ($ev -eq "icu_full_primary" -and $script:Store.cases.Count -gt 0) {
          $c = $script:Store.cases[0]
          $h = $script:Store.hospitals | Where-Object { $_.hospital_id -eq $c.primary_hospital.hospital_id } | Select-Object -First 1
          if ($h) { $h.beds.icu_available = 0; $h.beds.er_available = 0; $h.last_updated = Now-Iso }
          $c.primary_hospital.beds.icu_available = 0
          $c.hospital_acceptance = "DIVERT_REQUESTED"
          $c.events = @(@{ timestamp = (Now-Iso); text = "SIMULATION ALERT: Last ICU bed taken at $($c.primary_hospital.short_name)! One-tap Pivot recommended." }) + @($c.events)
        }
        elseif ($ev -eq "reset") { $script:Store = New-InitialStore }
        Add-Audit "simulation" "SIM_EVENT" "Event triggered: $ev"
        Save-Store
        Send-Json $res 200 @{ simulation = $script:Store.simulation; hospitals = $script:Store.hospitals; cases = $script:Store.cases }
        continue
      }

      if ($path -eq "/api/audit" -and $method -eq "GET") {
        Send-Json $res 200 @{ audit_log = $script:Store.audit_log }
        continue
      }

      # Static frontend files
      $rel = if ($path -eq "/") { "index.html" } else { $path.TrimStart("/").Replace("/", "\") }
      $full = Join-Path $FrontendDir $rel
      if ((Test-Path $full) -and -not (Get-Item $full).PSIsContainer) {
        $ext = [System.IO.Path]::GetExtension($full)
        $res.ContentType = Get-MimeType $ext
        $bytes = [System.IO.File]::ReadAllBytes($full)
        $res.ContentLength64 = $bytes.Length
        $res.OutputStream.Write($bytes, 0, $bytes.Length)
        $res.OutputStream.Close()
      } else {
        Send-Json $res 404 @{ error = "Not found" }
      }
    } catch {
      try { Send-Json $res 500 @{ error = $_.Exception.Message } } catch {}
    }
  }
} finally {
  $listener.Stop()
}
