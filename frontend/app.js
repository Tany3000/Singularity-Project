(() => {
  const state = {
    view: "home",
    selectedEtype: "cardiac",
    hospitals: [],
    costProfiles: [],
    activeCase: null,
    policeRequests: [],
    vaultItems: [],
    decryptedMap: {},
    simulation: { hindmata_flood: false, weh_jam: false, jvlr_jam: false },
    critMap: null,
    critLayers: [],
    policeMap: null,
    policeLayers: [],
  };

  const $ = (id) => document.getElementById(id);

  function asArr(v) {
    if (Array.isArray(v)) return v;
    if (v === null || v === undefined || v === "") return [];
    return [v];
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function showToast(msg) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.remove("show"), 3200);
  }

  async function api(path, opts = {}) {
    const res = await fetch(path, {
      headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
      ...opts,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  function fmtTime(iso) {
    if (!iso) return "";
    try {
      return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    } catch {
      return iso;
    }
  }

  function fmtInr(num) {
    if (Number(num) === 0) return "₹0";
    return `₹${Number(num).toLocaleString("en-IN")}`;
  }

  function switchView(viewName) {
    state.view = viewName;
    document.querySelectorAll(".view").forEach((v) => v.classList.remove("active"));
    const target = $(`view-${viewName}`);
    if (target) target.classList.add("active");

    document.querySelectorAll(".nav-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.view === viewName);
    });
    document.querySelectorAll(".mob-nav-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.view === viewName);
    });

    if (viewName === "critical" && state.activeCase) {
      setTimeout(() => renderCriticalMap(state.activeCase), 100);
    }
    if (viewName === "noncritical") {
      runNonCriticalSearch();
    }
    if (viewName === "search") {
      runHospitalSearch();
    }
    if (viewName === "hospital") {
      refreshAll();
    }
    if (viewName === "police") {
      loadPolice().then(() => setTimeout(renderPoliceMap, 100));
    }
    if (viewName === "vault") {
      loadVault();
    }
    if (viewName === "demo") {
      loadAudit();
    }
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function renderHazardBanner() {
    const active = [];
    if (state.simulation.hindmata_flood) active.push("Hindmata Waterlogging");
    if (state.simulation.weh_jam) active.push("WEH Peak Traffic Jam");
    if (state.simulation.jvlr_jam) active.push("JVLR Gridlock");
    const banner = $("hazard-banner");
    if (active.length) {
      banner.style.display = "block";
      banner.textContent = `⚠️ ACTIVE MUMBAI HAZARDS: ${active.join(" • ")} — ETAs adjusted automatically`;
    } else {
      banner.style.display = "none";
    }
    const simStatus = $("sim-status");
    if (simStatus) {
      simStatus.textContent = active.length
        ? `Active hazards: ${active.join(", ")}`
        : "All corridors running normally (no simulated hazards active).";
    }
  }

  // ---- OSRM real road route helper with graceful fallback ----
  async function fetchOsrmRoute(lat1, lng1, lat2, lng2) {
    try {
      const url = `https://router.project-osrm.org/route/v1/driving/${lng1},${lat1};${lng2},${lat2}?overview=full&geometries=geojson`;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3500);
      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(timeout);
      if (!res.ok) throw new Error("OSRM error");
      const json = await res.json();
      const coords = json.routes?.[0]?.geometry?.coordinates;
      if (!coords || !coords.length) throw new Error("No geometry");
      return { latlngs: coords.map(([lng, lat]) => [lat, lng]), source: "OSRM Real Road Route" };
    } catch {
      const midLat = (lat1 + lat2) / 2 + 0.004;
      const midLng = (lng1 + lng2) / 2 - 0.004;
      return { latlngs: [[lat1, lng1], [midLat, midLng], [lat2, lng2]], source: "Fallback Corridor Estimate" };
    }
  }

  // ---- Critical View & Map ----
  async function renderCriticalMap(c) {
    if (!c || typeof L === "undefined") return;
    const container = $("critical-map");
    if (!container) return;

    if (!state.critMap) {
      state.critMap = L.map("critical-map").setView([c.origin.lat, c.origin.lng], 12);
      L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
        attribution: "© OpenStreetMap contributors",
        maxZoom: 18,
      }).addTo(state.critMap);
    } else {
      state.critMap.invalidateSize();
    }

    state.critLayers.forEach((l) => state.critMap.removeLayer(l));
    state.critLayers = [];

    const originMarker = L.circleMarker([c.origin.lat, c.origin.lng], {
      radius: 10,
      color: "#111827",
      fillColor: "#FACC15",
      fillOpacity: 1,
      weight: 3,
    })
      .addTo(state.critMap)
      .bindPopup(`<b>Ambulance Pickup</b><br>${escapeHtml(c.origin.label)}`);
    state.critLayers.push(originMarker);

    const pHosp = c.primary_hospital;
    const primaryMarker = L.circleMarker([pHosp.lat, pHosp.lng], {
      radius: 11,
      color: "#8E0000",
      fillColor: "#DC2626",
      fillOpacity: 1,
      weight: 3,
    })
      .addTo(state.critMap)
      .bindPopup(`<b>LOCKED PRIMARY (A): ${escapeHtml(pHosp.short_name)}</b><br>ETA: ${escapeHtml(c.primary_eta.eta_band)}`);
    state.critLayers.push(primaryMarker);

    const primaryRoute = await fetchOsrmRoute(c.origin.lat, c.origin.lng, pHosp.lat, pHosp.lng);
    const pLine = L.polyline(primaryRoute.latlngs, { color: "#DC2626", weight: 6, opacity: 0.9 }).addTo(state.critMap);
    state.critLayers.push(pLine);

    if (c.backup_hospital) {
      const bHosp = c.backup_hospital;
      const bMarker = L.circleMarker([bHosp.lat, bHosp.lng], {
        radius: 9,
        color: "#1E3A8A",
        fillColor: "#3B82F6",
        fillOpacity: 0.9,
        weight: 2,
      })
        .addTo(state.critMap)
        .bindPopup(`<b>STANDBY (B): ${escapeHtml(bHosp.short_name)}</b><br>Independent corridor`);
      state.critLayers.push(bMarker);

      const bRoute = await fetchOsrmRoute(c.origin.lat, c.origin.lng, bHosp.lat, bHosp.lng);
      const bLine = L.polyline(bRoute.latlngs, { color: "#2563EB", weight: 4, opacity: 0.7, dashArray: "8 8" }).addTo(state.critMap);
      state.critLayers.push(bLine);
    }

    state.critMap.fitBounds(L.featureGroup(state.critLayers).getBounds().pad(0.22));
  }

  function renderCriticalCase(c) {
    state.activeCase = c;
    if (!c) {
      $("critical-active-area").style.display = "none";
      return;
    }
    $("critical-active-area").style.display = "block";
    $("crit-banner-title").textContent = `Auto-Routed → ${c.primary_hospital.name}`;
    $("crit-banner-sub").textContent = `Case ${c.case_id} • Ambulance ${c.ambulance_id} • ${c.emergency_label} • Token: ${c.ephemeral_token}`;

    $("crit-eta").textContent = c.primary_eta.eta_band;
    $("crit-dist").textContent = `${c.primary_eta.distance_km} km`;

    // Short, overflow-proof ER status label + color state
    const statusMap = {
      PENDING_CONFIRMATION: { label: "Pending ER", sub: "Confirming bed...", cls: "status-warn" },
      ACCEPTED_BED_HELD: { label: "Bed Confirmed", sub: c.assigned_bed || "Proceed now", cls: "status-ok" },
      TEAM_STAGED: { label: "Team Staged", sub: c.assigned_bed || "Proceed now", cls: "status-ok" },
      DIVERT_REQUESTED: { label: "Divert", sub: "Pivot to Backup B", cls: "status-warn" },
    };
    const st = statusMap[c.hospital_acceptance] || {
      label: c.hospital_acceptance.replace(/_/g, " "),
      sub: "",
      cls: "status-warn",
    };
    $("crit-accept").textContent = st.label;
    const subEl = $("crit-accept-sub");
    if (subEl) subEl.textContent = st.sub;
    const boxEl = $("crit-accept-box");
    if (boxEl) boxEl.className = `kpi-box ${st.cls}`;

    // Bed Confirmation Notification + Confirmed Hospital Dashboard
    const isConfirmed = c.hospital_acceptance === "ACCEPTED_BED_HELD" || c.hospital_acceptance === "TEAM_STAGED";
    const cBanner = $("crit-confirm-banner");
    const cDash = $("confirmed-hospital-dashboard");
    if (cBanner && cDash) {
      if (isConfirmed) {
        const h = c.primary_hospital || {};
        const b = h.beds || {};
        const sp = h.specialists_on_call || {};
        cBanner.style.display = "block";
        $("crit-confirm-title").textContent = `Bed Confirmed at ${h.short_name || "Hospital"} — You may head towards the hospital`;
        $("crit-confirm-sub").textContent =
          c.confirmation_message || `Assigned bed: ${c.assigned_bed || "Reserved"}. Please proceed directly to ${h.address || h.area}.`;

        cDash.style.display = "block";
        $("chd-name").textContent = h.name || h.short_name;
        $("chd-meta").textContent = `${h.tier_label || ""} • ${h.area || ""} (Ward ${h.ward || ""}) • Phone: ${h.phone || ""}`;
        $("chd-bed").textContent = c.assigned_bed || "Reserved";
        $("chd-cc").textContent = `${Number(b.cardiology_casualty_available ?? 0)} / ${Number(b.cardiology_casualty_total ?? 8)}`;
        $("chd-icu").textContent = `${Number(b.icu_available ?? 0)} / ${Number(b.icu_total ?? 20)}`;
        $("chd-er").textContent = `${Number(b.er_available ?? 0)} / ${Number(b.er_total ?? 20)}`;
        $("chd-vent").textContent = Number(b.ventilators_free ?? 0);
        $("chd-specialists").innerHTML = `<strong>On-Call Specialists:</strong> ` +
          `<span class="tag ${sp.cardiologist ? "tag-green" : "tag-gray"}">Cardiologist: ${sp.cardiologist ? "Available" : "Off"}</span>` +
          `<span class="tag ${sp.neurosurgeon ? "tag-green" : "tag-gray"}">Neurosurgeon: ${sp.neurosurgeon ? "Available" : "Off"}</span>` +
          `<span class="tag ${sp.trauma_surgeon ? "tag-green" : "tag-gray"}">Trauma Surgeon: ${sp.trauma_surgeon ? "Available" : "Off"}</span>`;
      } else {
        cBanner.style.display = "none";
        cDash.style.display = "none";
      }
    }

    $("crit-score").textContent = c.primary_score ?? "--";

    $("crit-primary-details").innerHTML = `
      <strong>${escapeHtml(c.primary_hospital.tier_label)}</strong> (${escapeHtml(c.primary_hospital.area)}, Ward ${escapeHtml(c.primary_hospital.ward)}) •
      ICU Free: <strong>${c.primary_hospital.beds.icu_available}</strong> • ER Free: <strong>${c.primary_hospital.beds.er_available}</strong> •
      Feed: <span class="tag ${c.primary_hospital.data_confidence === "live_api" ? "tag-green" : "tag-yellow"}">${escapeHtml(c.primary_hospital.data_confidence_label)}</span>
      <br/>Required match: ${(c.required_capabilities || []).map((x) => `<span class="tag tag-red">${escapeHtml(x)}</span>`).join("")}
    `;

    $("crit-hazards").innerHTML = (c.primary_eta.hazards || []).length
      ? c.primary_eta.hazards.map((h) => `<span class="tag tag-yellow">⚠️ ${escapeHtml(h)}</span>`).join("")
      : `<span class="tag tag-green">✅ Corridor clear</span>`;

    if (c.backup_hospital) {
      $("crit-backup-name").textContent = `${c.backup_hospital.short_name} (${c.backup_hospital.area}, ${c.backup_hospital.corridor})`;
      $("crit-backup-eta").textContent = `Backup ETA: ${c.backup_eta?.eta_band || "--"} • ICU Free: ${c.backup_hospital.beds.icu_available}`;
      $("pivot-btn").disabled = false;
    } else {
      $("crit-backup-name").textContent = "None";
      $("pivot-btn").disabled = true;
    }

    $("share-vault-status").textContent =
      (c.shared_vault_ids || []).length > 0
        ? `✅ ${c.shared_vault_ids.length} encrypted record(s) shared with ${c.primary_hospital.short_name}.`
        : "Not shared yet. Tap above to share records with the ER team.";

    $("crit-vitals-list").innerHTML = (c.vitals_stream || [])
      .map(
        (v) => `<li><strong>${fmtTime(v.timestamp)}</strong> — BP <strong>${escapeHtml(v.bp)}</strong>, HR <strong>${v.hr}</strong>, SpO₂ <strong>${v.spo2}%</strong><br/><span class="muted">${escapeHtml(v.note)} (${escapeHtml(v.source)})</span></li>`
      )
      .join("");

    $("crit-events-list").innerHTML = (c.events || [])
      .map((e) => `<li><strong>${fmtTime(e.timestamp)}</strong> — ${escapeHtml(e.text)}</li>`)
      .join("");

    if (state.view === "critical") {
      renderCriticalMap(c);
    }
  }

  async function dispatchCritical() {
    const [lat, lng, ...labelParts] = $("crit-origin").value.split(",");
    const label = labelParts.join(",");
    const allergies = $("crit-allergies")
      .value.split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    try {
      const data = await api("/api/route/critical", {
        method: "POST",
        body: JSON.stringify({
          emergency_type: state.selectedEtype,
          origin_lat: Number(lat),
          origin_lng: Number(lng),
          origin_label: label,
          allergies,
        }),
      });
      renderCriticalCase(data.case);
      showToast(`🚑 108 Dispatched! Auto-routed to ${data.case.primary_hospital.short_name}`);
    } catch (err) {
      showToast(`Error: ${err.message}`);
    }
  }

  // ---- Non-Critical Expected Expenses ----
  function populateInjuryDropdown() {
    const sel = $("nc-injury");
    if (!sel || !state.costProfiles.length) return;
    sel.innerHTML = state.costProfiles
      .map((p) => `<option value="${escapeHtml(p.injury_code)}">${escapeHtml(p.label)} (${p.urgency.toUpperCase()})</option>`)
      .join("");
  }

  async function runNonCriticalSearch() {
    if (!state.costProfiles.length) return;
    try {
      const data = await api("/api/route/non-critical", {
        method: "POST",
        body: JSON.stringify({
          injury_code: $("nc-injury").value || state.costProfiles[0].injury_code,
          max_budget: Number($("nc-budget").value),
          max_radius_km: Number($("nc-radius").value),
          scheme: $("nc-scheme").value,
        }),
      });
      $("nc-disclaimer").textContent = `ℹ️ ${data.disclaimer}`;
      const testsBox = $("nc-tests-box");
      const testsList = $("nc-tests-list");
      const recTests = data.recommended_tests || [];
      if (testsBox && testsList) {
        if (recTests.length) {
          testsBox.style.display = "block";
          testsList.innerHTML = recTests.map((t) => `<li>${escapeHtml(t)}</li>`).join("");
        } else {
          testsBox.style.display = "none";
        }
      }
      const container = $("nc-results");
      if (!data.options.length) {
        container.innerHTML = `<div class="card">No hospitals matched those exact filters. Try increasing the distance or selecting "All Hospitals".</div>`;
        return;
      }
      container.innerHTML = data.options
        .map((o) => {
          const h = o.hospital;
          const withinClass = o.within_budget ? "within-budget" : "";
          return `
            <div class="expense-card ${withinClass}">
              <div>
                <div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-bottom:6px;">
                  <strong style="font-size:22px;">${escapeHtml(h.name)}</strong>
                  <span class="tag ${h.cost_symbol === "₹" ? "tag-green" : h.cost_symbol === "₹₹" ? "tag-yellow" : "tag-red"}">${escapeHtml(h.cost_symbol)} ${escapeHtml(h.tier_label)}</span>
                  ${o.within_budget ? `<span class="tag tag-green">✅ WITHIN BUDGET</span>` : `<span class="tag tag-red">ABOVE TARGET BUDGET</span>`}
                </div>
                <div class="muted" style="margin-bottom:6px;">
                  📍 ${escapeHtml(h.area)} (Ward ${escapeHtml(h.ward)}) • Distance: <strong>${o.eta.distance_km} km</strong> • ETA: <strong>${escapeHtml(o.eta.eta_band)}</strong> • Phone: <strong>${escapeHtml(h.phone)}</strong>
                </div>
                <div style="margin-bottom:6px;">
                  ${h.schemes.map((s) => `<span class="tag tag-blue">${escapeHtml(s)}</span>`).join("")}
                  <span class="tag tag-gray">ER Free: ${h.beds.er_available}</span>
                </div>
                <div class="muted">${escapeHtml(o.cost.note)}</div>
              </div>
              <div class="price-block">
                <div style="font-size:13px;font-weight:800;text-transform:uppercase;">Expected Expense</div>
                <div class="price-range">${fmtInr(o.cost.min_inr)} – ${fmtInr(o.cost.max_inr)}</div>
                <div class="muted" style="margin-bottom:10px;">${o.cost.confidence === "scheme_package" ? "Scheme / Subsidized" : "Indicative Estimate"}</div>
                <button class="btn btn-red btn-sm" type="button" onclick="window.__bookNonCritical('${escapeHtml(h.hospital_id)}','${escapeHtml(h.short_name)}')">
                  🚑 Book Non-Critical Ambulance
                </button>
              </div>
            </div>
          `;
        })
        .join("");
    } catch (err) {
      showToast(`Cost lookup error: ${err.message}`);
    }
  }

  window.__bookNonCritical = async (hospitalId, name) => {
    try {
      const injuryCode = $("nc-injury").value || "leg_ortho_surgery";
      const data = await api("/api/route/non-critical/book", {
        method: "POST",
        body: JSON.stringify({
          hospital_id: hospitalId,
          injury_code: injuryCode,
          pickup_time: "Standard Pickup (Within 20 min)",
        }),
      });
      renderCriticalCase(data.case);
      showToast(`🚑 Non-critical ambulance ${data.case.ambulance_id} booked to ${name}! Sent to Hospital ER App.`);
    } catch (err) {
      showToast(`Booking failed: ${err.message}`);
    }
  };

  // ---- Hospital Search & Parameter Match Scorecard ----
  async function runHospitalSearch() {
    const q = ($("srch-q")?.value || "").trim();
    const required = $("srch-req")?.value || "basic_er,xray,blood_bank,icu";
    const scheme = $("srch-scheme")?.value || "";
    try {
      const data = await api(
        `/api/hospitals/search?q=${encodeURIComponent(q)}&required=${encodeURIComponent(required)}&scheme=${encodeURIComponent(scheme)}`
      );
      const box = $("srch-results");
      if (!data.results.length) {
        box.innerHTML = `<div class="card">No hospitals matched "${escapeHtml(q)}".</div>`;
        return;
      }
      box.innerHTML = data.results
        .map((r) => {
          const h = r.hospital;
          const badgeCls = r.match_pct >= 80 ? "tag-green" : r.match_pct >= 55 ? "tag-yellow" : "tag-red";
          const barColor = r.match_pct >= 80 ? "#15803D" : r.match_pct >= 55 ? "#D97706" : "#C62828";
          return `
            <div class="card" style="border-left:8px solid ${barColor};">
              <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:flex-start;gap:10px;">
                <div>
                  <h3 style="margin:0 0 4px;">${escapeHtml(h.name)}</h3>
                  <div class="muted">${escapeHtml(h.tier_label)} (${escapeHtml(h.cost_symbol)}) • ${escapeHtml(h.area)} (Ward ${escapeHtml(h.ward)}) • 📞 ${escapeHtml(h.phone)}</div>
                </div>
                <div style="text-align:right;">
                  <span class="tag ${badgeCls}" style="font-size:15px;padding:6px 14px;">
                    ${r.passed_count} / ${r.total_count} Parameters Passed (${r.match_pct}%)
                  </span>
                </div>
              </div>
              <div style="width:100%;height:10px;background:#E5E7EB;border-radius:999px;overflow:hidden;margin:12px 0;">
                <div style="width:${r.match_pct}%;height:100%;background:${barColor};border-radius:999px;"></div>
              </div>
              <div>
                ${r.parameters
                  .map(
                    (p) =>
                      `<span class="tag ${p.passed ? "tag-green" : "tag-red"}">${p.passed ? "✅ PASS" : "❌ FAIL"}: ${escapeHtml(p.label)}${p.detail ? ` (${escapeHtml(p.detail)})` : ""}</span>`
                  )
                  .join("")}
              </div>
            </div>
          `;
        })
        .join("");
    } catch (err) {
      showToast(`Search error: ${err.message}`);
    }
  }

  // ---- Hospital ER Board ----
  function renderHospitalBoard() {
    const c = state.activeCase;
    const incoming = $("er-incoming-content");
    if (c) {
      const p = c.patient_summary || {};
      incoming.innerHTML = `
        <div style="display:flex;flex-wrap:wrap;justify-content:space-between;gap:12px;align-items:flex-start;">
          <div>
            <span class="tag tag-red">LIVE FROM BOARDING • ${escapeHtml(c.ambulance_id)}</span>
            <span class="tag tag-yellow">RED FLAG ALLERGIES: ${escapeHtml(asArr(p.allergies).length ? asArr(p.allergies).join(", ") : "None")}</span>
            <h4 style="margin:8px 0 4px;font-size:22px;">${escapeHtml(c.case_id)} → ${escapeHtml(c.primary_hospital.short_name)} (ETA: ${escapeHtml(c.primary_eta.eta_band)})</h4>
            <div><strong>${escapeHtml(c.emergency_label)}</strong> • Age: ${escapeHtml(p.age_bracket || "60–70")} • Sex: ${escapeHtml(p.sex || "M")} • Blood Group: <strong>${escapeHtml(p.blood_group || "O+")}</strong></div>
            <div class="muted">Conditions: ${escapeHtml(asArr(p.conditions).join(", ") || "None")} | Meds: ${escapeHtml(asArr(p.medications).join(", ") || "None")}</div>
            <div style="margin-top:6px;">
              <strong>Acceptance Status:</strong> <span class="tag ${c.hospital_acceptance === "ACCEPTED_BED_HELD" ? "tag-green" : "tag-yellow"}">${escapeHtml(c.hospital_acceptance)}</span>
              <strong>Shared Encrypted Records:</strong> <span class="tag tag-yellow">${(c.shared_vault_ids || []).length} attached</span>
            </div>
          </div>
          <div class="btn-group">
            <button class="btn btn-green btn-sm" type="button" onclick="window.__erAction('${c.case_id}','ACCEPT')">✅ ACCEPT &amp; HOLD BED</button>
            <button class="btn btn-red btn-sm" type="button" onclick="window.__erAction('${c.case_id}','DIVERT')">⛔ DIVERT (FULL)</button>
          </div>
        </div>
        <h4 style="margin:12px 0 6px;">Latest En-Route Vitals</h4>
        <ul class="log-list">
          ${(c.vitals_stream || []).map((v) => `<li><strong>${fmtTime(v.timestamp)}</strong> — BP ${escapeHtml(v.bp)}, HR ${v.hr}, SpO₂ ${v.spo2}% — ${escapeHtml(v.note)}</li>`).join("")}
        </ul>
      `;
    } else {
      incoming.innerHTML = `No active critical ambulance right now. Go to <strong>Home → CRITICAL</strong> to test live boarding-to-door sharing.`;
    }

    $("hospital-board-grid").innerHTML = state.hospitals
      .map(
        (h) => `
      <div class="hosp-card">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:6px;">
          <strong style="font-size:19px;">${escapeHtml(h.short_name)}</strong>
          <span class="tag ${h.data_confidence === "live_api" ? "tag-green" : h.data_confidence === "semi_live" ? "tag-yellow" : "tag-red"}">${escapeHtml(h.cost_symbol)}</span>
        </div>
        <div class="muted" style="margin-bottom:6px;">${escapeHtml(h.tier_label)} • ${escapeHtml(h.area)} (Ward ${escapeHtml(h.ward)})</div>
        <div style="margin-bottom:8px;">
          <span class="tag ${h.beds.icu_available > 0 ? "tag-green" : "tag-red"}">ICU: ${h.beds.icu_available}</span>
          <span class="tag ${h.beds.er_available > 0 ? "tag-green" : "tag-red"}">ER: ${h.beds.er_available}</span>
          <span class="tag tag-gray">Vent: ${h.beds.ventilators_free}</span>
        </div>
        <div class="muted" style="font-size:13px;margin-bottom:6px;">${escapeHtml(h.data_confidence_label)}</div>
        <div style="margin-bottom:8px;">
          ${h.capabilities.slice(0, 6).map((cap) => `<span class="tag tag-blue">${escapeHtml(cap)}</span>`).join("")}
        </div>
        <div class="btn-group">
          <button class="btn btn-white btn-sm" type="button" onclick="window.__updateBed('${h.hospital_id}', ${h.beds.icu_available + 1})">+1 ICU</button>
          <button class="btn btn-red btn-sm" type="button" onclick="window.__updateBed('${h.hospital_id}', 0)">Mark ICU Full</button>
        </div>
      </div>`
      )
      .join("");
  }

  window.__erAction = async (caseId, action) => {
    try {
      const data = await api(`/api/cases/${caseId}/hospital-action`, {
        method: "POST",
        body: JSON.stringify({ action }),
      });
      renderCriticalCase(data.case);
      renderHospitalBoard();
      showToast(action === "ACCEPT" ? "✅ Bed held & team staged!" : "⚠️ Divert sent — ambulance alerted to pivot.");
    } catch (err) {
      showToast(err.message);
    }
  };

  window.__updateBed = async (hospitalId, icuCount) => {
    try {
      await api(`/api/hospitals/${hospitalId}/beds`, {
        method: "PATCH",
        body: JSON.stringify({ icu_available: icuCount, data_confidence: "live_api" }),
      });
      await refreshAll();
      showToast(`Bed count updated (ICU = ${icuCount}).`);
    } catch (err) {
      showToast(err.message);
    }
  };

  // ---- Police Green Corridor ----
  async function loadPolice() {
    const data = await api("/api/police/requests");
    state.policeRequests = data.requests || [];
    renderPoliceList();
  }

  function renderPoliceList() {
    const area = $("police-requests-area");
    if (!state.policeRequests.length) {
      area.innerHTML = `<div class="card">No active green-corridor requests yet. Dispatch a <strong>CRITICAL</strong> case and tap <strong>"Request Police Green Corridor"</strong>.</div>`;
      return;
    }
    area.innerHTML = state.policeRequests
      .map(
        (r) => `
      <div class="card card-red">
        <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:10px;">
          <div>
            <span class="tag tag-blue">${escapeHtml(r.division)}</span>
            <span class="tag tag-red">${escapeHtml(r.status.replace(/_/g, " "))}</span>
            <h3 style="margin:6px 0 4px;">${escapeHtml(r.request_id)} • Route: ${escapeHtml(r.origin_label)} → ${escapeHtml(r.hospital_name)}</h3>
            <div class="muted">ETA: <strong>${escapeHtml(r.eta_band)}</strong> • ${escapeHtml(r.privacy_note)}</div>
          </div>
          <div class="btn-group">
            <button class="btn btn-green btn-sm" type="button" onclick="window.__polAction('${r.request_id}','ACCEPT')">Accept Corridor</button>
            <button class="btn btn-blue btn-sm" type="button" onclick="window.__polAction('${r.request_id}','ESCORT')">Dispatch Escort</button>
            <button class="btn btn-white btn-sm" type="button" onclick="window.__polAction('${r.request_id}','DENY')">Deny</button>
          </div>
        </div>
        <div style="margin-top:12px;">
          <strong>Choked Junction Holds:</strong>
          <div class="btn-group" style="margin-top:8px;">
            ${(r.junctions || [])
              .map((j) =>
                j.status === "cleared"
                  ? `<span class="tag tag-green" style="font-size:15px;padding:8px 12px;">✅ ${escapeHtml(j.name)} (CLEARED)</span>`
                  : `<button class="btn btn-yellow btn-sm" type="button" onclick="window.__polAction('${r.request_id}','CLEAR_JUNCTION','${j.id}')">🚦 Clear: ${escapeHtml(j.name)}</button>`
              )
              .join("")}
          </div>
        </div>
      </div>`
      )
      .join("");
  }

  async function renderPoliceMap() {
    if (typeof L === "undefined") return;
    if (!state.policeMap) {
      state.policeMap = L.map("police-map").setView([19.04, 72.85], 12);
      L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
        attribution: "© OpenStreetMap contributors",
      }).addTo(state.policeMap);
    } else {
      state.policeMap.invalidateSize();
    }
    state.policeLayers.forEach((l) => state.policeMap.removeLayer(l));
    state.policeLayers = [];

    const req = state.policeRequests[0];
    if (!req) return;
    const route = await fetchOsrmRoute(req.origin_lat, req.origin_lng, req.hospital_lat, req.hospital_lng);
    const line = L.polyline(route.latlngs, {
      color: req.status === "CORRIDOR_CLEARED" ? "#15803D" : "#DC2626",
      weight: 6,
    }).addTo(state.policeMap);
    const m1 = L.circleMarker([req.origin_lat, req.origin_lng], { radius: 9, color: "#111827", fillColor: "#FACC15", fillOpacity: 1 }).addTo(state.policeMap).bindPopup("Ambulance Position");
    const m2 = L.circleMarker([req.hospital_lat, req.hospital_lng], { radius: 10, color: "#8E0000", fillColor: "#DC2626", fillOpacity: 1 }).addTo(state.policeMap).bindPopup(escapeHtml(req.hospital_name));
    state.policeLayers.push(line, m1, m2);
    state.policeMap.fitBounds(L.featureGroup(state.policeLayers).getBounds().pad(0.25));
  }

  window.__polAction = async (reqId, action, junctionId) => {
    try {
      await api(`/api/police/requests/${reqId}/action`, {
        method: "POST",
        body: JSON.stringify({ action, junction_id: junctionId }),
      });
      await loadPolice();
      await renderPoliceMap();
      await refreshCasesOnly();
      showToast(`Police updated: ${action.replace(/_/g, " ")}`);
    } catch (err) {
      showToast(err.message);
    }
  };

  // ---- Encrypted Yellow Medical History Gallery ----
  async function loadVault() {
    const data = await api("/api/vault");
    state.vaultItems = data.items || [];
    $("home-vault-count").textContent = state.vaultItems.length;
    renderVaultGallery();
  }

  function renderVaultGallery() {
    const grid = $("vault-gallery");
    if (!state.vaultItems.length) {
      grid.innerHTML = `<div class="card card-yellow" style="grid-column:1/-1;">No encrypted medical records yet. Add a report above and watch it get locked with AES-256-GCM before leaving your device!</div>`;
      return;
    }

    grid.innerHTML = state.vaultItems
      .map((item) => {
        const dec = state.decryptedMap[item.id];
        if (dec) {
          const isImg = dec.file_data_url && String(dec.file_mime || "").startsWith("image/");
          const safeTitle = escapeHtml(dec.title || "Medical Report");
          return `
            <div class="vault-item">
              <div style="display:flex;justify-content:space-between;align-items:center;">
                <span class="tag tag-green">Unlocked</span>
                <button class="btn btn-white btn-sm" style="min-height:34px;padding:2px 8px;" onclick="window.__delVault('${item.id}')">Delete</button>
              </div>
              <strong style="font-size:19px;">${safeTitle}</strong>
              <div class="muted">${escapeHtml(item.doc_type)} • ${escapeHtml(item.record_date)}</div>
              ${isImg ? `<img src="${dec.file_data_url}" class="vault-preview" alt="${safeTitle}" style="cursor:pointer;" onclick="window.__viewVaultPhoto('${item.id}')" />` : ""}
              <p style="margin:4px 0;">${escapeHtml(dec.notes || "No extra notes.")}</p>
              <div class="btn-group" style="margin-top:auto;">
                ${isImg ? `<button class="btn btn-dark btn-sm" type="button" onclick="window.__viewVaultPhoto('${item.id}')">View Photo</button>` : ""}
                <button class="btn btn-yellow btn-sm" type="button" onclick="window.__downloadVault('${item.id}')">Download</button>
              </div>
            </div>
          `;
        }
        return `
          <div class="vault-item">
            <div style="display:flex;justify-content:space-between;align-items:center;">
              <span class="tag tag-yellow">Locked</span>
              <button class="btn btn-white btn-sm" style="min-height:34px;padding:2px 8px;" onclick="window.__delVault('${item.id}')">Delete</button>
            </div>
            <strong>Record ${escapeHtml(item.id)}</strong>
            <div class="muted">${escapeHtml(item.doc_type)} • ${escapeHtml(item.record_date)}</div>
            <div class="cipher-box" style="font-size:11px;">${escapeHtml((item.ciphertext_b64 || "").slice(0, 68))}...</div>
            <button class="btn btn-dark btn-sm" type="button" onclick="window.__unlockOne('${item.id}')">Unlock with Passphrase</button>
          </div>
        `;
      })
      .join("");
  }

  window.__viewVaultPhoto = (id) => {
    const dec = state.decryptedMap[id];
    if (!dec || !dec.file_data_url) return showToast("No photo attached to this record.");
    const modal = $("photo-modal");
    $("photo-modal-title").textContent = dec.title || "Medical Report";
    $("photo-modal-img").src = dec.file_data_url;
    const dl = $("photo-modal-dl");
    dl.href = dec.file_data_url;
    dl.download = `${(dec.title || "report").replace(/[^a-z0-9-_]+/gi, "_")}.${(dec.file_mime || "image/png").split("/")[1] || "png"}`;
    modal.style.display = "flex";
  };

  window.__downloadVault = (id) => {
    const dec = state.decryptedMap[id];
    const item = state.vaultItems.find((x) => x.id === id);
    if (!dec) return showToast("Unlock the record first to download.");
    const baseName = (dec.title || id).replace(/[^a-z0-9-_]+/gi, "_");
    const a = document.createElement("a");
    if (dec.file_data_url) {
      const ext = (dec.file_mime || "application/octet-stream").split("/")[1] || "bin";
      a.href = dec.file_data_url;
      a.download = `${baseName}.${ext.replace("jpeg", "jpg")}`;
    } else {
      const content = `Title: ${dec.title || "Medical Report"}\nType: ${item?.doc_type || ""}\nDate: ${item?.record_date || ""}\n\nNotes:\n${dec.notes || ""}\n`;
      a.href = URL.createObjectURL(new Blob([content], { type: "text/plain" }));
      a.download = `${baseName}.txt`;
    }
    document.body.appendChild(a);
    a.click();
    a.remove();
    showToast("Download started.");
  };

  function fileToDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }

  async function saveVaultRecord() {
    const pass = $("vault-pass").value;
    const title = $("vault-title").value.trim() || "Medical Report";
    const docType = $("vault-type").value;
    const recDate = $("vault-date").value || new Date().toISOString().slice(0, 10);
    const notes = $("vault-notes").value.trim();
    const fileInput = $("vault-file");
    let fileDataUrl = null;
    let fileMime = null;
    if (fileInput.files && fileInput.files[0]) {
      if (fileInput.files[0].size > 4 * 1024 * 1024) {
        return showToast("Please pick a file under 4 MB for the demo.");
      }
      fileMime = fileInput.files[0].type;
      fileDataUrl = await fileToDataUrl(fileInput.files[0]);
    }

    try {
      const payload = { title, notes, file_data_url: fileDataUrl, file_mime: fileMime };
      const encrypted = await window.VaultCrypto.encryptPayload(payload, pass);
      const res = await api("/api/vault", {
        method: "POST",
        body: JSON.stringify({
          ...encrypted,
          doc_type: docType,
          record_date: recDate,
          mime_type: fileMime || "application/json",
        }),
      });
      state.decryptedMap[res.item.id] = payload;
      $("vault-title").value = "";
      $("vault-notes").value = "";
      $("vault-file").value = "";
      await loadVault();
      showToast("Record encrypted and saved to Gallery.");
    } catch (err) {
      showToast(`Encryption error: ${err.message}`);
    }
  }

  async function unlockAllVault() {
    const pass = $("vault-pass").value;
    let ok = 0;
    let fail = 0;
    for (const item of state.vaultItems) {
      try {
        state.decryptedMap[item.id] = await window.VaultCrypto.decryptPayload(item, pass);
        ok++;
      } catch {
        fail++;
      }
    }
    renderVaultGallery();
    showToast(fail > 0 ? `Unlocked ${ok}, failed ${fail} (wrong passphrase).` : `🔓 Decrypted ${ok} record(s) locally.`);
  }

  window.__unlockOne = async (id) => {
    const item = state.vaultItems.find((x) => x.id === id);
    if (!item) return;
    try {
      state.decryptedMap[id] = await window.VaultCrypto.decryptPayload(item, $("vault-pass").value);
      renderVaultGallery();
      showToast("🔓 Record decrypted locally.");
    } catch {
      showToast("❌ Wrong passphrase — cannot decrypt ciphertext.");
    }
  };

  window.__delVault = async (id) => {
    try {
      await api(`/api/vault/${id}`, { method: "DELETE" });
      delete state.decryptedMap[id];
      await loadVault();
      showToast("Deleted encrypted record.");
    } catch (err) {
      showToast(err.message);
    }
  };

  async function runBreachTest() {
    const data = await api("/api/vault/breach-dump");
    $("breach-panel").style.display = "block";
    $("breach-dump-box").textContent = JSON.stringify(data, null, 2);
  }

  // ---- Simulation & Audit ----
  async function loadAudit() {
    const data = await api("/api/audit");
    $("audit-log-list").innerHTML = (data.audit_log || [])
      .map((a) => `<li><strong>${fmtTime(a.timestamp)}</strong> [${escapeHtml(a.actor)}] <strong>${escapeHtml(a.action)}</strong> — ${escapeHtml(a.detail)}</li>`)
      .join("");
  }

  async function triggerSim(event) {
    try {
      const data = await api("/api/simulate/event", {
        method: "POST",
        body: JSON.stringify({ event }),
      });
      state.simulation = data.simulation || state.simulation;
      state.hospitals = data.hospitals || state.hospitals;
      renderHazardBanner();
      if (data.cases && data.cases[0]) renderCriticalCase(data.cases[0]);
      renderHospitalBoard();
      loadAudit();
      showToast(`Simulation triggered: ${event}`);
    } catch (err) {
      showToast(err.message);
    }
  }

  // ---- Chatbot ----
  function addChatBubble(text, who) {
    const div = document.createElement("div");
    div.className = `chat-bubble ${who}`;
    div.textContent = text;
    $("chat-messages").appendChild(div);
    $("chat-messages").scrollTop = $("chat-messages").scrollHeight;
  }

  async function sendChat(msgOverride) {
    const input = $("chat-input");
    const msg = (msgOverride ?? input.value).trim();
    if (!msg) return;
    if (!msgOverride) input.value = "";
    addChatBubble(msg, "user");
    try {
      const data = await api("/api/chat", {
        method: "POST",
        body: JSON.stringify({ message: msg }),
      });
      addChatBubble(data.reply, "bot");
    } catch (err) {
      addChatBubble(`Sorry, could not reach helper (${err.message}).`, "bot");
    }
  }

  function readHomeAloud() {
    if (!("speechSynthesis" in window)) {
      return showToast("Read-aloud is not supported in this browser.");
    }
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(
      "Welcome to Mumbai Emergency Route. Tap the big red Critical button to call a 108 ambulance and automatically get routed to the best ready hospital. Tap Non-Critical to compare hospital expenses within your budget. Your encrypted medical reports are in the highlighted yellow box."
    );
    utter.rate = 0.92;
    window.speechSynthesis.speak(utter);
    showToast("🔊 Reading options aloud...");
  }

  // ---- Refresh & Real-time SSE ----
  async function refreshCasesOnly() {
    const data = await api("/api/cases");
    if (data.cases && data.cases[0]) {
      renderCriticalCase(data.cases[0]);
    } else {
      renderCriticalCase(null);
    }
    renderHospitalBoard();
  }

  async function refreshAll() {
    try {
      const [hData, cpData, cData, vData] = await Promise.all([
        api("/api/hospitals"),
        api("/api/cost-profiles"),
        api("/api/cases"),
        api("/api/vault"),
      ]);
      state.hospitals = hData.hospitals || [];
      state.simulation = hData.simulation || state.simulation;
      state.costProfiles = cpData.profiles || [];
      state.vaultItems = vData.items || [];
      $("home-vault-count").textContent = state.vaultItems.length;
      populateInjuryDropdown();
      renderHazardBanner();
      if (cData.cases && cData.cases[0]) {
        renderCriticalCase(cData.cases[0]);
      }
      renderHospitalBoard();
    } catch (err) {
      showToast(`Backend connection issue: ${err.message}`);
    }
  }

  function connectLiveStream() {
    try {
      const es = new EventSource("/api/stream");
      es.addEventListener("case_created", (e) => {
        const d = JSON.parse(e.data);
        renderCriticalCase(d.case);
        renderHospitalBoard();
      });
      es.addEventListener("case_updated", (e) => {
        const d = JSON.parse(e.data);
        renderCriticalCase(d.case);
        renderHospitalBoard();
      });
      es.addEventListener("hospitals_updated", () => refreshAll());
      es.addEventListener("police_updated", () => loadPolice());
      es.addEventListener("vault_updated", () => loadVault());
      es.addEventListener("sim_updated", () => refreshAll());
      es.onerror = () => {
        es.close();
        // Fallback polling for PowerShell server without SSE
        setInterval(() => {
          if (state.view === "hospital" || state.view === "critical") refreshCasesOnly().catch(() => {});
          if (state.view === "police") loadPolice().catch(() => {});
        }, 5000);
      };
    } catch {
      // ignore
    }
  }

  // ---- Wire DOM Listeners ----
  function init() {
    $("vault-date").value = new Date().toISOString().slice(0, 10);

    document.querySelectorAll(".nav-btn[data-view]").forEach((b) => {
      b.addEventListener("click", () => switchView(b.dataset.view));
    });
    document.querySelectorAll(".mob-nav-btn[data-view]").forEach((b) => {
      b.addEventListener("click", () => switchView(b.dataset.view));
    });
    document.querySelectorAll("[data-goto]").forEach((b) => {
      b.addEventListener("click", () => switchView(b.dataset.goto));
    });
    $("brand-home").addEventListener("click", () => switchView("home"));

    // Home 2-option opening buttons
    $("open-critical-btn").addEventListener("click", () => {
      switchView("critical");
      if (!state.activeCase) {
        // Auto-call & route immediately without forcing user to pick a hospital
        dispatchCritical();
      }
    });
    $("open-noncritical-btn").addEventListener("click", () => switchView("noncritical"));
    $("open-vault-from-home").addEventListener("click", () => switchView("vault"));
    $("home-read-aloud-btn").addEventListener("click", readHomeAloud);

    // Emergency type buttons
    document.querySelectorAll(".etype-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll(".etype-btn").forEach((x) => x.classList.remove("selected"));
        btn.classList.add("selected");
        state.selectedEtype = btn.dataset.etype;
      });
    });

    $("dispatch-critical-btn").addEventListener("click", dispatchCritical);

    $("push-vital-btn").addEventListener("click", async () => {
      if (!state.activeCase) return;
      try {
        const data = await api(`/api/cases/${state.activeCase.case_id}/vitals`, {
          method: "POST",
          body: JSON.stringify({
            bp: $("vital-bp").value,
            spo2: Number($("vital-spo2").value),
            hr: Number($("vital-hr").value),
            note: $("vital-note").value,
          }),
        });
        renderCriticalCase(data.case);
        renderHospitalBoard();
        showToast("📡 Live vitals pushed to Hospital ER!");
      } catch (err) {
        showToast(err.message);
      }
    });

    $("pivot-btn").addEventListener("click", async () => {
      if (!state.activeCase) return;
      try {
        const data = await api(`/api/cases/${state.activeCase.case_id}/pivot`, {
          method: "POST",
          body: JSON.stringify({ reason: "Traffic/Flood or ICU loss — manual one-tap pivot" }),
        });
        renderCriticalCase(data.case);
        renderHospitalBoard();
        showToast(`🔁 Pivoted to ${data.case.primary_hospital.short_name}! Records carried over.`);
      } catch (err) {
        showToast(err.message);
      }
    });

    $("police-req-btn").addEventListener("click", async () => {
      if (!state.activeCase) return;
      try {
        const data = await api("/api/police/requests", {
          method: "POST",
          body: JSON.stringify({ case_id: state.activeCase.case_id }),
        });
        showToast(`👮 Green Corridor sent to ${data.request.division} (zero PII shared).`);
        await loadPolice();
        await refreshCasesOnly();
      } catch (err) {
        showToast(err.message);
      }
    });

    $("share-vault-btn").addEventListener("click", async () => {
      if (!state.activeCase) return;
      try {
        const data = await api(`/api/cases/${state.activeCase.case_id}/share-vault`, {
          method: "POST",
          body: JSON.stringify({}),
        });
        renderCriticalCase(data.case);
        renderHospitalBoard();
        showToast("🔒 Encrypted records shared with receiving ER (TTL-limited).");
      } catch (err) {
        showToast(err.message);
      }
    });

    $("nc-search-btn").addEventListener("click", runNonCriticalSearch);
    $("srch-btn")?.addEventListener("click", runHospitalSearch);
    $("srch-q")?.addEventListener("input", runHospitalSearch);
    $("hosp-refresh-btn").addEventListener("click", refreshAll);

    // Vault
    $("vault-save-btn").addEventListener("click", saveVaultRecord);
    $("vault-unlock-btn").addEventListener("click", unlockAllVault);
    $("vault-breach-btn").addEventListener("click", runBreachTest);

    // Simulation
    document.querySelectorAll(".sim-btn").forEach((b) => {
      b.addEventListener("click", () => triggerSim(b.dataset.sim));
    });

    // Chatbot
    $("chat-fab").addEventListener("click", () => $("chat-drawer").classList.toggle("open"));
    $("chat-close-btn").addEventListener("click", () => $("chat-drawer").classList.remove("open"));
    $("chat-send-btn").addEventListener("click", () => sendChat());
    $("chat-input").addEventListener("keydown", (e) => {
      if (e.key === "Enter") sendChat();
    });
    document.querySelectorAll(".chat-chip").forEach((chip) => {
      chip.addEventListener("click", () => sendChat(chip.dataset.q));
    });

    // Always poll gently so bed confirmation notification shows up immediately on PowerShell server too
    setInterval(() => {
      if (state.activeCase || state.view === "critical" || state.view === "hospital") {
        refreshCasesOnly().catch(() => {});
      }
    }, 3500);

    refreshAll().then(() => connectLiveStream());
  }

  document.addEventListener("DOMContentLoaded", init);
})();
