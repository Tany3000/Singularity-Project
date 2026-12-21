# Emergency Routing Blueprint (Mumbai)

A readiness-aware, acuity-gated ambulance routing and pre-arrival coordination system for Mumbai. Replaces blind "nearest-hospital" distance routing with outcome-optimized routing based on live hospital readiness, traffic/monsoon flooding, real-time ER handoffs, police green-corridor coordination, and cost transparency for non-critical cases.

---

## Target Users
1. **Ambulance Crews & Dispatchers** (108 network, BMC, private operators)
2. **Receiving Hospital ER / Specialty Teams** (BMC/public, charitable trust, mid-tier private, corporate tertiary)
3. **Traffic Police / Civic Authorities** (Mumbai Police traffic divisions for green corridors & junction holds; BMC audit logs)
4. **Patients & Families** (read-only ETA/status tracking & budget picker for non-critical cases)

---

## Core Features

### 1. Readiness-Aware Hospital Scoring & Classification
- **Hospital Classification Engine:** Classifies every hospital by tier (`Public/BMC`, `Charitable Trust / Mid-Tier Private`, `Corporate / Tertiary Private`) **and** verified clinical capability tags (`Cath Lab / Cardiology`, `Neurosurgery / CT`, `Level-1 Trauma / Blood Bank`, `Obstetric / NICU`, `Burn Unit`, `Basic ER / Diagnostics`).
- **Required-Capability Gate:** Before ranking, the system checks whether the hospital **qualifies for the patient's required classification**. Hospitals that do not meet the required clinical classification are hard-gated out of critical (Red) routing.
- **3-Tier Live Readiness Feeds:**
  1. *High (Live API / EHR):* Bed, ventilator, blood, on-call specialist telemetry with timestamp & TTL.
  2. *Medium (Semi-Live / Push):* Charge-nurse/dispatch quick pings (15–30 min) with staleness decay.
  3. *Low / Fallback (Static + Heuristic):* Historical diversion logs & shift rosters, flagged as *unverified*.
- **Scoring Weights:** Combines readiness, expected time-to-definitive-care (transport + door-to-treatment buffer), transfer-risk penalty, and corridor fairness.

### 2. Dual-Locked Routing (Hospital A + B Failover)
- **Primary Lock (Hospital A + Route A):** Best combination of verified classification, live readiness, and lowest traffic/flood-adjusted ETA.
- **Hot Standby (Hospital B + Route B):** Pre-cleared backup hospital on a **non-overlapping corridor**.
- **One-Tap Pivot:** En-route spikes (WEH/JVLR gridlock, Hindmata waterlogging) or bed loss trigger a pivot to Hospital B via Route B, carrying the entire live patient packet and medical records over automatically (zero re-triage).

### 3. Traffic, Monsoon & Police Green-Corridor Coordination
- **Multi-layer ETA:** Live routing APIs + historical time-of-day profiles + flood/waterlogging overlays (e.g., Hindmata, Kurla) with uncertainty bands (e.g., `18–34 min`).
- **Police Department Interaction (Green Corridor):**
  - When a case is **critical (Red)** or ETA spikes past a threshold, the dispatcher/crew can trigger a **one-tap Green Corridor Request** to the respective **Mumbai Police traffic division / jurisdiction** along the locked route.
  - Shares only minimum-necessary tactical data: route polyline, live ambulance GPS/ETA, urgency level, and the specific choked junctions needing holds/clearance (no patient PII or raw medical notes).
  - Police console supports **Accept / Clear Junction / Dispatch Escort / Deny** actions with real-time status reflected back on the ambulance console and ETA recalculation.
  - Logs all requests and clearance times for BMC/police post-incident audits.

