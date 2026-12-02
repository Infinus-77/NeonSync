// eod-review.js — NeonSync EOD Review
// Admin + super admin only: read every end-of-day report in the company.

import { db } from "./firebase-config.js";
import {
  collection,
  query,
  where,
  onSnapshot,
  getDocs,
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";

import { requireAuth } from "./auth-guard.js";
import { renderSidebar } from "./sidebar.js";
import { initNotifications } from "./notifications.js";
import {
  showToast,
  sanitizeHtml,
  timeAgo,
  formatDateTime,
  roleBadge,
  avatarHTML,
} from "./utils.js";

// ─── State ────────────────────────────────────────────────────────────────────
let currentUser = null;
let allReports = [];
let allUsers = [];
let userMap = {};
let activeRange = "7";

// ─── Boot ─────────────────────────────────────────────────────────────────────
requireAuth(boot, ["super_admin", "admin"]);

async function boot(user) {
  currentUser = user;
  renderSidebar("eod-review", user);
  initNotifications(user.id);

  bindUI();
  updateSubtitle();

  await loadUsers();
  listenReports();
}

// ─── Users ────────────────────────────────────────────────────────────────────
async function loadUsers() {
  try {
    const snap = await getDocs(
      query(collection(db, "users"), where("companyId", "==", currentUser.companyId)),
    );

    allUsers = snap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => displayName(a).localeCompare(displayName(b)));

    userMap = {};
    allUsers.forEach((u) => {
      userMap[u.id] = u;
    });

    populateMemberFilter();
    updateStats();
  } catch (err) {
    console.error("Failed to load users for EOD review:", err);
  }
}

function populateMemberFilter() {
  const select = document.getElementById("eod-member-filter");
  if (!select) return;

  select.innerHTML = `
    <option value="">All Members</option>
    ${allUsers
      .map(
        (u) =>
          `<option value="${sanitizeHtml(u.id)}">${sanitizeHtml(displayName(u))}</option>`,
      )
      .join("")}`;
}

// ─── Reports listener ─────────────────────────────────────────────────────────
function listenReports() {
  const q = query(
    collection(db, "eodReports"),
    where("companyId", "==", currentUser.companyId),
  );

  onSnapshot(
    q,
    (snap) => {
      allReports = snap.docs
        .map((d) => ({ id: d.id, ...d.data() }))
        .sort((a, b) => {
          const byDate = String(b.date || "").localeCompare(String(a.date || ""));
          if (byDate !== 0) return byDate;
          return (b.updatedAt?.toMillis?.() || 0) - (a.updatedAt?.toMillis?.() || 0);
        });

      updateStats();
      updateSubtitle();
      renderFeed();
    },
    (err) => {
      console.error("EOD review listener error:", err);
      showToast("Failed to load EOD reports", "error");
      renderFeed();
    },
  );
}

// ─── Stats ────────────────────────────────────────────────────────────────────
function updateStats() {
  const today = todayKey();
  const todayReports = allReports.filter((r) => r.date === today);
  const submittedToday = new Set(todayReports.map((r) => r.userId)).size;
  const expected = allUsers.length;
  const pendingToday = Math.max(0, expected - submittedToday);

  setText("stat-eod-today", submittedToday);
  setText("stat-eod-pending", pendingToday);
  setText("stat-eod-total", allReports.length);
}

function setText(id, value) {
  const el = document.getElementById(id);
  if (el) el.textContent = value;
}

function updateSubtitle() {
  const el = document.getElementById("eod-review-subtitle");
  if (!el) return;

  const authors = new Set(allReports.map((r) => r.userId)).size;
  const rangeLabel = {
    today: "showing today",
    7: "showing the last 7 days",
    30: "showing the last 30 days",
    all: "showing all time",
  }[activeRange] || "";

  el.textContent = allReports.length
    ? `${allReports.length} total report${allReports.length !== 1 ? "s" : ""} from ${authors} team member${authors !== 1 ? "s" : ""} · ${rangeLabel}`
    : "Read every end-of-day report from your team";
}

