# Mumbai Golden-Hour Emergency Routing App

A senior-citizen-friendly, full-stack hackathon prototype for **readiness-aware ambulance routing, pre-arrival hospital coordination, Mumbai Police green corridors, budget-aware non-critical care, AI helper chatbot, and zero-knowledge encrypted medical history storage**.

## Quick Start (Zero Install!)

Double-click **`start.bat`** (Windows), or run one of these from `d:\Hackathon`:

### Option A — Node.js (>=18, zero npm dependencies)
```powershell
node backend\server.js
```
Then open **http://localhost:3000**

### Option B — Built-in Windows PowerShell (No Node.js needed)
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "backend\server.ps1" -Port 3000
```
Then open **http://localhost:3000**

---

## Key Features Built
1. **Opening 2-Option Screen (Senior-Friendly, Red & White High Contrast)**
   - **`CRITICAL`:** Immediately calls/dispatches a local 108 ambulance and **auto-routes** to the best-matching hospital (classification, live bed/ICU readiness, specialist on call, ETA)—**without asking the user to pick a hospital**. Keeps a backup hospital (Hospital B) on an independent corridor with **One-Tap Pivot**.
   - **`NON-CRITICAL`:** Opens a single **Expected Expenses Comparison** screen showing neighboring qualified hospitals within your chosen injury type, budget, radius, and scheme (`MJPJAY` / `PM-JAY` / `Cashless TPA`).
2. **Highlighted YELLOW Encrypted Medical History Gallery**
   - Visually highlighted in warm yellow (`#FEF08A` / `#FACC15`) with a thick border so seniors immediately spot it.
   - Uses real browser **Web Crypto API (`PBKDF2-SHA256` 120,000 iterations + `AES-256-GCM`)** client-side encryption.
   - The server stores **only unreadable ciphertext, IV, and random salt**. Use the **Breach Test** button to prove hackers cannot read client data even if the database is leaked.
3. **Live Boarding-to-Door Sharing on Hospital ER End**
   - Streams vitals, allergies, conditions, medications, and shared encrypted medical records to the receiving Hospital ER from the moment the patient boards the ambulance.
   - Includes **Accept & Hold Bed** and **Divert (Full)** actions.
4. **Mumbai Police Green-Corridor Coordination**
   - One-tap request scoped by Mumbai Police traffic division.
   - Shares **zero patient PII**—only route, live coordinates/ETA, urgency, and choked junction holds (`Accept`, `Clear Junction`, `Dispatch Escort`, `Deny`).
5. **AI Helper Chatbot + Read-Aloud**
   - Plain-language floating helper answering questions about emergencies, PM-JAY/MJPJAY schemes, indicative costs, live beds, police green corridors, and encrypted storage.
6. **Simulation Engine & Audit Log**
   - Trigger Hindmata flooding, WEH peak jams, JVLR gridlock, or sudden ICU loss at Hospital A during the hackathon demo.

---

## Backend API Endpoints
| Method | Endpoint | Purpose |
| :--- | :--- | :--- |
| `GET` | `/api/health` | Service status + Real vs. Simulated disclosure |
| `GET` | `/api/hospitals` | Mumbai hospitals with classification, capabilities & simulated live beds |
| `PATCH` | `/api/hospitals/:id/beds` | Update ICU/ER/ventilator availability (Hospital ER Board) |
| `GET` | `/api/cost-profiles` | Documented injury cost bands & emergency requirement profiles |
| `POST` | `/api/route/critical` | Auto-select Hospital A + Hospital B failover, dispatch 108 & start boarding stream |
| `POST` | `/api/route/non-critical` | Budget-sorted neighboring hospital expense comparison |
| `GET` | `/api/cases` | Active emergency cases |
| `POST` | `/api/cases/:id/vitals` | Stream live vitals/interventions from ambulance to Hospital ER |
| `POST` | `/api/cases/:id/hospital-action` | Hospital ER `ACCEPT` (hold bed) or `DIVERT` |
| `POST` | `/api/cases/:id/pivot` | One-tap failover to Hospital B (zero re-triage) |
| `POST` | `/api/cases/:id/share-vault` | Grant TTL-limited emergency share of encrypted vault records |
| `GET/POST` | `/api/police/requests` | Police green-corridor requests (strictly **zero patient PII**) |
| `POST` | `/api/police/requests/:id/action` | `ACCEPT`, `CLEAR_JUNCTION`, `ESCORT`, `DENY` |
| `GET/POST/DELETE` | `/api/vault` | Zero-knowledge encrypted medical gallery store (ciphertext only) |
| `GET` | `/api/vault/breach-dump` | Demo endpoint proving no plaintext exists on the server |
| `POST` | `/api/chat` | Health Helper chatbot |
| `POST` | `/api/simulate/event` | Toggle floods/jams, trigger ICU full, or reset |
| `GET` | `/api/audit` | Immutable audit log |
| `GET` | `/api/stream` | Server-Sent Events stream (Node.js server; polling fallback in PowerShell) |

---

## Real vs. Simulated Data Disclosure
- **REAL:** BMC/MCGM hospital names, wards & coordinates (OpenStreetMap), OpenStreetMap tiles, OSRM road routing (with offline corridor fallback), and real client-side `AES-256-GCM` encryption.
- **SIMULATED:** Live ICU/ER/ventilator counts, specialist availability, traffic/monsoon flood overlays, police green-corridor actions, and synthetic patient vitals/records.

## Project Structure
```text
d:\Hackathon\
├── start.bat                 # One-click Windows launcher (Node.js or PowerShell fallback)
├── PROJECT_BLUEPRINT.md      # Full design blueprint
├── README.md
├── backend\
│   ├── package.json
│   ├── server.js             # Zero-dependency Node.js backend + SSE
│   ├── server.ps1            # Zero-install Windows PowerShell fallback backend
│   └── data\
│       ├── hospitals.json    # 8 Mumbai hospitals (real OSM/BMC coords + simulated beds)
│       └── cost_profiles.json# Non-critical injury expense bands
└── frontend\
    ├── index.html            # Senior-friendly Red/White + Highlighted Yellow Vault UI
    ├── styles.css
    ├── crypto.js             # Client-side AES-256-GCM + PBKDF2 Web Crypto engine
    └── app.js                # Maps, OSRM routing, live stream, chatbot & role views
```