### 4. Opening Screen: 2-Option Critical vs. Non-Critical Flow
- **On App Open:** Users immediately see **2 large, high-contrast options** (zero clutter, senior-friendly):
  1. **`CRITICAL` (Emergency):**
     - Immediately places a call/dispatch alert to the **local ambulance** (108 / nearest operator) with zero extra prompts.
     - **Does NOT ask the user to choose a hospital.** Automatically selects and shares the route to the hospital that matches **all or most of the required criteria** (hospital classification, live bed/ICU/specialist readiness, and traffic/flood-adjusted ETA), keeping Hospital B on silent standby.
     - Automatically begins **live boarding-to-door sharing** with the receiving hospital and surfaces the one-tap **Police Green-Corridor** request if needed.
  2. **`NON-CRITICAL` (Budget & Expenses):**
     - Opens a single, clear **Expected Expenses Comparison** interface listing neighboring qualified hospitals within the selected parameter/radius.
     - Displays indicative bill bands (`₹` Public/BMC, `₹₹` Charitable/Mid-tier, `₹₹₹` Corporate/Tertiary), scheme eligibility (MJPJAY / Ayushman Bharat PM-JAY / cashless TPAs), and ETA so the family can confidently pick the hospital that fits their budget.

### 5. Previous Medical Records & Reports
- **Patient Medical History Packet:** Links prior medical records, allergies, chronic conditions, current medications, blood group, recent lab/imaging reports, and past discharge summaries (e.g., via ABHA / health ID lookup, uploaded PDF/image scan, or quick crew/family entry).
- **Structured Summary + Raw Attachments:** Extracts critical red flags (e.g., *penicillin allergy*, *on blood thinners*, *prior stent*) to the top of the ER card while keeping full historical reports attached for doctors.
- **Privacy & Consent:** Accessed via ephemeral, TTL-limited case tokens tied to the active emergency; automatically revoked/archived after handover.

### 6. Live Patient Info Sharing from Ambulance Boarding
- **Continuous Boarding-to-Door Stream:** The moment the patient boards the ambulance, a live session opens with the locked receiving hospital (Hospital A)—no waiting until 5 minutes out.
- **What Streams Immediately:**
  - T0 snapshot: Triage level, chief complaint, age/sex bracket, airway/isolation flags, initial vitals/GCS, and attached prior medical records.
  - Continuous updates: Live GPS/ETA, periodic vital trends (every 3–5 min or live telemetry), medications/interventions given en route, and instant event-driven alerts (deterioration, CPR/airway escalation, pivot to Hospital B).
- **Automatic Failover Transfer:** On a Hospital B pivot, the live stream and full historical record packet immediately re-bind to Hospital B.

---

## Suggested Differentiation Twists (Optional)
1. **Reverse Dispatch:** 60s anonymized ping to nearest qualified hospitals; hospitals compete to hit *ACCEPT & STAGE TEAM*.
2. **Golden-Hour Relay:** Mid-route BLS-to-ALS handoff + targeted signal waves for the final 2–3 choked junctions.
3. **Door-to-Doctor Accountability Timer:** Handover clock starts on acceptance; unjustified gate rejections penalize reliability score.
4. **Voice-Only Zero-Screen Mode:** 5-second paramedic voice input to classify, lock route, and populate the live ER card hands-free.

---

## Additional User-Facing Features

### 7. Senior-Citizen-Friendly Interface
- **Color Contrast & Visual Theme (Locked Sober Palette):**
  - **Canvas Background:** Warm linen/sand (`#EFE8DE`) with crisp white elevated cards (`#FFFFFF`) and dark charcoal body text (`#1F2937`).
  - **Header & Navigation:** Deep Slate Navy (`#1E3A5F` / `#152A45`) for a calm, trustworthy medical tone.
  - **Critical / Emergency Accent:** Restrained Emergency Red (`#B91C1C` / `#DC2626`) reserved strictly for critical dispatch and alert actions.
  - **Medical History Gallery Box — Highlighted Yellow:** Warm high-contrast yellow (`#FEF9C3` → `#FEF08A`, button `#FACC15`) with an amber border (`#A16207`) and dark brown/charcoal text (`#451A03`) so senior citizens immediately spot their encrypted records.
  - **Confirmed / Safe State:** Soft green (`#DCFCE7` / `#166534`).
- **High-Contrast, Accessible Design:** Large readable typography (18px+ body, clear headings), generous spacing, and high-contrast color tokens (never color-only indicators—always pair icons + text labels like `CRITICAL` / `MODERATE` / `MINOR`).
- **Large Touch Targets:** Minimum `52px × 52px` buttons with simple, jargon-free 1-tap actions (e.g., **"Call Ambulance Now"**, **"My Medical Reports"**, **"Ask Helper"**).
- **Low Cognitive Load:** Step-by-step guided screens instead of dense dashboards for patients/families, with optional **voice-to-text / read-aloud** support and multilingual readiness (English / Hindi / Marathi).