// ─── Filtering ────────────────────────────────────────────────────────────────
function filteredReports() {
  const search = (document.getElementById("eod-search")?.value || "").trim().toLowerCase();
  const member = document.getElementById("eod-member-filter")?.value || "";

  return allReports.filter((r) => {
    if (!inActiveRange(r.date)) return false;
    if (member && r.userId !== member) return false;

    if (search) {
      const u = userMap[r.userId];
      const haystack = [
        r.userName,
        u ? displayName(u) : "",
        r.work,
        r.blockers,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(search)) return false;
    }

    return true;
  });
}

function inActiveRange(dateKey) {
  if (activeRange === "all") return true;
  if (!dateKey) return false;

  if (activeRange === "today") return dateKey === todayKey();

  const days = Number(activeRange);
  if (!Number.isFinite(days)) return true;

  const cutoff = new Date();
  cutoff.setHours(0, 0, 0, 0);
  cutoff.setDate(cutoff.getDate() - (days - 1));

  const d = dateFromKey(dateKey);
  if (isNaN(d.getTime())) return false;
  d.setHours(0, 0, 0, 0);

  return d >= cutoff;
}

// ─── Feed render ──────────────────────────────────────────────────────────────
function renderFeed() {
  const feed = document.getElementById("eod-feed");
  if (!feed) return;

  const reports = filteredReports();
  updateSubtitle();

  if (!reports.length) {
    const message = allReports.length
      ? "No EOD reports match your filters."
      : "No EOD reports have been submitted yet.";

    feed.innerHTML = `
      <div class="empty-state" style="padding:48px 20px;">
        <i class="ph ph-notebook"></i>
        <p>${message}</p>
      </div>`;
    return;
  }

  const groups = new Map();
  reports.forEach((r) => {
    const key = r.date || "unknown";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  });

  feed.innerHTML = Array.from(groups.entries())
    .map(([date, items]) => `
      <section class="eod-date-group">
        <div class="eod-date-header">
          <span>${formatReportDate(date)}</span>
          <span class="eod-date-count">${items.length} report${items.length !== 1 ? "s" : ""}</span>
        </div>
        <div class="eod-feed-grid">
          ${items.map(buildCard).join("")}
        </div>
      </section>
    `)
    .join("");
}

function buildCard(report) {
  const user = userMap[report.userId];
  const name = reportUserName(report);
  const role = normalizeRole(user?.role || report.userRole);
  const profile = {
    displayName: name,
    photoURL: user?.photoURL || report.userPhotoURL || "",
  };

  return `
    <article class="eod-card" data-id="${sanitizeHtml(report.id)}" tabindex="0" role="button"
      aria-label="Read EOD report from ${sanitizeHtml(name)}">
      <div class="eod-card-head">
        <div class="eod-avatar">${avatarHTML(profile, 36)}</div>
        <div style="flex:1;min-width:0;">
          <div class="eod-card-name">${sanitizeHtml(name)}</div>
          <div class="eod-card-meta">
            ${roleBadge(role)}
            <span style="opacity:0.6;">·</span>
            <span>${timeAgo(report.updatedAt || report.createdAt)}</span>
          </div>
        </div>
        <i class="ph ph-caret-right eod-card-caret" aria-hidden="true"></i>
      </div>

      <p class="eod-card-preview">${sanitizeHtml(report.work || "")}</p>

      ${report.blockers
        ? `<div class="eod-blocker-note eod-blocker-clamp">
             <i class="ph ph-warning-circle"></i>
             <span>${sanitizeHtml(report.blockers)}</span>
           </div>`
        : ""}

      <div class="eod-card-footer">
        <span><i class="ph ph-envelope-simple-open"></i> Read full report</span>
      </div>
    </article>`;
}

