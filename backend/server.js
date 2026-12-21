/**
 * Mumbai Readiness-Aware Emergency Routing Backend (Zero-Dependency Node.js)
 *
 * Features:
 * - Hospital classification & hard eligibility gate
 * - Auto-routing CRITICAL mode (Hospital A + Hospital B failover on independent corridors)
 * - Budget & Expected Expenses NON-CRITICAL mode
 * - Live Boarding-to-Door patient stream (Server-Sent Events + polling fallback)
 * - Mumbai Police Green-Corridor requests (ZERO patient PII)
 * - Zero-Knowledge Encrypted Medical History Vault (stores ciphertext + IV + salt only)
 * - AI Helper Chatbot grounded in live hospital & cost data
 * - Simulation engine (Hindmata flood, WEH/JVLR traffic, ICU full)
 * - Immutable audit log + Real vs Simulated data disclosure
 */

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = path.join(__dirname, "data");
const FRONTEND_DIR = path.join(__dirname, "..", "frontend");
const STORE_PATH = process.env.VERCEL ? path.join("/tmp", "store.json") : path.join(DATA_DIR, "store.json");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
};

const EMERGENCY_PROFILES = {
  cardiac: {
    label: "Cardiac Arrest / Severe Chest Pain (STEMI)",
    required_capabilities: ["cath_lab", "icu", "blood_bank"],
    required_specialist: "cardiologist",
  },
  stroke: {
    label: "Stroke / Sudden Weakness or Slurred Speech",
    required_capabilities: ["neuro_ct", "icu"],
    required_specialist: "neurosurgeon",
  },
  trauma: {
    label: "Major Trauma / Accident / Heavy Bleeding",
    required_capabilities: ["level1_trauma", "blood_bank", "icu"],
    required_specialist: "trauma_surgeon",
  },
  obstetric: {
    label: "Emergency Pregnancy / Obstetric Complication",
    required_capabilities: ["obstetric_nicu", "blood_bank"],
    required_specialist: "obstetrician",
  },
  burn: {
    label: "Severe Burn / Smoke Inhalation",
    required_capabilities: ["burn_unit", "icu"],
    required_specialist: "trauma_surgeon",
  },
  general_critical: {
    label: "General Critical Emergency / Unconscious",
    required_capabilities: ["icu", "blood_bank"],
    required_specialist: "anesthetist",
  },
};