### 8. AI Helper Chatbot
- **Guided Support:** Answers plain-language questions from patients, seniors, and families—e.g., *"Which hospital near me accepts PM-JAY?"*, *"How much might a fracture cost?"*, *"Where is the ambulance right now?"*, or *"What should I do while waiting?"*
- **Triage Assistance:** Helps users pick the right urgency (`Red` / `Yellow` / `Green`) and reminds them to hit the **1-Tap Emergency Dispatch** immediately for critical symptoms.
- **Privacy-Aware:** Never exposes raw PII or unencrypted medical files in chat logs.

### 9. Encrypted Medical History Gallery
- **Visual Vault for Records:** Stores photos/PDFs of prescriptions, lab reports, X-rays/scans, ECGs, and discharge summaries in a clean, senior-friendly card gallery grouped by date and type.
- **Zero-Knowledge / Client-Side Encryption (Breach Protection):**
  - Files are encrypted **on the user's device before upload** using **AES-256-GCM** (via the Web Crypto API in the browser) with a key derived from the user's passphrase/recovery key (`PBKDF2`).
  - Only **encrypted ciphertext + IV** is stored on the server/database—if the database is breached, attackers get unreadable blobs and **cannot view client medical data**.
  - During an active emergency, the patient/family grants a **time-limited (TTL), revocable sharing key** bundled with the ephemeral case token so only the locked receiving hospital ER team can decrypt and view the needed records.

---

## Real vs. Simulated Data Disclosure
| Data Layer | Source | Status |
| :--- | :--- | :--- |
| **Hospital locations, names, wards & tiers** | BMC / MCGM open-data portal + OpenStreetMap (OSM) | **Real** |
| **Road network & base routing** | OpenStreetMap + OSRM (or GraphHopper) | **Real** |
| **Hospital classification & capability tags** | Mapped from BMC/public profiles + demo flags | **Hybrid** |
| **Live beds, ICU, ventilators, blood & specialists** | Simulated REST/WebSocket feed (documented JSON schema) | **Simulated** |
| **Traffic surges & monsoon waterlogging zones** | Simulated corridor overlays (WEH, JVLR, Hindmata) | **Simulated** |
| **Police green-corridor actions** | Simulated Police Console interaction | **Simulated** |
| **Medical history gallery & boarding-to-door vitals** | Synthetic patient profiles (encrypted client-side) | **Simulated** |

---

## MVP Screens
1. **Dispatch & Crew Console:** 1-tap Red/Yellow/Green triage, required capability tags, flood toggle, Mode A (Hospital A/B + Green Corridor button) & Mode B (budget picker), live boarding stream indicator.
2. **Hospital Readiness & ER Live Board:** Classification badge, live/stale/fallback status, **live incoming patient feed from boarding** (vitals, interventions, decrypted prior reports, red-flag allergies), countdown ETA.
3. **Police Traffic Coordination View:** Incoming green-corridor requests scoped by jurisdiction, route map with choked junction markers, live ambulance dot, and `Accept / Clear Junction / Update` controls (zero patient PII).
4. **Senior-Friendly Patient & Family Portal:** Large 1-tap emergency button, read-only ETA & hospital tracker (updates on Hospital B pivot), **AI Helper Chatbot**, and **Encrypted Medical History Gallery** (with real Web Crypto AES-256-GCM encrypt/decrypt demo).
5. **Simulation Engine Controls:** Trigger JVLR/WEH jams, Hindmata flooding, police junction clearance, or last-minute ICU loss during the demo.

---

## Privacy & Security
- **Ephemeral Case Tokens:** Decouple PII from routing/traffic telemetry until registration.
- **Role-Based Access:** Police see route/junctions only; families see ETA/status only; receiving ER teams see full live vitals + prior medical records only while the case is active.
- **Auditability:** Encrypted in transit/at rest, TTL/auto-redaction on shared links, immutable access logs.
