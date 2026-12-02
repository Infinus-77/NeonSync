// eod.js — NeonSync End-of-Day Reports
// Every member (any role) can submit one report per day, edit it, or delete it.
// Admins and super admins review everything from eod-review.html.

import { db } from "./firebase-config.js";
import {
  collection,
  query,
  where,
  onSnapshot,
  doc,
  setDoc,
  deleteDoc,
  serverTimestamp,
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";

import { requireAuth } from "./auth-guard.js";
import { renderSidebar } from "./sidebar.js";
import { initNotifications } from "./notifications.js";
import {
  showToast,
  showConfirm,
  sanitizeHtml,
  timeAgo,
} from "./utils.js";

// ─── State ────────────────────────────────────────────────────────────────────
let currentUser = null;
let myReports = [];
let todayReport = null;
let formDirty = false;

// ─── Boot ─────────────────────────────────────────────────────────────────────
requireAuth(boot);

function boot(user) {
  currentUser = user;
  renderSidebar("eod", user);
  initNotifications(user.id);

  bindUI();
  updateSubtitle();
  listenMyReports();
}

// ─── Firestore listener (own reports only) ────────────────────────────────────
function listenMyReports() {
  const q = query(
    collection(db, "eodReports"),
    where("companyId", "==", currentUser.companyId),
    where("userId", "==", currentUser.id),
  );

  onSnapshot(
    q,
    (snap) => {
      myReports = snap.docs
        .map((d) => ({ id: d.id, ...d.data() }))
        .sort((a, b) => {
          const byDate = String(b.date || "").localeCompare(String(a.date || ""));
          if (byDate !== 0) return byDate;
          return (b.updatedAt?.toMillis?.() || 0) - (a.updatedAt?.toMillis?.() || 0);
        });

      todayReport = myReports.find((r) => r.date === todayKey()) || null;

      // Prefill today's saved report once, but never overwrite active typing.
      if (todayReport && !formDirty) prefillForm(todayReport);

      updateFormState();
      renderHistory();
      updateSubtitle();
    },
    (err) => {
      console.error("EOD reports listener error:", err);
      showToast("Failed to load your EOD reports", "error");
      renderHistory();
    },
  );
}

// ─── Form ─────────────────────────────────────────────────────────────────────
function bindUI() {
  const workEl = document.getElementById("eod-work");
  const blockersEl = document.getElementById("eod-blockers");

  workEl?.addEventListener("input", () => {
    formDirty = true;
    updateCharCount();
  });
  blockersEl?.addEventListener("input", () => {
    formDirty = true;
  });

  document.getElementById("eod-form")?.addEventListener("submit", handleSubmit);

  // Delegated events for the history list
  document.getElementById("eod-history")?.addEventListener("click", async (e) => {
    const readMore = e.target.closest(".eod-read-more");
    if (readMore) {
      toggleReadMore(readMore);
      return;
    }

    const editBtn = e.target.closest(".eod-edit-today");
    if (editBtn) {
      document.getElementById("eod-form")?.scrollIntoView({ behavior: "smooth", block: "center" });
      document.getElementById("eod-work")?.focus();
      return;
    }

    const deleteBtn = e.target.closest(".eod-delete-btn");
    if (deleteBtn) {
      await handleDelete(deleteBtn.dataset.id);
    }
  });

  updateCharCount();
}

function prefillForm(report) {
  const workEl = document.getElementById("eod-work");
  const blockersEl = document.getElementById("eod-blockers");
  if (!workEl || !blockersEl) return;

  workEl.value = report.work || "";
  blockersEl.value = report.blockers || "";
  updateCharCount();
}

function updateCharCount() {
  const workEl = document.getElementById("eod-work");
  const counter = document.getElementById("eod-char-count");
  if (!workEl || !counter) return;
  counter.textContent = `${workEl.value.length} / 5000`;
}

function updateFormState() {
  const statusEl = document.getElementById("eod-status");
  const submitLabel = document.getElementById("eod-submit-label");
  const hintEl = document.getElementById("eod-hint-text");
  const submitBtn = document.getElementById("eod-submit-btn");

  if (statusEl) {
    statusEl.textContent = todayReport ? "Submitted" : "Not submitted";
    statusEl.className = `badge ${todayReport ? "badge-completed" : "badge-pending"}`;
  }

  if (submitLabel) {
    submitLabel.textContent = todayReport ? "Update Report" : "Submit Report";
  }

  if (submitBtn) {
    const icon = submitBtn.querySelector("i");
    if (icon) {
      icon.className = todayReport ? "ph ph-arrows-clockwise" : "ph ph-paper-plane-tilt";
    }
  }

  if (hintEl) {
    if (todayReport) {
      hintEl.textContent = `One report per day — you can update it anytime · last updated ${timeAgo(todayReport.updatedAt || todayReport.createdAt)}.`;
    } else {
      hintEl.textContent = "One report per day — you can update it anytime · visible to admins and super admins for review.";
    }
  }
}

async function handleSubmit(e) {
  e.preventDefault();

  const workEl = document.getElementById("eod-work");
  const blockersEl = document.getElementById("eod-blockers");
  const submitBtn = document.getElementById("eod-submit-btn");
  const submitLabel = document.getElementById("eod-submit-label");

  const work = (workEl?.value || "").trim();
  const blockers = (blockersEl?.value || "").trim();

  if (!work) {
    showToast("Please write what you worked on today", "warning");
    workEl?.focus();
    return;
  }

  if (submitBtn) submitBtn.disabled = true;
  if (submitLabel) submitLabel.textContent = "Saving...";

  const date = todayKey();
  const existingReport = myReports.find((r) => r.date === date) || null;
  const reportRef = doc(db, "eodReports", reportDocId(currentUser.id, date));

  const payload = {
    companyId: currentUser.companyId,
    userId: currentUser.id,
    userName: currentUser.displayName || currentUser.name || currentUser.email || "Unknown",
    userRole: currentUser.role || "member",
    userPhotoURL: currentUser.photoURL || "",
    date,
    work,
    blockers,
    updatedAt: serverTimestamp(),
  };

  // Keep the original submission time when editing an existing report.
  if (!existingReport) payload.createdAt = serverTimestamp();

  try {
    await setDoc(reportRef, payload, { merge: true });
    formDirty = false;
    showToast(existingReport ? "EOD report updated!" : "EOD report submitted!", "success");
  } catch (err) {
    console.error("Save EOD report error:", err);
    showToast("Failed to save EOD report", "error");
  } finally {
    if (submitBtn) submitBtn.disabled = false;
    // onSnapshot will settle the final label, but keep it sensible if the write failed.
    if (submitLabel) submitLabel.textContent = existingReport ? "Update Report" : "Submit Report";
  }
}

async function handleDelete(reportId) {
  const report = myReports.find((r) => r.id === reportId);
  if (!report) return;

  const ok = await showConfirm(`Delete your EOD report for ${formatReportDate(report.date)}? This cannot be undone.`);
  if (!ok) return;

  try {
    await deleteDoc(doc(db, "eodReports", reportId));
    showToast("EOD report deleted", "success");

    if (reportId === reportDocId(currentUser.id, todayKey())) {
      const workEl = document.getElementById("eod-work");
      const blockersEl = document.getElementById("eod-blockers");
      if (workEl) workEl.value = "";
      if (blockersEl) blockersEl.value = "";
      formDirty = false;
      updateCharCount();
    }
  } catch (err) {
    console.error("Delete EOD report error:", err);
    showToast("Failed to delete EOD report", "error");
  }
}

// ─── History render ───────────────────────────────────────────────────────────
function renderHistory() {
  const el = document.getElementById("eod-history");
  const countEl = document.getElementById("eod-history-count");
  if (!el) return;

  if (countEl) {
    countEl.textContent = myReports.length
      ? `${myReports.length} report${myReports.length !== 1 ? "s" : ""}`
      : "";
  }

  if (!myReports.length) {
    el.innerHTML = `
      <div class="empty-state" style="padding:28px 20px;">
        <i class="ph ph-notebook"></i>
        <p>No EOD reports yet — submit your first one today.</p>
      </div>`;
    return;
  }

  el.innerHTML = myReports.map(buildHistoryItem).join("");
  requestAnimationFrame(setupReadMoreButtons);
}

function buildHistoryItem(report) {
  const isToday = report.date === todayKey();

  return `
    <article class="eod-history-item">
      <div class="eod-history-head">
        <span class="eod-history-date">
          <i class="ph ph-calendar-blank"></i>
          ${formatReportDate(report.date)}
          ${isToday ? '<span class="badge badge-completed" style="margin-left:2px;">Today</span>' : ""}
        </span>
        <div style="display:flex;align-items:center;gap:4px;">
          <span class="eod-history-meta">${timeAgo(report.updatedAt || report.createdAt)}</span>
          <button class="eod-delete-btn" data-id="${sanitizeHtml(report.id)}" title="Delete this report" aria-label="Delete EOD report from ${formatReportDate(report.date)}">
            <i class="ph ph-trash"></i>
          </button>
        </div>
      </div>

      <p class="eod-report-text clamped">${sanitizeHtml(report.work || "")}</p>

      ${report.blockers
        ? `<div class="eod-blocker-note">
             <i class="ph ph-warning-circle"></i>
             <span>${sanitizeHtml(report.blockers)}</span>
           </div>`
        : ""}

      <div class="eod-history-foot">
        <button class="eod-read-more" type="button" hidden>Read more</button>
        ${isToday ? '<button class="eod-edit-today" type="button"><i class="ph ph-pencil-simple"></i> Edit today\'s report</button>' : ""}
      </div>
    </article>`;
}

function setupReadMoreButtons() {
  document.querySelectorAll(".eod-report-text.clamped").forEach((textEl) => {
    const button = textEl.closest(".eod-history-item")?.querySelector(".eod-read-more");
    if (!button) return;
    button.hidden = textEl.scrollHeight <= textEl.clientHeight + 2;
  });
}

function toggleReadMore(button) {
  const item = button.closest(".eod-history-item");
  const textEl = item?.querySelector(".eod-report-text");
  if (!textEl) return;

  const expanded = textEl.classList.toggle("clamped") === false;
  button.textContent = expanded ? "Show less" : "Read more";
}

// ─── Header ───────────────────────────────────────────────────────────────────
function updateSubtitle() {
  const el = document.getElementById("eod-subtitle");
  if (!el) return;
  const submitted = todayReport ? "today's report is in" : "today's report is pending";
  el.textContent = `${formatLongDate(new Date())} · ${submitted}`;
}

// ─── Date helpers ─────────────────────────────────────────────────────────────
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
  if (isNaN(d.getTime())) return key || "Unknown date";

  return d.toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: d.getFullYear() !== new Date().getFullYear() ? "numeric" : undefined,
  });
}

function formatLongDate(date) {
  return date.toLocaleDateString("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
  });
}

function reportDocId(userId, date) {
  return `${userId}_${date}`;
}