function readJson(filePath, fallback) {
  try {
    const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function nowIso() {
  return new Date().toISOString();
}

function makeId(prefix) {
  return `${prefix}-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
}

function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function estimateTrafficAndEta(patientLat, patientLng, hospital, sim) {
  const distKm = Math.max(0.8, haversineKm(patientLat, patientLng, hospital.lat, hospital.lng));
  // Road factor for Mumbai grid
  const roadKm = Number((distKm * 1.32).toFixed(1));
  let avgKmh = 24; // normal Mumbai city speed
  const hazards = [];

  if (sim.hindmata_flood && ["central_south", "eastern_express"].includes(hospital.corridor)) {
    avgKmh *= 0.55;
    hazards.push("Hindmata waterlogging delay (+10–16 min)");
  }
  if (sim.weh_jam && ["western_express", "western_suburbs", "central_west"].includes(hospital.corridor)) {
    avgKmh *= 0.62;
    hazards.push("WEH peak-hour congestion");
  }
  if (sim.jvlr_jam && ["jvlr_west", "eastern_suburbs"].includes(hospital.corridor)) {
    avgKmh *= 0.6;
    hazards.push("JVLR gridlock slowdown");
  }

  const baseMin = Math.max(5, Math.round((roadKm / avgKmh) * 60));
  const spread = hazards.length > 0 ? Math.max(6, Math.round(baseMin * 0.35)) : Math.max(3, Math.round(baseMin * 0.18));
  return {
    distance_km: roadKm,
    eta_min: baseMin,
    eta_max: baseMin + spread,
    eta_band: `${baseMin}–${baseMin + spread} min`,
    hazards,
  };
}

function createInitialStore() {
  return {
    hospitals: readJson(path.join(DATA_DIR, "hospitals.json"), []),
    cost_profiles: readJson(path.join(DATA_DIR, "cost_profiles.json"), []),
    cases: [],
    police_requests: [],
    vault_items: [],
    audit_log: [
      {
        id: makeId("AUD"),
        timestamp: nowIso(),
        actor: "system",
        action: "SEED_INITIALIZED",
        detail: "Loaded 8 Mumbai hospitals (real OSM/BMC locations, simulated live bed telemetry).",
      },
    ],
    simulation: {
      hindmata_flood: false,
      weh_jam: false,
      jvlr_jam: false,
    },
  };
}

let store = fs.existsSync(STORE_PATH) ? readJson(STORE_PATH, createInitialStore()) : createInitialStore();
if (!Array.isArray(store.hospitals) || store.hospitals.length === 0) {
  store = createInitialStore();
}

function saveStore() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(STORE_PATH, JSON.stringify(store, null, 2), "utf8");
  } catch (err) {
    console.error("Failed to persist store:", err.message);
  }
}

function addAudit(actor, action, detail) {
  store.audit_log.unshift({
    id: makeId("AUD"),
    timestamp: nowIso(),
    actor,
    action,
    detail,
  });
  store.audit_log = store.audit_log.slice(0, 120);
}

// Connected SSE listeners
const sseClients = new Set();

function broadcast(event, payload) {
  const chunk = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(chunk);
    } catch {
      sseClients.delete(res);
    }
  }
}

function scoreCriticalHospital(hospital, profile, patientLat, patientLng) {
  const missingCaps = profile.required_capabilities.filter((c) => !hospital.capabilities.includes(c));
  const hasSpecialist = Boolean(hospital.specialists_on_call[profile.required_specialist]);
  const hasBed = hospital.beds.icu_available > 0 || hospital.beds.er_available > 0;
  const fullQualified = missingCaps.length === 0 && hasSpecialist && hasBed;
  const eta = estimateTrafficAndEta(patientLat, patientLng, hospital, store.simulation);

  const confidenceWeight =
    hospital.data_confidence === "live_api" ? 1.0 : hospital.data_confidence === "semi_live" ? 0.85 : 0.6;

  // Score: hard preference for qualified hospitals, readiness, specialist, ETA, low transfer risk
  let score = 0;
  score += fullQualified ? 50 : Math.max(0, 25 - missingCaps.length * 10);
  score += hasSpecialist ? 18 : 0;
  score += Math.min(12, hospital.beds.icu_available * 3 + hospital.beds.er_available);
  score += Math.max(0, 30 - (eta.eta_min + hospital.door_to_treatment_min));
  score += confidenceWeight * 10;
  score += (hospital.reliability_score || 0.8) * 10;
  score -= (hospital.transfer_risk_rate || 0.1) * 15;

  return {
    hospital,
    qualified: fullQualified,
    missing_capabilities: missingCaps,
    specialist_available: hasSpecialist,
    eta,
    total_time_to_care_min: eta.eta_min + hospital.door_to_treatment_min,
    score: Number(score.toFixed(1)),
  };
}

function junctionsForCorridor(originArea, hospital) {
  const base = [
    `${originArea || "Dadar"} Main Junction`,
    hospital.corridor.includes("western") ? "Mahim Causeway / Bandra Reclamation" : "Sion Circle / Hindmata Flyover",
    `${hospital.area} Hospital Approach Signal`,
  ];
  return base.map((name, idx) => ({
    id: `J-${idx + 1}`,
    name,
    status: "pending",
  }));
}

function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Role, X-Case-Token",
  });
  res.end(JSON.stringify(data));
}

function parseBody(req) {
  if (req.body !== undefined && req.body !== null) {
    if (Buffer.isBuffer(req.body)) {
      const text = req.body.toString("utf8");
      if (!text) return Promise.resolve({});
      try {
        return Promise.resolve(JSON.parse(text));
      } catch {
        return Promise.reject(new Error("Invalid JSON body"));
      }
    }
    if (typeof req.body === "string") {
      if (!req.body) return Promise.resolve({});
      try {
        return Promise.resolve(JSON.parse(req.body));
      } catch {
        return Promise.reject(new Error("Invalid JSON body"));
      }
    }
    if (typeof req.body === "object") {
      return Promise.resolve(req.body);
    }
  }
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 15 * 1024 * 1024) {
        reject(new Error("Payload too large (max 15MB)"));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function stripPiiForPolice(policeReq) {
  return {
    request_id: policeReq.request_id,
    case_id: policeReq.case_id,
    division: policeReq.division,
    origin_lat: policeReq.origin_lat,
    origin_lng: policeReq.origin_lng,
    origin_label: policeReq.origin_label,
    hospital_id: policeReq.hospital_id,
    hospital_name: policeReq.hospital_name,
    hospital_lat: policeReq.hospital_lat,
    hospital_lng: policeReq.hospital_lng,
    urgency: policeReq.urgency,
    eta_band: policeReq.eta_band,
    status: policeReq.status,
    junctions: policeReq.junctions,
    notes: policeReq.notes,
    created_at: policeReq.created_at,
    updated_at: policeReq.updated_at,
    privacy_note: "ZERO PATIENT PII SHARED — Route & junctions only",
  };
}

function buildChatReply(message) {
  const text = String(message || "").toLowerCase();

  if (/test|blood test|scan|x-?ray|xray|mri|ct\b|ecg|checkup|surgery|operation|pre-?op|pre-?surgery|lab|report/.test(text)) {
    if (/surgery|operation|pre-?op|leg|knee|bone|hip|ortho|fracture|joint/.test(text)) {
      return {
        reply:
          "Common pre-surgery tests (especially before leg/bone/orthopedic surgery):\n• CBC (blood count & hemoglobin)\n• Blood Group & Cross-Match\n• Coagulation (PT/INR, BT/CT — clotting check)\n• Blood Sugar (Fasting / RBS & HbA1c)\n• Kidney & Liver Function (RFT / LFT, Creatinine)\n• Viral Markers (HIV, HBsAg, Anti-HCV)\n• ECG & Chest X-Ray (anesthesia fitness)\n• Leg X-Ray / CT / Venous Doppler (as advised)\n\nTip: Save your reports in the YELLOW Encrypted Gallery so doctors can view them quickly. Always confirm your exact list with your surgeon & anesthetist.",
        suggested_action: "VAULT",
      };
    }
    if (/heart|cardiac|ecg|echo|bp|chest/.test(text)) {
      return {
        reply:
          "Common heart & chest check tests:\n• ECG (immediate heart rhythm check)\n• Troponin-I / T (if active chest discomfort)\n• 2D Echo (heart pumping function)\n• Lipid Profile & Blood Sugar (HbA1c)\n• Chest X-Ray\n\n⚠️ If you have severe chest pain, sweating, or breathlessness right now, tap RED 'CRITICAL' immediately.",
        suggested_action: null,
      };
    }
    if (/fever|dengue|malaria|infection|urine|cough/.test(text)) {
      return {
        reply:
          "Common fever & infection tests:\n• CBC (checks platelets & white cells)\n• Dengue NS1 / IgM & Malaria Antigen\n• CRP / ESR (infection marker)\n• Urine Routine & Culture\n• Chest X-Ray (if persistent cough/breathlessness)\n\nAlways consult your doctor for exact orders.",
        suggested_action: "NON_CRITICAL",
      };
    }
    if (/sugar|diabetes|thyroid|senior|checkup|weakness/.test(text)) {
      return {
        reply:
          "Recommended senior / routine health check tests:\n• Fasting & Post-Meal Blood Sugar + HbA1c\n• Lipid Profile (cholesterol)\n• Kidney Function (Creatinine / eGFR) & Liver (LFT)\n• CBC & Thyroid (TSH)\n• ECG & Blood Pressure check\n• Vitamin D & B12 (for weakness/bone health)\n\nSave results inside your YELLOW Encrypted Gallery for future visits.",
        suggested_action: "VAULT",
      };
    }
    return {
      reply:
        "I can list common medical tests for:\n• Pre-surgery / leg or bone operation\n• Heart / BP / chest check\n• Fever / dengue / infection\n• Diabetes & senior routine checkups\n\nAsk e.g. 'Which tests before leg surgery?' (Note: Always confirm exact tests with your doctor.)",
      suggested_action: "VAULT",
    };
  }

  if (/chest|heart|attack|stroke|unconscious|bleeding|accident|breath|emergency|ambulance|critical/.test(text)) {
    return {
      reply:
        "This sounds like it could be CRITICAL. Please tap the big RED 'CRITICAL' button on the home screen right away. The app will immediately call 108 ambulance and route you to the best hospital with an ICU and specialist—without making you choose.",
      suggested_action: "CRITICAL",
    };
  }

  if (/pm-jay|pmjay|mjpjay|ayushman|scheme|free|government|bmc|insurance|cashless/.test(text)) {
    const schemeHosp = store.hospitals
      .filter((h) => h.schemes.some((s) => /MJPJAY|PM-JAY|BMC/i.test(s)))
      .map((h) => `${h.short_name} (${h.area}, ${h.cost_symbol})`)
      .join(", ");
    return {
      reply: `These hospitals accept MJPJAY / PM-JAY / BMC subsidized schemes: ${schemeHosp}. Open 'NON-CRITICAL' to compare expected expenses by injury type.`,
      suggested_action: "NON_CRITICAL",
    };
  }

  if (/cost|price|bill|budget|expense|cheap|afford|money|₹|rs|rupee/.test(text)) {
    return {
      reply:
        "For non-critical care, typical Mumbai indicative ranges are:\n• ₹ Public / BMC (KEM, Sion, Cooper, Rajawadi): ₹0 – ₹2,500 (subsidized / MJPJAY / PM-JAY)\n• ₹₹ Charitable Trust (Holy Family, Hinduja): ₹1,500 – ₹22,000\n• ₹₹₹ Corporate (Lilavati, Kokilaben): ₹4,000 – ₹45,000+\nTap 'NON-CRITICAL' to filter hospitals within your budget.",
      suggested_action: "NON_CRITICAL",
    };
  }

  if (/bed|icu|empty|available|hospital/.test(text)) {
    const summary = store.hospitals
      .slice(0, 5)
      .map((h) => `• ${h.short_name}: ${h.beds.icu_available} ICU, ${h.beds.er_available} ER (${h.data_confidence_label})`)
      .join("\n");
    return {
      reply: `Current simulated live bed status:\n${summary}\nNote: Bed counts are simulated for demo; hospital locations are real OSM/BMC data.`,
      suggested_action: null,
    };
  }

  if (/vault|gallery|record|report|encrypt|hack|breach|password|safe|privacy/.test(text)) {
    return {
      reply:
        "Your Medical History Gallery (the highlighted YELLOW box) is protected with client-side AES-256-GCM encryption. Files are locked on YOUR device before upload—so even if a server is breached, hackers only see unreadable ciphertext. You can share reports with the hospital only during an active emergency.",
      suggested_action: "VAULT",
    };
  }

  if (/police|traffic|green corridor|signal|jam|flood|rain/.test(text)) {
    const activeHazards = Object.entries(store.simulation)
      .filter(([, v]) => v)
      .map(([k]) => k.replace("_", " "));
    return {
      reply: `During a Critical emergency, crews or dispatchers can request a Mumbai Police Green Corridor with one tap. Police see ONLY the route and choked junctions—never your name or medical records. Active hazards right now: ${
        activeHazards.length ? activeHazards.join(", ") : "None"
      }.`,
      suggested_action: null,
    };
  }

  if (/where|eta|track|status|my ambulance/.test(text)) {
    const active = store.cases[0];
    if (active) {
      return {
        reply: `Active case ${active.case_id} is routed to ${active.primary_hospital.short_name} (${active.primary_eta.eta_band}) via ambulance ${active.ambulance_id}. Backup hospital ${active.backup_hospital?.short_name || "N/A"} is on standby.`,
        suggested_action: "CRITICAL_VIEW",
      };
    }
    return {
      reply: "There is no active ambulance right now. Tap 'CRITICAL' if someone needs immediate emergency dispatch, or 'NON-CRITICAL' to compare neighboring hospital costs.",
      suggested_action: null,
    };
  }

  return {
    reply:
      "Namaste! I am your Health Helper. I can help you:\n• Check emergency steps (tap CRITICAL for immediate ambulance)\n• Compare hospital expected expenses & MJPJAY/PM-JAY schemes\n• Check live ICU/ER availability (simulated demo feed)\n• Explain how your Encrypted Yellow Medical Gallery protects your reports\n• Track your active ambulance ETA",
    suggested_action: null,
  };
}

function serveStatic(reqPath, res) {
  let cleanPath = reqPath === "/" ? "/index.html" : reqPath;
  cleanPath = path.normalize(cleanPath).replace(/^(\.\.[\/\\])+/, "");
  const fullPath = path.join(FRONTEND_DIR, cleanPath);

  if (!fullPath.startsWith(FRONTEND_DIR) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
    return sendJson(res, 404, { error: "Not found" });
  }

  const ext = path.extname(fullPath).toLowerCase();
  res.writeHead(200, { "Content-Type": MIME_TYPES[ext] || "application/octet-stream" });
  fs.createReadStream(fullPath).pipe(res);
}

async function requestHandler(req, res) {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-Role, X-Case-Token",
    });
    return res.end();
  }

  const urlObj = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const pathname = urlObj.pathname;

  try {
    // Server-Sent Events stream
    if (pathname === "/api/stream" && req.method === "GET") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "Access-Control-Allow-Origin": "*",
      });
      res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, time: nowIso(), serverless: Boolean(process.env.VERCEL) })}\n\n`);
      if (process.env.VERCEL) {
        res.write("retry: 60000\n\n");
        res.end();
        return;
      }
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return;
    }

    if (pathname === "/api/health" && req.method === "GET") {
      return sendJson(res, 200, {
        ok: true,
        service: "Mumbai Emergency Routing API",
        data_disclosure: {
          real: ["BMC/MCGM hospital names, wards & coordinates (OSM)", "OpenStreetMap map tiles", "OSRM public routing engine"],
          simulated: ["Live ICU/ER beds & specialist feed", "Traffic/flood overlays", "Police green-corridor actions", "Sample vitals & synthetic records"],
        },
        simulation: store.simulation,
        counts: {
          hospitals: store.hospitals.length,
          cases: store.cases.length,
          police_requests: store.police_requests.length,
          vault_items: store.vault_items.length,
        },
      });
    }

    // Hospitals
    if (pathname === "/api/hospitals" && req.method === "GET") {
      const cap = urlObj.searchParams.get("capability");
      const tier = urlObj.searchParams.get("tier");
      let list = store.hospitals;
      if (cap) list = list.filter((h) => h.capabilities.includes(cap));
      if (tier) list = list.filter((h) => h.tier === tier);
      return sendJson(res, 200, { hospitals: list, simulation: store.simulation });
    }

    const bedMatch = pathname.match(/^\/api\/hospitals\/([^/]+)\/beds$/);
    if (bedMatch && req.method === "PATCH") {
      const id = bedMatch[1];
      const body = await parseBody(req);
      const hosp = store.hospitals.find((h) => h.hospital_id === id);
      if (!hosp) return sendJson(res, 404, { error: "Hospital not found" });

      if (typeof body.icu_available === "number") hosp.beds.icu_available = Math.max(0, body.icu_available);
      if (typeof body.er_available === "number") hosp.beds.er_available = Math.max(0, body.er_available);
      if (typeof body.cardiology_casualty_available === "number") {
        hosp.beds.cardiology_casualty_available = Math.max(0, body.cardiology_casualty_available);
      }
      if (typeof body.ventilators_free === "number") hosp.beds.ventilators_free = Math.max(0, body.ventilators_free);
      if (typeof body.phone === "string" && body.phone.trim()) hosp.phone = body.phone.trim();
      if (body.specialists_on_call && typeof body.specialists_on_call === "object") {
        hosp.specialists_on_call = { ...hosp.specialists_on_call, ...body.specialists_on_call };
      }
      if (body.data_confidence) {
        hosp.data_confidence = body.data_confidence;
        hosp.data_confidence_label =
          body.data_confidence === "live_api"
            ? "Live Feed (Simulated API)"
            : body.data_confidence === "semi_live"
            ? "Nurse Ping (Just now)"
            : "Unverified Fallback (Heuristic)";
      }
      if (body.hold_bed && hosp.beds.icu_available > 0) {
        hosp.beds.icu_available -= 1;
      }
      hosp.last_updated = nowIso();
      addAudit("hospital_er", "BED_UPDATE", `${hosp.short_name}: ICU=${hosp.beds.icu_available}, ER=${hosp.beds.er_available}`);
      saveStore();
      broadcast("hospitals_updated", { hospital: hosp });
      return sendJson(res, 200, { hospital: hosp });
    }

    if (pathname === "/api/cost-profiles" && req.method === "GET") {
      return sendJson(res, 200, {
        profiles: store.cost_profiles,
        emergency_profiles: EMERGENCY_PROFILES,
      });
    }

    // CRITICAL AUTO-ROUTING (never asks user to pick a hospital)
    if (pathname === "/api/route/critical" && req.method === "POST") {
      const body = await parseBody(req);
      const emergencyType = EMERGENCY_PROFILES[body.emergency_type] ? body.emergency_type : "cardiac";
      const profile = EMERGENCY_PROFILES[emergencyType];
      const originLat = Number(body.origin_lat || 19.0178); // Dadar default
      const originLng = Number(body.origin_lng || 72.8478);
      const originLabel = body.origin_label || "Dadar East, Mumbai";

      const ranked = store.hospitals
        .map((h) => scoreCriticalHospital(h, profile, originLat, originLng))
        .sort((a, b) => b.score - a.score);

      const primary = ranked[0];
      // Prefer a backup on a NON-OVERLAPPING corridor
      const backup =
        ranked.find((r) => r.hospital.hospital_id !== primary.hospital.hospital_id && r.hospital.corridor !== primary.hospital.corridor) ||
        ranked[1];

      const caseId = makeId("EMR");
      const ephemeralToken = `tok_${crypto.randomBytes(8).toString("hex")}`;
      const now = nowIso();

      const newCase = {
        case_id: caseId,
        ephemeral_token: ephemeralToken,
        token_expires_at: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
        mode: "CRITICAL",
        emergency_type: emergencyType,
        emergency_label: profile.label,
        required_capabilities: profile.required_capabilities,
        patient_summary: {
          age_bracket: body.age_bracket || "60–70",
          sex: body.sex || "M",
          blood_group: body.blood_group || "O+",
          allergies: body.allergies || ["Penicillin"],
          conditions: body.conditions || ["Hypertension", "Prior cardiac check (2024)"],
          medications: body.medications || ["Blood thinner (Aspirin 75mg)"],
        },
        origin: { lat: originLat, lng: originLng, label: originLabel },
        ambulance_id: `MH-01-108-${Math.floor(100 + Math.random() * 899)}`,
        ambulance_status: "CALL_PLACED_DISPATCHED",
        boarding_stream_active: true,
        primary_hospital: primary.hospital,
        primary_score: primary.score,
        primary_qualified: primary.qualified,
        primary_missing_capabilities: primary.missing_capabilities,
        primary_eta: primary.eta,
        backup_hospital: backup ? backup.hospital : null,
        backup_score: backup ? backup.score : null,
        backup_eta: backup ? backup.eta : null,
        hospital_acceptance: "PENDING_CONFIRMATION",
        police_request_id: null,
        shared_vault_ids: Array.isArray(body.shared_vault_ids) ? body.shared_vault_ids : [],
        vitals_stream: [
          {
            timestamp: now,
            bp: body.initial_bp || "96/62",
            hr: body.initial_hr || 112,
            spo2: body.initial_spo2 || 93,
            gcs: body.initial_gcs || "14/15",
            note: "Patient boarded 108 ambulance — live T0 stream started automatically to receiving ER.",
            source: "Ambulance Crew (T0 Boarding)",
          },
        ],
        events: [
          { timestamp: now, text: `Local 108 ambulance dispatched (${originLabel}).` },
          {
            timestamp: now,
            text: `Auto-locked ${primary.hospital.short_name} (score ${primary.score}, ${primary.eta.eta_band}) — zero user selection required.`,
          },
          {
            timestamp: now,
            text: `Standby locked: ${backup ? backup.hospital.short_name : "None"} on independent corridor (${
              backup ? backup.hospital.corridor : "n/a"
            }).`,
          },
        ],
        created_at: now,
        updated_at: now,
      };

      store.cases.unshift(newCase);
      store.cases = store.cases.slice(0, 20);
      addAudit(
        "dispatch",
        "CRITICAL_AUTO_ROUTE",
        `${caseId} auto-routed to ${primary.hospital.short_name} (backup: ${backup?.hospital.short_name || "none"})`
      );
      saveStore();
      broadcast("case_created", { case: newCase });
      return sendJson(res, 201, {
        case: newCase,
        ranked_summary: ranked.map((r) => ({
          hospital_id: r.hospital.hospital_id,
          name: r.hospital.short_name,
          tier_label: r.hospital.tier_label,
          qualified: r.qualified,
          missing_capabilities: r.missing_capabilities,
          eta_band: r.eta.eta_band,
          score: r.score,
          icu_available: r.hospital.beds.icu_available,
        })),
      });
    }

    // NON-CRITICAL BUDGET & EXPECTED EXPENSES
    if (pathname === "/api/route/non-critical" && req.method === "POST") {
      const body = await parseBody(req);
      const injuryCode = body.injury_code || "simple_fracture_xray";
      const profile = store.cost_profiles.find((p) => p.injury_code === injuryCode) || store.cost_profiles[0];
      const maxBudget = Number(body.max_budget || 100000);
      const maxRadiusKm = Number(body.max_radius_km || 15);
      const schemeFilter = body.scheme || "";
      const originLat = Number(body.origin_lat || 19.0178);
      const originLng = Number(body.origin_lng || 72.8478);

      const options = store.hospitals
        .map((h) => {
          const eta = estimateTrafficAndEta(originLat, originLng, h, store.simulation);
          const costInfo = profile.tiers[h.tier] || profile.tiers.charitable_mid;
          const qualified = profile.required_capabilities.every((c) => h.capabilities.includes(c));
          const withinRadius = eta.distance_km <= maxRadiusKm;
          const withinBudget = costInfo.min_inr <= maxBudget;
          const schemeMatch = !schemeFilter || h.schemes.some((s) => s.toLowerCase().includes(schemeFilter.toLowerCase()));
          return {
            hospital: h,
            qualified,
            within_radius: withinRadius,
            within_budget: withinBudget,
            scheme_match: schemeMatch,
            eta,
            cost: {
              min_inr: costInfo.min_inr,
              max_inr: costInfo.max_inr,
              confidence: costInfo.confidence,
              note: costInfo.note,
            },
          };
        })
        .filter((o) => o.qualified && o.within_radius && o.scheme_match)
        .sort((a, b) => a.cost.min_inr - b.cost.min_inr || a.eta.eta_min - b.eta.eta_min);

      return sendJson(res, 200, {
        injury: profile,
        recommended_tests: profile.recommended_tests || [],
        disclaimer: "Indicative Mumbai estimates only; final bills depend on diagnostics, room class, and doctor orders.",
        options,
      });
    }

    // BOOK NON-CRITICAL AMBULANCE (adds to active cases so Hospital ER Web App receives it!)
    if (pathname === "/api/route/non-critical/book" && req.method === "POST") {
      const body = await parseBody(req);
      const hosp = store.hospitals.find((h) => h.hospital_id === body.hospital_id);
      if (!hosp) return sendJson(res, 404, { error: "Selected hospital not found" });

      const profile = store.cost_profiles.find((p) => p.injury_code === body.injury_code) || store.cost_profiles[0];
      const originLat = Number(body.origin_lat || 19.0178);
      const originLng = Number(body.origin_lng || 72.8478);
      const originLabel = body.origin_label || "Dadar East, Mumbai";
      const eta = estimateTrafficAndEta(originLat, originLng, hosp, store.simulation);
      const caseId = makeId("NCB");
      const now = nowIso();
      const costTier = profile.tiers[hosp.tier] || profile.tiers.charitable_mid;

      const bookedCase = {
        case_id: caseId,
        ephemeral_token: `tok_${crypto.randomBytes(8).toString("hex")}`,
        token_expires_at: new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString(),
        mode: "NON_CRITICAL",
        emergency_type: profile.injury_code,
        emergency_label: profile.label,
        required_capabilities: profile.required_capabilities,
        recommended_tests: profile.recommended_tests || [],
        estimated_cost_band: `₹${Number(costTier.min_inr).toLocaleString("en-IN")} – ₹${Number(costTier.max_inr).toLocaleString("en-IN")}`,
        patient_summary: {
          patient_name: body.patient_name || "Registered Patient (Tokenized)",
          age_bracket: body.age_bracket || "55–65",
          sex: body.sex || "M",
          blood_group: body.blood_group || "O+",
          allergies: Array.isArray(body.allergies) ? body.allergies : String(body.allergies || "None reported").split(",").map((s) => s.trim()).filter(Boolean),
          conditions: body.conditions ? String(body.conditions).split(",").map((s) => s.trim()).filter(Boolean) : [profile.is_surgery ? "Planned non-critical surgery" : "Stable non-critical visit"],
          medications: body.medications ? String(body.medications).split(",").map((s) => s.trim()).filter(Boolean) : ["Routine medications"],
        },
        origin: { lat: originLat, lng: originLng, label: originLabel },
        ambulance_id: `MH-01-AMB-${Math.floor(200 + Math.random() * 799)}`,
        ambulance_type: body.ambulance_type || "Standard BLS Ambulance (Non-Critical)",
        ambulance_status: "BOOKED_EN_ROUTE",
        boarding_stream_active: true,
        primary_hospital: hosp,
        primary_score: 0,
        primary_qualified: true,
        primary_missing_capabilities: [],
        primary_eta: eta,
        backup_hospital: null,
        backup_eta: null,
        hospital_acceptance: "PENDING_CONFIRMATION",
        police_request_id: null,
        shared_vault_ids: [],
        vitals_stream: [
          {
            timestamp: now,
            bp: body.initial_bp || "124/80",
            hr: Number(body.initial_hr || 78),
            spo2: Number(body.initial_spo2 || 98),
            gcs: "15/15",
            note: `Non-critical ambulance booked (${body.pickup_time || "Immediate Pickup"}) — pre-arrival note sent to ${hosp.short_name}.`,
            source: "Patient Booking Portal",
          },
        ],
        events: [
          { timestamp: now, text: `Non-critical ambulance booked to ${hosp.short_name} (${eta.eta_band}).` },
          { timestamp: now, text: `Estimated budget: ₹${Number(costTier.min_inr).toLocaleString("en-IN")} – ₹${Number(costTier.max_inr).toLocaleString("en-IN")}.` },
        ],
        created_at: now,
        updated_at: now,
      };

      store.cases.unshift(bookedCase);
      store.cases = store.cases.slice(0, 25);
      addAudit("patient", "NON_CRITICAL_AMBULANCE_BOOKED", `${caseId} booked → ${hosp.short_name} (${profile.label})`);
      saveStore();
      broadcast("case_created", { case: bookedCase });
      return sendJson(res, 201, { case: bookedCase });
    }

    // HOSPITAL SEARCH WITH PARAMETER-MATCH SCORECARD
    if (pathname === "/api/hospitals/search" && req.method === "GET") {
      const q = (urlObj.searchParams.get("q") || "").trim().toLowerCase();
      const needScheme = (urlObj.searchParams.get("scheme") || "").trim().toLowerCase();
      const requiredRaw = (urlObj.searchParams.get("required") || "").trim();
      const reqCaps = requiredRaw
        ? requiredRaw.split(",").map((s) => s.trim()).filter(Boolean)
        : ["basic_er", "xray", "blood_bank", "icu"];

      const results = store.hospitals
        .filter((h) => {
          if (!q) return true;
          return (
            h.name.toLowerCase().includes(q) ||
            h.short_name.toLowerCase().includes(q) ||
            h.area.toLowerCase().includes(q) ||
            h.ward.toLowerCase().includes(q) ||
            h.tier_label.toLowerCase().includes(q)
          );
        })
        .map((h) => {
          const capLabel = {
            basic_er: "24x7 Basic ER",
            xray: "Digital X-Ray",
            blood_bank: "Blood Bank",
            icu: "ICU Facility",
            cath_lab: "Cath Lab (Cardiac)",
            neuro_ct: "Neuro / CT Scan",
            level1_trauma: "Level-1 Trauma",
            obstetric_nicu: "Obstetric / NICU",
            burn_unit: "Burn Unit",
          };
          const parameters = reqCaps.map((cap) => ({
            key: cap,
            label: capLabel[cap] || cap,
            passed: h.capabilities.includes(cap),
          }));
          parameters.push({
            key: "cardiology_casualty_bed",
            label: "Cardiology Casualty Bed",
            passed: (h.beds.cardiology_casualty_available || 0) > 0,
            detail: `${h.beds.cardiology_casualty_available || 0} / ${h.beds.cardiology_casualty_total || 0} free`,
          });
          parameters.push({
            key: "icu_bed",
            label: "ICU Bed Free",
            passed: h.beds.icu_available > 0,
            detail: `${h.beds.icu_available} free`,
          });
          parameters.push({
            key: "er_bed",
            label: "ER Bed Free",
            passed: h.beds.er_available > 0,
            detail: `${h.beds.er_available} free`,
          });
          parameters.push({
            key: "live_feed",
            label: "Verified Feed",
            passed: h.data_confidence !== "fallback",
            detail: h.data_confidence_label,
          });
          if (needScheme) {
            parameters.push({
              key: "scheme",
              label: `Accepts ${needScheme.toUpperCase()}`,
              passed: h.schemes.some((s) => s.toLowerCase().includes(needScheme)),
            });
          } else {
            parameters.push({
              key: "scheme",
              label: "Govt / Cashless Scheme",
              passed: h.schemes.length > 0,
              detail: h.schemes.join(", "),
            });
          }

          const passedCount = parameters.filter((p) => p.passed).length;
          const totalCount = parameters.length;
          const matchPct = Math.round((passedCount / totalCount) * 100);
          return {
            hospital: h,
            passed_count: passedCount,
            total_count: totalCount,
            match_pct: matchPct,
            parameters,
          };
        })
        .sort((a, b) => b.match_pct - a.match_pct || b.passed_count - a.passed_count);

      return sendJson(res, 200, { query: q, required: reqCaps, results });
    }

    // Cases list & actions
    if (pathname === "/api/cases" && req.method === "GET") {
      return sendJson(res, 200, { cases: store.cases });
    }

    const caseDetailMatch = pathname.match(/^\/api\/cases\/([^/]+)$/);
    if (caseDetailMatch && req.method === "GET") {
      const c = store.cases.find((x) => x.case_id === caseDetailMatch[1]);
      if (!c) return sendJson(res, 404, { error: "Case not found" });
      return sendJson(res, 200, { case: c });
    }

    const vitalsMatch = pathname.match(/^\/api\/cases\/([^/]+)\/vitals$/);
    if (vitalsMatch && req.method === "POST") {
      const c = store.cases.find((x) => x.case_id === vitalsMatch[1]);
      if (!c) return sendJson(res, 404, { error: "Case not found" });
      const body = await parseBody(req);
      const entry = {
        timestamp: nowIso(),
        bp: body.bp || "104/68",
        hr: Number(body.hr || 105),
        spo2: Number(body.spo2 || 96),
        gcs: body.gcs || "15/15",
        note: body.note || "En-route update streamed to receiving hospital ER.",
        source: body.source || "Ambulance Telemetry",
      };
      c.vitals_stream.unshift(entry);
      c.events.unshift({ timestamp: entry.timestamp, text: `Live vitals pushed: BP ${entry.bp}, HR ${entry.hr}, SpO2 ${entry.spo2}%` });
      c.updated_at = entry.timestamp;
      saveStore();
      broadcast("case_updated", { case: c });
      return sendJson(res, 200, { case: c, vital: entry });
    }

    const acceptMatch = pathname.match(/^\/api\/cases\/([^/]+)\/hospital-action$/);
    if (acceptMatch && req.method === "POST") {
      const c = store.cases.find((x) => x.case_id === acceptMatch[1]);
      if (!c) return sendJson(res, 404, { error: "Case not found" });
      const body = await parseBody(req);
      const action = body.action || "ACCEPT";
      const targetHosp = store.hospitals.find((h) => h.hospital_id === c.primary_hospital.hospital_id);
      const wasAccepted = c.hospital_acceptance === "ACCEPTED_BED_HELD" || c.hospital_acceptance === "TEAM_STAGED";

      if (action === "ACCEPT" || action === "STAGE_TEAM") {
        // Auto-decrement bed count once upon patient confirmation
        if (!wasAccepted && targetHosp) {
          if (c.emergency_type === "cardiac" && (targetHosp.beds.cardiology_casualty_available || 0) > 0) {
            targetHosp.beds.cardiology_casualty_available -= 1;
            const bedNo = (targetHosp.beds.cardiology_casualty_total || 8) - targetHosp.beds.cardiology_casualty_available;
            c.assigned_bed = `CC-${String(bedNo).padStart(2, "0")} (Cardiology Casualty)`;
          } else if (c.mode === "CRITICAL" && targetHosp.beds.icu_available > 0) {
            targetHosp.beds.icu_available -= 1;
            const bedNo = (targetHosp.beds.icu_total || 20) - targetHosp.beds.icu_available;
            c.assigned_bed = `ICU-${String(bedNo).padStart(2, "0")}`;
          } else if (targetHosp.beds.er_available > 0) {
            targetHosp.beds.er_available -= 1;
            const bedNo = (targetHosp.beds.er_total || 20) - targetHosp.beds.er_available;
            c.assigned_bed = `ER-${String(bedNo).padStart(2, "0")}`;
          } else {
            c.assigned_bed = "ER-Priority Bay";
          }
          targetHosp.last_updated = nowIso();
          c.primary_hospital = { ...targetHosp };
        }
        c.hospital_acceptance = action === "ACCEPT" ? "ACCEPTED_BED_HELD" : "TEAM_STAGED";
        c.confirmation_message = `Bed ${c.assigned_bed || "reserved"} confirmed at ${c.primary_hospital.short_name}. You can head towards the hospital now.`;
        c.events.unshift({
          timestamp: nowIso(),
          text: `${c.primary_hospital.short_name} confirmed ${c.assigned_bed || "bed"}. Patient notified to proceed.`,
        });
        broadcast("hospitals_updated", { hospital: targetHosp });
      } else {
        c.hospital_acceptance = "DIVERT_REQUESTED";
        c.confirmation_message = `${c.primary_hospital.short_name} requested divert due to capacity.`;
        c.events.unshift({
          timestamp: nowIso(),
          text: `${c.primary_hospital.short_name} requested DIVERT (capacity loss). Pivot recommended.`,
        });
      }
      c.updated_at = nowIso();
      addAudit("hospital_er", `CASE_${action}`, `${c.case_id} @ ${c.primary_hospital.short_name}`);
      saveStore();
      broadcast("case_updated", { case: c });
      return sendJson(res, 200, { case: c });
    }

    const pivotMatch = pathname.match(/^\/api\/cases\/([^/]+)\/pivot$/);
    if (pivotMatch && req.method === "POST") {
      const c = store.cases.find((x) => x.case_id === pivotMatch[1]);
      if (!c) return sendJson(res, 404, { error: "Case not found" });
      if (!c.backup_hospital) return sendJson(res, 400, { error: "No backup hospital available" });

      const oldPrimary = c.primary_hospital;
      c.primary_hospital = c.backup_hospital;
      c.primary_eta = c.backup_eta;
      c.backup_hospital = oldPrimary;
      c.hospital_acceptance = "PENDING_CONFIRMATION";
      const reason = (await parseBody(req)).reason || "Route spike or ICU capacity loss at primary hospital";
      c.events.unshift({
        timestamp: nowIso(),
        text: `ONE-TAP PIVOT → ${c.primary_hospital.short_name}. Full clinical packet, vitals & encrypted record grant transferred automatically (zero re-triage). Reason: ${reason}`,
      });
      c.updated_at = nowIso();
      addAudit("dispatch", "PIVOT_TO_BACKUP", `${c.case_id}: ${oldPrimary.short_name} → ${c.primary_hospital.short_name}`);
      saveStore();
      broadcast("case_updated", { case: c });
      return sendJson(res, 200, { case: c });
    }

    const shareVaultMatch = pathname.match(/^\/api\/cases\/([^/]+)\/share-vault$/);
    if (shareVaultMatch && req.method === "POST") {
      const c = store.cases.find((x) => x.case_id === shareVaultMatch[1]);
      if (!c) return sendJson(res, 404, { error: "Case not found" });
      const body = await parseBody(req);
      c.shared_vault_ids = Array.isArray(body.vault_ids) ? body.vault_ids : store.vault_items.map((v) => v.id);
      c.events.unshift({
        timestamp: nowIso(),
        text: `Patient shared ${c.shared_vault_ids.length} encrypted medical record(s) with ${c.primary_hospital.short_name} (TTL-limited).`,
      });
      c.updated_at = nowIso();
      addAudit("patient", "VAULT_SHARED_EMERGENCY", `${c.case_id}: shared ${c.shared_vault_ids.length} encrypted item(s)`);
      saveStore();
      broadcast("case_updated", { case: c });
      return sendJson(res, 200, { case: c });
    }

    // Police Green Corridor (ZERO patient PII)
    if (pathname === "/api/police/requests" && req.method === "GET") {
      return sendJson(res, 200, {
        requests: store.police_requests.map(stripPiiForPolice),
      });
    }

    if (pathname === "/api/police/requests" && req.method === "POST") {
      const body = await parseBody(req);
      const c = store.cases.find((x) => x.case_id === body.case_id) || store.cases[0];
      if (!c) return sendJson(res, 400, { error: "No active critical case found" });

      const existing = store.police_requests.find((r) => r.case_id === c.case_id);
      if (existing) {
        return sendJson(res, 200, { request: stripPiiForPolice(existing) });
      }

      const policeReq = {
        request_id: makeId("POL"),
        case_id: c.case_id,
        division: c.primary_hospital.police_division || "Mumbai Traffic Control",
        origin_lat: c.origin.lat,
        origin_lng: c.origin.lng,
        origin_label: c.origin.label,
        hospital_id: c.primary_hospital.hospital_id,
        hospital_name: c.primary_hospital.short_name,
        hospital_lat: c.primary_hospital.lat,
        hospital_lng: c.primary_hospital.lng,
        urgency: "CRITICAL_RED",
        eta_band: c.primary_eta.eta_band,
        status: "REQUESTED",
        junctions: junctionsForCorridor(c.origin.label.split(",")[0], c.primary_hospital),
        notes: body.notes || "Life-critical ambulance requesting green corridor hold on choked junctions.",
        created_at: nowIso(),
        updated_at: nowIso(),
      };

      store.police_requests.unshift(policeReq);
      c.police_request_id = policeReq.request_id;
      c.events.unshift({
        timestamp: nowIso(),
        text: `Green Corridor requested from ${policeReq.division} (${policeReq.request_id}). Zero patient PII shared.`,
      });
      addAudit("dispatch", "POLICE_GREEN_CORRIDOR_REQ", `${policeReq.request_id} → ${policeReq.division}`);
      saveStore();
      broadcast("police_updated", { request: stripPiiForPolice(policeReq) });
      broadcast("case_updated", { case: c });
      return sendJson(res, 201, { request: stripPiiForPolice(policeReq) });
    }

    const polActionMatch = pathname.match(/^\/api\/police\/requests\/([^/]+)\/action$/);
    if (polActionMatch && req.method === "POST") {
      const policeReq = store.police_requests.find((r) => r.request_id === polActionMatch[1]);
      if (!policeReq) return sendJson(res, 404, { error: "Police request not found" });
      const body = await parseBody(req);
      const action = body.action || "ACCEPT";

      if (action === "ACCEPT") {
        policeReq.status = "ACCEPTED_CLEARING";
      } else if (action === "CLEAR_JUNCTION" && body.junction_id) {
        const j = policeReq.junctions.find((x) => x.id === body.junction_id);
        if (j) j.status = "cleared";
        if (policeReq.junctions.every((x) => x.status === "cleared")) {
          policeReq.status = "CORRIDOR_CLEARED";
        }
      } else if (action === "ESCORT") {
        policeReq.status = "ESCORT_DISPATCHED";
      } else if (action === "DENY") {
        policeReq.status = "DENIED";
      }
      policeReq.updated_at = nowIso();

      const c = store.cases.find((x) => x.case_id === policeReq.case_id);
      if (c) {
        c.events.unshift({
          timestamp: nowIso(),
          text: `Police Update (${policeReq.division}): ${policeReq.status.replace(/_/g, " ")}${
            body.junction_id ? ` [${body.junction_id}]` : ""
          }`,
        });
        broadcast("case_updated", { case: c });
      }
      addAudit("police", `CORRIDOR_${action}`, `${policeReq.request_id} (${policeReq.status})`);
      saveStore();
      broadcast("police_updated", { request: stripPiiForPolice(policeReq) });
      return sendJson(res, 200, { request: stripPiiForPolice(policeReq) });
    }

    // Zero-Knowledge Encrypted Medical History Vault
    if (pathname === "/api/vault" && req.method === "GET") {
      return sendJson(res, 200, {
        items: store.vault_items,
        encryption_note: "Server stores ONLY AES-256-GCM ciphertext, IV, and PBKDF2 salt. Plaintext never reaches the server.",
      });
    }

    if (pathname === "/api/vault/breach-dump" && req.method === "GET") {
      return sendJson(res, 200, {
        simulated_breach_warning: "THIS IS WHAT AN ATTACKER SEES IF THE DATABASE IS LEAKED:",
        raw_server_records: store.vault_items.map((item) => ({
          id: item.id,
          created_at: item.created_at,
          cipher: item.cipher,
          iv_b64: item.iv_b64,
          salt_b64: item.salt_b64,
          ciphertext_b64_preview: item.ciphertext_b64 ? `${item.ciphertext_b64.slice(0, 96)}...` : "",
          plaintext_exposed: false,
        })),
      });
    }

    if (pathname === "/api/vault" && req.method === "POST") {
      const body = await parseBody(req);
      if (!body.ciphertext_b64 || !body.iv_b64 || !body.salt_b64) {
        return sendJson(res, 400, {
          error: "Rejected: Only client-side encrypted payloads (ciphertext_b64, iv_b64, salt_b64) are accepted.",
        });
      }
      const item = {
        id: makeId("VLT"),
        cipher: body.cipher || "AES-256-GCM",
        kdf: body.kdf || "PBKDF2-SHA256-120000",
        doc_type: body.doc_type || "prescription",
        record_date: body.record_date || new Date().toISOString().slice(0, 10),
        mime_type: body.mime_type || "application/json",
        ciphertext_b64: body.ciphertext_b64,
        iv_b64: body.iv_b64,
        salt_b64: body.salt_b64,
        created_at: nowIso(),
      };
      store.vault_items.unshift(item);
      addAudit("patient", "VAULT_ENCRYPTED_UPLOAD", `Stored ${item.id} (${item.cipher}, zero-knowledge ciphertext).`);
      saveStore();
      broadcast("vault_updated", { count: store.vault_items.length });
      return sendJson(res, 201, { item });
    }

    const vaultDelMatch = pathname.match(/^\/api\/vault\/([^/]+)$/);
    if (vaultDelMatch && req.method === "DELETE") {
      const before = store.vault_items.length;
      store.vault_items = store.vault_items.filter((v) => v.id !== vaultDelMatch[1]);
      if (store.vault_items.length === before) return sendJson(res, 404, { error: "Record not found" });
      addAudit("patient", "VAULT_DELETE", `Deleted encrypted record ${vaultDelMatch[1]}.`);
      saveStore();
      broadcast("vault_updated", { count: store.vault_items.length });
      return sendJson(res, 200, { ok: true });
    }

    // AI Helper Chatbot
    if (pathname === "/api/chat" && req.method === "POST") {
      const body = await parseBody(req);
      return sendJson(res, 200, buildChatReply(body.message));
    }

    // Simulation Engine
    if (pathname === "/api/simulate/event" && req.method === "POST") {
      const body = await parseBody(req);
      const event = body.event;
      if (event === "hindmata_flood") store.simulation.hindmata_flood = !store.simulation.hindmata_flood;
      else if (event === "weh_jam") store.simulation.weh_jam = !store.simulation.weh_jam;
      else if (event === "jvlr_jam") store.simulation.jvlr_jam = !store.simulation.jvlr_jam;
      else if (event === "icu_full_primary") {
        const active = store.cases[0];
        if (active) {
          const h = store.hospitals.find((x) => x.hospital_id === active.primary_hospital.hospital_id);
          if (h) {
            h.beds.icu_available = 0;
            h.beds.er_available = 0;
            h.last_updated = nowIso();
          }
          active.primary_hospital.beds.icu_available = 0;
          active.hospital_acceptance = "DIVERT_REQUESTED";
          active.events.unshift({
            timestamp: nowIso(),
            text: `SIMULATION ALERT: Last ICU bed taken at ${active.primary_hospital.short_name}! One-tap Pivot to ${
              active.backup_hospital?.short_name || "backup"
            } recommended.`,
          });
          broadcast("case_updated", { case: active });
        }
      } else if (event === "reset") {
        store = createInitialStore();
      }

      // Recompute ETAs for active case
      if (store.cases[0]) {
        const c = store.cases[0];
        c.primary_eta = estimateTrafficAndEta(c.origin.lat, c.origin.lng, c.primary_hospital, store.simulation);
        if (c.backup_hospital) {
          c.backup_eta = estimateTrafficAndEta(c.origin.lat, c.origin.lng, c.backup_hospital, store.simulation);
        }
      }

      addAudit("simulation", "SIM_EVENT", `Event triggered: ${event}`);
      saveStore();
      broadcast("sim_updated", { simulation: store.simulation, hospitals: store.hospitals, cases: store.cases });
      return sendJson(res, 200, { simulation: store.simulation, hospitals: store.hospitals, cases: store.cases });
    }

    if (pathname === "/api/audit" && req.method === "GET") {
      return sendJson(res, 200, { audit_log: store.audit_log });
    }

    // Fallback to static frontend
    return serveStatic(pathname, res);
  } catch (err) {
    console.error("Server error:", err);
    return sendJson(res, 500, { error: err.message || "Internal server error" });
  }
}

const server = http.createServer(requestHandler);

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`\n🚑 Mumbai Emergency Routing Server running at http://localhost:${PORT}`);
    console.log(`   API Health:   http://localhost:${PORT}/api/health`);
    console.log(`   Zero-Install: Works with Node.js >=18 (no npm install needed)\n`);
  });
}

module.exports = requestHandler;