// ─── View modal ───────────────────────────────────────────────────────────────
function openViewModal(report) {
  const overlay = document.getElementById("eod-view-modal");
  if (!overlay) return;

  const user = userMap[report.userId];
  const name = reportUserName(report);
  const role = normalizeRole(user?.role || report.userRole);
  const profile = {
    displayName: name,
    photoURL: user?.photoURL || report.userPhotoURL || "",
  };

  const avatarEl = document.getElementById("eod-view-avatar");
  if (avatarEl) avatarEl.innerHTML = avatarHTML(profile, 42);

  setText("eod-view-name", name);

  const meta = document.getElementById("eod-view-meta");
  if (meta) {
    meta.innerHTML = `
      <span>${formatReportDate(report.date)}</span>
      <span style="opacity:0.6;">·</span>
      <span>Submitted ${formatDateTime(report.createdAt)}</span>
    `;
  }

  const roleEl = document.getElementById("eod-view-role");
  if (roleEl) roleEl.innerHTML = roleBadge(role);

  const workEl = document.getElementById("eod-view-work");
  if (workEl) workEl.textContent = report.work || "No details provided.";

  const blockersSection = document.getElementById("eod-view-blockers-section");
  const blockersEl = document.getElementById("eod-view-blockers");
  if (blockersSection && blockersEl) {
    if (report.blockers) {
      blockersSection.style.display = "block";
      blockersEl.innerHTML = `<i class="ph ph-warning-circle"></i><span>${sanitizeHtml(report.blockers)}</span>`;
    } else {
      blockersSection.style.display = "none";
      blockersEl.innerHTML = "";
    }
  }

  const footer = document.getElementById("eod-view-footer");
  if (footer) {
    const updated = report.updatedAt?.toMillis?.();
    const created = report.createdAt?.toMillis?.();
    const edited = updated && created && updated > created + 60000;
    footer.innerHTML = `
      <span><i class="ph ph-clock"></i> Last updated ${timeAgo(report.updatedAt || report.createdAt)}</span>
      ${edited ? '<span class="badge badge-in-progress">Edited</span>' : '<span class="badge badge-pending">Original</span>'}
    `;
  }

  overlay.classList.add("active");
}

function closeViewModal() {
  document.getElementById("eod-view-modal")?.classList.remove("active");
}

// ─── UI bindings ──────────────────────────────────────────────────────────────
function bindUI() {
  document.getElementById("eod-search")?.addEventListener("input", renderFeed);
  document.getElementById("eod-member-filter")?.addEventListener("change", renderFeed);

  document.querySelectorAll("[data-range]").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeRange = btn.dataset.range;
      document.querySelectorAll("[data-range]").forEach((b) => {
        b.classList.toggle("active", b === btn);
      });
      renderFeed();
    });
  });

  const feed = document.getElementById("eod-feed");
  feed?.addEventListener("click", (e) => {
    const card = e.target.closest(".eod-card");
    if (!card) return;
    const report = allReports.find((r) => r.id === card.dataset.id);
    if (report) openViewModal(report);
  });

  feed?.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    const card = e.target.closest(".eod-card");
    if (!card) return;
    e.preventDefault();
    const report = allReports.find((r) => r.id === card.dataset.id);
    if (report) openViewModal(report);
  });

  document.getElementById("eod-view-close-btn")?.addEventListener("click", closeViewModal);

  document.getElementById("eod-view-modal")?.addEventListener("click", (e) => {
    if (e.target.id === "eod-view-modal") closeViewModal();
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeViewModal();
  });
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
function displayName(user) {
  return user?.displayName || user?.name || user?.email || "Unknown";
}

function reportUserName(report) {
  const user = userMap[report.userId];
  return (user && displayName(user)) || report.userName || "Unknown";
}

function normalizeRole(role) {
  const value = String(role || "member").toLowerCase().replace(/\s+/g, "_");
  return ["super_admin", "admin", "member", "college_ambassador"].includes(value)
    ? value
    : "member";
}

function todayKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function yesterdayKey() {
  const d = new Date();
  d.setDate(d.getDate() - 1);
  return todayKey(d);
}

function dateFromKey(key) {
  const [y, m, d] = String(key || "").split("-").map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
}

function formatReportDate(key) {
  if (key === todayKey()) return "Today";
  if (key === yesterdayKey()) return "Yesterday";

  const d = dateFromKey(key);
  if (isNaN(d.getTime())) return "Unknown date";

  return d.toLocaleDateString("en-US", {
    weekday: "long",
    month: "short",
    day: "numeric",
    year: d.getFullYear() !== new Date().getFullYear() ? "numeric" : undefined,
  });
}
