// Dashboard page
import { db } from "./firebase-config.js";
import { requireAuth } from "./auth-guard.js";
import { renderSidebar } from "./sidebar.js";
import { initNotifications, createNotification } from "./notifications.js";
import { checkDeadlineAlerts } from "./deadline-alert.js";
import {
  collection,
  query,
  where,
  onSnapshot,
  addDoc,
  getDocs,
  doc,
  serverTimestamp,
  Timestamp,
  limit,
  getDoc,
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";
import {
  statusBadge,
  priorityBadge,
  formatDateTime,
  getInitials,
  showToast,
  isOverdue,
  timeAgo,
  progressBar,
  sanitizeHtml,
  avatarHTML,
} from "./utils.js";

let currentUser;
let allTasks = [];
let allUsers = [];
let allEodReports = [];
let eodLoaded = false;
let assigneeMap = {};
let selectedAssignees = [];
let pieChart = null;
let lineChart = null;
const EOD_POINTS = 1;
requireAuth(async (user) => {
  currentUser = user;

  // Hide the page-level loading overlay now that auth has resolved
  const loadingOverlay = document.getElementById("loading-overlay");
  if (loadingOverlay) {
    loadingOverlay.style.opacity = "0";
    loadingOverlay.style.transition = "opacity 0.3s ease";
    setTimeout(() => loadingOverlay.remove(), 320);
  }

  renderSidebar("dashboard", user);
  initNotifications(user.id);
  checkDeadlineAlerts(user);

  // Personalize greeting
  const hour = new Date().getHours();
  const greeting =
    hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
  document.getElementById("dash-greeting").textContent =
    `${greeting}, ${(user.displayName || user.name || "User").split(" ")[0]}!`;
  document.getElementById("dash-subtitle").textContent =
    user.role === "super_admin"
      ? "Here's your system overview."
      : user.role === "admin"
        ? "Here's your team overview."
        : "Here's your personal task overview.";

  // Show create task button for non-members
  if (user.role !== "member" && user.role !== "college_ambassador") {
    document.getElementById("create-task-btn").style.display = "flex";
    document.getElementById("charts-row").style.display = "block";
    document.getElementById("task-dist-card").style.display = "block";
    document.getElementById("leaderboard-card").style.display = "block";
  }

  // Load users scoped by companyId
  const usersSnap = await getDocs(query(collection(db, "users"), where("companyId", "==", user.companyId)));
  allUsers = usersSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
  allUsers.forEach((u) => {
    assigneeMap[u.id] = u;
  });

  renderEodHint(user);
  listenEodReports(user);

  // Real-time tasks listener — scoped by role so Firestore rules don't
  // silently drop tasks that a member is assigned to.
  if (user.role === "member" || user.role === "college_ambassador") {
    let assignedTasks = [];
    let commonTasks = [];

    const mergeAndRender = () => {
      const seen = new Set();
      allTasks = [...assignedTasks, ...commonTasks].filter((t) => {
        if (seen.has(t.id)) return false;
        if (t.isCommonTask && t.status !== "pending" && !(t.assignedTo || []).includes(user.id)) {
          return false;
        }
        seen.add(t.id);
        return true;
      });
      allTasks.sort((a, b) => {
        const ta = a.createdAt?.toMillis?.() ?? 0;
        const tb = b.createdAt?.toMillis?.() ?? 0;
        return tb - ta;
      });
      renderDashboard(allTasks, user);
    };

    onSnapshot(
      query(
        collection(db, "tasks"),
        where("companyId", "==", user.companyId),
        where("assignedTo", "array-contains", user.id),
      ),
      (snap) => {
        assignedTasks = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
        mergeAndRender();
      },
    );

    onSnapshot(
      query(collection(db, "tasks"), where("companyId", "==", user.companyId), where("isCommonTask", "==", true)),
      (snap) => {
        commonTasks = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
        mergeAndRender();
      },
    );
  } else {
    onSnapshot(
      query(collection(db, "tasks"), where("companyId", "==", user.companyId)),
      (snap) => {
        allTasks = snap.docs
          .map((d) => ({ id: d.id, ...d.data() }))
          .sort(
            (a, b) =>
              (b.createdAt?.toMillis?.() ?? 0) -
              (a.createdAt?.toMillis?.() ?? 0),
          );
        renderDashboard(allTasks, user);
      },
      (err) => {
        console.error("Dashboard tasks error:", err.code, err.message);
      },
    );
  }
});

// ── EOD hints ────────────────────────────────────────────────────────────────

function isPrivilegedUser(user) {
  return user.role === "admin" || user.role === "super_admin";
}

function listenEodReports(user) {
  const base = [
    collection(db, "eodReports"),
    where("companyId", "==", user.companyId),
  ];

  const q = isPrivilegedUser(user)
    ? query(...base)
    : query(...base, where("userId", "==", user.id));

  onSnapshot(
    q,
    (snap) => {
      allEodReports = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      eodLoaded = true;
      renderEodHint(user);
      if (isPrivilegedUser(user)) renderLeaderboard(allTasks);
    },
    (err) => {
      console.warn("Dashboard EOD listener error:", err);
      eodLoaded = true;
      renderEodHint(user);
    },
  );
}

function renderEodHint(user) {
  const card = document.getElementById("eod-dash-card");
  if (!card) return;

  const titleEl = document.getElementById("eod-dash-title");
  const textEl = document.getElementById("eod-dash-text");
  const peopleEl = document.getElementById("eod-dash-people");
  const coverageEl = document.getElementById("eod-dash-coverage");
  const coverageTextEl = document.getElementById("eod-dash-coverage-text");
  const progressEl = document.getElementById("eod-dash-progress");
  const reviewLink = document.getElementById("eod-dash-review");
  const actionLabel = document.getElementById("eod-dash-action-label");

  const today = todayKey();
  const isAdmin = isPrivilegedUser(user);
  const todaysReports = allEodReports.filter((r) => r.date === today);
  const uniqueSubmitters = new Set(todaysReports.map((r) => r.userId)).size;
  const totalUsers = allUsers.length;
  const coverage = totalUsers ? Math.round((uniqueSubmitters / totalUsers) * 100) : 0;
  const pendingCount = Math.max(0, totalUsers - uniqueSubmitters);
  const mine = allEodReports.find((r) => r.userId === user.id && r.date === today);

  card.classList.toggle("is-pending", eodLoaded && !mine);

  if (!eodLoaded) {
    if (titleEl) titleEl.textContent = "Checking today's EOD status...";
    if (textEl) textEl.textContent = "Loading your end-of-day report status.";
  } else {
    if (titleEl) {
      titleEl.textContent = mine
        ? "Your EOD report for today is in"
        : "Your EOD report is still pending";
    }

    if (textEl) {
      if (isAdmin) {
        textEl.textContent = totalUsers
          ? `${uniqueSubmitters} of ${totalUsers} team member${totalUsers !== 1 ? "s" : ""} submitted today${pendingCount > 0 ? ` · ${pendingCount} pending` : " · everyone is in"}.`
          : "No team members found yet.";
      } else {
        textEl.textContent = mine
          ? "Thanks for keeping the team in the loop — you can update it anytime."
          : "Wrap up your day in a minute — include work outside the task board too.";
      }
    }
  }

  if (coverageEl) coverageEl.style.display = isAdmin ? "flex" : "none";
  if (coverageTextEl) {
    coverageTextEl.textContent = totalUsers
      ? `${uniqueSubmitters}/${totalUsers} submitted · ${coverage}%`
      : "No team members yet";
  }
  if (progressEl) progressEl.style.width = `${coverage}%`;
  if (reviewLink) reviewLink.style.display = isAdmin ? "inline-flex" : "none";
  if (actionLabel) actionLabel.textContent = !eodLoaded ? "Open EOD" : mine ? "Update EOD" : "Write EOD";

  if (peopleEl) {
    if (isAdmin && eodLoaded && todaysReports.length) {
      const avatars = todaysReports.slice(0, 5).map((r) => {
        const u = assigneeMap[r.userId];
        const name = u?.displayName || u?.name || r.userName || "User";
        const profile = {
          displayName: name,
          photoURL: u?.photoURL || r.userPhotoURL || "",
        };
        return `<span class="eod-dash-avatar" title="${sanitizeHtml(name)}">${avatarHTML(profile, 22)}</span>`;
      }).join("");

      const more = uniqueSubmitters > 5
        ? `<span class="eod-dash-more">+${uniqueSubmitters - 5} more</span>`
        : "";

      peopleEl.innerHTML = avatars + more;
      peopleEl.style.display = "flex";
    } else {
      peopleEl.innerHTML = "";
      peopleEl.style.display = "none";
    }
  }
}

function todayKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function renderDashboard(tasks, user) {
  const now = new Date();

  // Filter tasks based on role
  let myTasks = tasks;
  if (user.role === "member" || user.role === "college_ambassador") {
    myTasks = tasks.filter(
      (t) => (t.assignedTo || []).includes(user.id) || (t.isCommonTask && t.status === "pending"),
    );
  }

  // Helper to get effective status based on role
  const getEffectiveStatus = (t) => {
    if ((user.role === "member" || user.role === "college_ambassador") && (t.assignedTo || []).includes(user.id)) {
      const isLegacy = !t.userProgress;
      return (t.userProgress && t.userProgress[user.id]?.status) || (isLegacy ? (t.status || "pending") : "pending");
    }
    return t.status || "pending";
  };
  
  window.getEffectivePct = (t) => {
    if ((user.role === "member" || user.role === "college_ambassador") && (t.assignedTo || []).includes(user.id)) {
      const isLegacy = !t.userProgress;
      return (t.userProgress && t.userProgress[user.id]?.completionPercentage) ?? (isLegacy ? (t.completionPercentage || 0) : 0);
    }
    return t.completionPercentage || 0;
  };

  // Stats — active matches "Active tag" logic: has assignees, not completed, not overdue
  const total = myTasks.length;
  const active = myTasks.filter((t) => {
    const assigneeList = t.assignedTo || [];
    if (assigneeList.length === 0) return false;
    if (getEffectiveStatus(t) === "completed") return false;
    if (t.isClosed) return false;
    return true;
  }).length;
  const overdue = myTasks.filter((t) => {
    if (!t.deadline || getEffectiveStatus(t) === "completed" || t.isClosed) return false;
    const d = t.deadline.toDate ? t.deadline.toDate() : new Date(t.deadline);
    return d < now;
  }).length;
  const completed = myTasks.filter((t) => getEffectiveStatus(t) === "completed").length;
  const closed = myTasks.filter((t) => t.isClosed && getEffectiveStatus(t) !== "completed").length;

  document.getElementById("stat-total").textContent = total;
  document.getElementById("stat-active").textContent = active;
  document.getElementById("stat-overdue").textContent = overdue;
  document.getElementById("stat-completed").textContent = completed;
  document.getElementById("stat-closed").textContent = closed;

  // Recent tasks (top 5)
  renderRecentTasks(myTasks.slice(0, 5), now);

  // Upcoming deadlines (next 7 days, not completed)
  renderUpcomingDeadlines(myTasks, now);

  // Charts and leaderboard for admins
  if (user.role !== "member" && user.role !== "college_ambassador") {
    renderCharts(tasks, now);
    renderLeaderboard(tasks);
  }

  // Check for urgent tasks now handled globally by deadline-alert.js on page load
}

function renderRecentTasks(tasks, now) {
  const el = document.getElementById("recent-tasks");
  if (!tasks.length) {
    el.innerHTML =
      '<div class="empty-state"><i class="ph ph-check-square"></i><p>No tasks yet</p></div>';
    return;
  }

  el.innerHTML = tasks
    .map((t) => {
      const deadline = t.deadline
        ? t.deadline.toDate
          ? t.deadline.toDate()
          : new Date(t.deadline)
        : null;
      const effStatus = (currentUser.role === "member" || currentUser.role === "college_ambassador") && (t.assignedTo || []).includes(currentUser.id) ? 
            ((t.userProgress && t.userProgress[currentUser.id]?.status) || (!t.userProgress ? (t.status || "pending") : "pending")) : 
            (t.status || "pending");
      const overdue = deadline && effStatus !== "completed" && deadline < now;
      const pct = window.getEffectivePct ? window.getEffectivePct(t) : (t.completionPercentage || 0);

      return `
      <div style="display:flex;align-items:center;gap:12px;padding:10px 0;border-bottom:1px solid var(--border-subtle);cursor:pointer;"
        onclick="window.location.href='task-detail.html?id=${t.id}'"
        data-testid="dash-task-${t.id}"
        onmouseover="this.style.background='var(--bg-panel-hover)'"
        onmouseout="this.style.background='transparent'">
        <div style="width:36px;height:36px;border-radius:var(--radius-md);background:${getPriorityBg(t.priority)};display:flex;align-items:center;justify-content:center;flex-shrink:0;">
          <i class="ph ${getStatusIcon(effStatus)}" style="font-size:16px;color:${getPriorityColor(t.priority)};"></i>
        </div>
        <div style="flex:1;min-width:0;">
          <div style="font-size:13px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${sanitizeHtml(t.title)}</div>
          <div style="display:flex;align-items:center;gap:8px;margin-top:3px;">
            ${statusBadge(overdue ? "overdue" : effStatus)}
            <span style="font-size:10px;color:var(--text-muted);">${deadline ? formatDateTime(t.deadline) : "No deadline"}</span>
          </div>
          <div style="margin-top:5px;">${progressBar(pct)}</div>
        </div>
        <div style="font-size:12px;font-weight:700;color:var(--blue);flex-shrink:0;">${pct}%</div>
      </div>
    `;
    })
    .join("");
}

function renderUpcomingDeadlines(tasks, now) {
  const el = document.getElementById("upcoming-deadlines");
  const sevenDays = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

  const upcoming = tasks
    .filter((t) => {
      const effStatus = (currentUser.role === "member" || currentUser.role === "college_ambassador") && (t.assignedTo || []).includes(currentUser.id) ? 
            ((t.userProgress && t.userProgress[currentUser.id]?.status) || (!t.userProgress ? (t.status || "pending") : "pending")) : 
            (t.status || "pending");
      if (!t.deadline || effStatus === "completed" || t.isClosed) return false;
      const d = t.deadline.toDate ? t.deadline.toDate() : new Date(t.deadline);
      return d >= now && d <= sevenDays;
    })
    .sort((a, b) => {
      const da = a.deadline.toDate ? a.deadline.toDate() : new Date(a.deadline);
      const db2 = b.deadline.toDate
        ? b.deadline.toDate()
        : new Date(b.deadline);
      return da - db2;
    })
    .slice(0, 5);

  if (!upcoming.length) {
    el.innerHTML =
      '<div class="empty-state" style="padding:20px;"><i class="ph ph-calendar"></i><p>No upcoming deadlines</p></div>';
    return;
  }

  el.innerHTML = upcoming
    .map((t) => {
      const d = t.deadline.toDate ? t.deadline.toDate() : new Date(t.deadline);
      const daysLeft = Math.ceil((d - now) / (1000 * 60 * 60 * 24));
      const urgentColor =
        daysLeft <= 1
          ? "var(--danger)"
          : daysLeft <= 3
            ? "var(--warning)"
            : "var(--blue)";

      return `
      <div style="display:flex;align-items:center;gap:10px;padding:9px 0;border-bottom:1px solid var(--border-subtle);cursor:pointer;"
        onclick="window.location.href='task-detail.html?id=${t.id}'"
        data-testid="deadline-${t.id}">
        <div style="width:4px;height:36px;border-radius:2px;background:${urgentColor};flex-shrink:0;"></div>
        <div style="flex:1;min-width:0;">
          <div style="font-size:13px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${sanitizeHtml(t.title)}</div>
          <div style="font-size:11px;color:var(--text-muted);margin-top:2px;">${formatDateTime(t.deadline)}</div>
        </div>
        <div style="font-size:11px;font-weight:700;color:${urgentColor};flex-shrink:0;">${daysLeft === 0 ? "Today!" : daysLeft === 1 ? "Tomorrow" : `${daysLeft}d left`}</div>
      </div>
    `;
    })
    .join("");
}

function renderCharts(tasks, now) {
  const isLight = document.documentElement.getAttribute("data-theme") === "light";
  const labelColor = isLight ? "#6b7280" : "#A1A1AA";
  const tickColor = isLight ? "#9ca3af" : "#52525B";
  const gridColor = isLight ? "rgba(0,0,0,0.1)" : "rgba(255,255,255,0.15)";

  const statusCounts = {
    pending: 0,
    "in-progress": 0,
    review: 0,
    completed: 0,
    overdue: 0,
    closed: 0,
  };
  tasks.forEach((t) => {
    if (t.isClosed && t.status !== "completed") {
      statusCounts.closed++;
      return;
    }
    if (t.deadline && t.status !== "completed") {
      const d = t.deadline.toDate ? t.deadline.toDate() : new Date(t.deadline);
      if (d < now) {
        statusCounts.overdue++;
        return;
      }
    }
    const s = t.status || "pending";
    if (statusCounts[s] !== undefined) statusCounts[s]++;
  });

  // Pie chart
  const pieCtx = document.getElementById("chart-pie")?.getContext("2d");
  if (pieCtx) {
    if (pieChart) {
      pieChart.data.datasets[0].data = Object.values(statusCounts);
      pieChart.options.plugins.legend.labels.color = labelColor;
      pieChart.update();
    } else {
      pieChart = new Chart(pieCtx, {
        type: "doughnut",
        data: {
          labels: ["Pending", "In Progress", "Review", "Completed", "Overdue", "Closed w/o Completion"],
          datasets: [
            {
              data: Object.values(statusCounts),
              backgroundColor: [
                "#52525B",
                "#00E5FF",
                "#F59E0B",
                "#22C55E",
                "#EF4444",
                "#D873FF",
              ],
              borderWidth: 0,
              hoverOffset: 8,
            },
          ],
        },
        options: {
          animation: {
            animateRotate: true,
            duration: 1200,
            easing: "easeOutBack"
          },
          responsive: true,
          maintainAspectRatio: false,
          cutout: "65%",
          plugins: {
            legend: {
              position: "right",
              labels: { color: labelColor, font: { size: 11 }, boxWidth: 10 },
            },
          },
        },
      });
    }
  }

  // Line chart - last 14 days
  const lineCtx = document.getElementById("chart-line")?.getContext("2d");
  if (lineCtx) {
    const labels = [];
    const createdData = [];
    const completedData = [];
    for (let i = 13; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const dayStr = d.toDateString();
      labels.push(
        d.toLocaleDateString("en-US", { month: "short", day: "numeric" }),
      );
      createdData.push(
        tasks.filter((t) => t.createdAt?.toDate?.()?.toDateString() === dayStr)
          .length,
      );
      completedData.push(
        tasks.filter(
          (t) =>
            t.status === "completed" &&
            t.updatedAt?.toDate?.()?.toDateString() === dayStr,
        ).length,
      );
    }

    if (lineChart) {
      lineChart.data.labels = labels;
      lineChart.data.datasets[0].data = createdData;
      lineChart.data.datasets[1].data = completedData;
      
      lineChart.options.scales.x.grid.color = gridColor;
      lineChart.options.scales.y.grid.color = gridColor;
      lineChart.options.scales.x.ticks.color = tickColor;
      lineChart.options.scales.y.ticks.color = tickColor;
      lineChart.options.plugins.legend.labels.color = labelColor;
      
      lineChart.update();
    } else {
      lineChart = new Chart(lineCtx, {
        type: "line",
        data: {
          labels,
          datasets: [
            {
              label: "Created",
              data: createdData,
              borderColor: "#BD00FF",
              backgroundColor: "rgba(189,0,255,0.08)",
              tension: 0.4,
              fill: true,
              pointRadius: 3,
              pointHoverRadius: 5,
            },
            {
              label: "Completed",
              data: completedData,
              borderColor: "#22C55E",
              backgroundColor: "rgba(34,197,94,0.08)",
              tension: 0.4,
              fill: true,
              pointRadius: 3,
              pointHoverRadius: 5,
            },
          ],
        },
        options: {
          animation: {
            duration: 1500,
            easing: "easeOutQuart"
          },
          responsive: true,
          maintainAspectRatio: false,
          plugins: {
            legend: {
              position: 'top',
              align: 'end',
              labels: { color: labelColor, font: { size: 11 }, boxWidth: 10 },
            },
          },
          scales: {
            x: {
              ticks: { color: tickColor, font: { size: 10 }, maxRotation: 45 },
              grid: { color: gridColor },
            },
            y: {
              ticks: { color: tickColor, stepSize: 1 },
              grid: { color: gridColor },
            },
          },
        },
      });
    }
  }
}

// ── Podium leaderboard renderer ───────────────────────────────────────────────
function buildPodiumHTML(sorted, subtitleFn) {
  if (!sorted.length || sorted.every((u) => (u.score || 0) === 0)) {
    return '<div class="empty-state" style="padding:24px;"><i class="ph ph-trophy"></i><p>No data yet</p></div>';
  }

  const cfg = {
    0: {
      bg: "linear-gradient(135deg,#FFD700,#FFA500)",
      ring: "#FFD700",
      size: "64px",
      fs: "22px",
      h: "90px",
    },
    1: {
      bg: "linear-gradient(135deg,#C0C0C0,#9E9E9E)",
      ring: "#C0C0C0",
      size: "52px",
      fs: "17px",
      h: "68px",
    },
    2: {
      bg: "linear-gradient(135deg,#CD7F32,#A0522D)",
      ring: "#CD7F32",
      size: "52px",
      fs: "17px",
      h: "52px",
    },
  };
  const medals = ["🥇", "🥈", "🥉"];
  // Display order: silver | gold | bronze
  const order = [1, 0, 2].filter((i) => sorted[i]);

  function avatar(u, size, fs) {
    var inner = u.photoURL
      ? '<img src="' +
        u.photoURL +
        '" referrerpolicy="no-referrer" style="width:100%;height:100%;object-fit:cover;" onerror="this.style.display=\'none\'; this.nextElementSibling.style.display=\'\';"><span style="display:none;">' + getInitials(u.displayName) + '</span>'
      : getInitials(u.displayName);
    return inner;
  }

  var podiumCols = order
    .map(function (rank) {
      var u = sorted[rank];
      if (!u) return "";
      var c = cfg[rank];
      return (
        '<div style="display:flex;flex-direction:column;align-items:center;gap:6px;flex:1;">' +
        '<div style="position:relative;">' +
        '<div style="width:' +
        c.size +
        ";height:" +
        c.size +
        ";border-radius:50%;" +
        "background:" +
        c.bg +
        ";display:flex;align-items:center;justify-content:center;" +
        "font-size:" +
        c.fs +
        ";font-weight:700;color:#000;" +
        "border:3px solid " +
        c.ring +
        ";box-shadow:0 0 20px " +
        c.ring +
        "44;" +
        'overflow:hidden;flex-shrink:0;">' +
        avatar(u, c.size, c.fs) +
        "</div>" +
        '<div style="position:absolute;bottom:-4px;right:-4px;font-size:16px;line-height:1;">' +
        medals[rank] +
        "</div>" +
        "</div>" +
        '<div style="text-align:center;">' +
        '<div style="font-size:12px;font-weight:700;color:var(--text-primary);' +
        'white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:90px;">' +
        sanitizeHtml(u.displayName || "User") +
        "</div>" +
        '<div style="font-size:11px;color:' +
        c.ring +
        ';font-weight:700;margin-top:2px;">' +
        u.score +
        "pts</div>" +
        '<div style="font-size:10px;color:var(--text-muted);margin-top:1px;">' +
        subtitleFn(u) +
        "</div>" +
        "</div>" +
        '<div style="width:100%;height:' +
        c.h +
        ";background:" +
        c.bg +
        ";" +
        'border-radius:8px 8px 0 0;opacity:0.2;margin-top:4px;"></div>' +
        "</div>"
      );
    })
    .join("");

  var restRows = sorted
    .slice(3)
    .map(function (u, i) {
      var inner = u.photoURL
        ? '<img src="' +
          u.photoURL +
          '" referrerpolicy="no-referrer" style="width:100%;height:100%;object-fit:cover;" onerror="this.style.display=\'none\'; this.nextElementSibling.style.display=\'\';"><span style="display:none;">' + getInitials(u.displayName) + '</span>'
        : getInitials(u.displayName);
      return (
        '<div style="display:flex;align-items:center;gap:10px;padding:8px 10px;' +
        "border-radius:8px;background:var(--bg-input);" +
        'border:1px solid var(--border-subtle);" data-testid="leader-' +
        u.id +
        '">' +
        '<div style="font-size:12px;font-weight:700;color:var(--text-muted);width:22px;text-align:center;">#' +
        (i + 4) +
        "</div>" +
        '<div style="width:30px;height:30px;border-radius:50%;' +
        "background:var(--gradient-brand);" +
        "display:flex;align-items:center;justify-content:center;" +
        'font-size:11px;font-weight:700;color:#000;flex-shrink:0;overflow:hidden;">' +
        inner +
        "</div>" +
        '<div style="flex:1;min-width:0;">' +
        '<div style="font-size:12px;font-weight:600;">' +
        sanitizeHtml(u.displayName || "User") +
        "</div>" +
        '<div style="font-size:10px;color:var(--text-muted);">' +
        subtitleFn(u) +
        "</div>" +
        "</div>" +
        '<div style="font-size:12px;font-weight:700;color:var(--blue);">' +
        u.score +
        "pts</div>" +
        "</div>"
      );
    })
    .join("");

  var rest =
    sorted.length > 3
      ? '<div style="height:1px;background:var(--border-subtle);margin:16px 0 12px;"></div>' +
        '<div style="display:flex;flex-direction:column;gap:6px;">' +
        restRows +
        "</div>"
      : "";

  return (
    '<div style="display:flex;align-items:flex-end;justify-content:center;gap:8px;padding:16px 8px 0;">' +
    podiumCols +
    "</div>" +
    rest
  );
}

function renderLeaderboard(tasks) {
  // Score = completed tasks (at 100%) + submitted EOD reports.
  const scores = {};
  const taskCounts = {};
  const eodCounts = {};

  tasks.forEach(function (t) {
    if (t.completionPercentage === 100 && t.status === "completed") {
      (t.assignedTo || []).forEach(function (uid) {
        scores[uid] = (scores[uid] || 0) + 1;
        taskCounts[uid] = (taskCounts[uid] || 0) + 1;
      });
    }
  });

  allEodReports.forEach(function (r) {
    if (!r.userId) return;
    scores[r.userId] = (scores[r.userId] || 0) + EOD_POINTS;
    eodCounts[r.userId] = (eodCounts[r.userId] || 0) + 1;
  });

  const sorted = allUsers
    .map(function (u) {
      return Object.assign({}, u, { score: scores[u.id] || 0 });
    })
    .sort(function (a, b) {
      return b.score - a.score;
    })
    .slice(0, 8);

  const el = document.getElementById("leaderboard-list");
  if (!el) return;

  const fullCount = function (u) {
    return taskCounts[u.id] || 0;
  };
  const eodCount = function (u) {
    return eodCounts[u.id] || 0;
  };

  el.innerHTML = buildPodiumHTML(sorted, function (u) {
    const tasksDone = fullCount(u);
    const eodsDone = eodCount(u);
    return `${tasksDone} task${tasksDone !== 1 ? "s" : ""} · ${eodsDone} EOD${eodsDone !== 1 ? "s" : ""}`;
  });
}

// Helpers
function getStatusIcon(status) {
  const m = {
    pending: "ph-clock",
    "in-progress": "ph-arrows-clockwise",
    review: "ph-eye",
    completed: "ph-check-circle",
  };
  return m[status] || "ph-clock";
}

function getPriorityBg(p) {
  const m = {
    low: "rgba(161,161,170,0.1)",
    medium: "rgba(245,158,11,0.12)",
    high: "rgba(244,63,94,0.12)",
    critical: "rgba(239,68,68,0.12)",
  };
  return m[p] || m.medium;
}

function getPriorityColor(p) {
  const m = {
    low: "#52525B",
    medium: "#F59E0B",
    high: "#FF007A",
    critical: "#EF4444",
  };
  return m[p] || m.medium;
}

// Create Task Modal (same logic as tasks.js)
window.openCreateTaskModal = () => {
  selectedAssignees = [];
  document.getElementById("create-task-form").reset();
  renderSelectedDashAssignees();
  document.getElementById("create-task-modal").classList.add("active");
};

window.submitCreateTask = async (e) => {
  e.preventDefault();
  const title = document.getElementById("task-title").value.trim();
  const desc = document.getElementById("task-desc").value.trim();
  const priority = document.getElementById("task-priority").value;
  const deadlineVal = document.getElementById("task-deadline").value;
  const tags = document
    .getElementById("task-tags")
    .value.split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  const isCommon = document.getElementById("task-common").checked;
  const assignedTo = isCommon
    ? allUsers.map((u) => u.id)
    : (selectedAssignees.length ? [...selectedAssignees] : [currentUser.id]);

  if (!title || !deadlineVal) {
    showToast("Title and deadline required", "error");
    return;
  }

  const btn = document.querySelector('[data-testid="create-task-submit"]');
  btn.disabled = true;

  try {
    const ref = await addDoc(collection(db, "tasks"), {
      title,
      description: desc,
      priority,
      status: "pending",
      assignedTo,
      createdBy: currentUser.id,
      companyId: currentUser.companyId,
      deadline: Timestamp.fromDate(new Date(deadlineVal)),
      tags,
      isCommonTask: isCommon,
      visibility: isCommon ? "global" : "team",
      completionPercentage: 0,
      remarks: [],
      attachments: [],
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    for (const uid of assignedTo) {
      if (uid !== currentUser.id) {
        await createNotification(
          uid,
          "task_assigned",
          `You've been assigned: "${title}"`,
          ref.id,
        );
      }
    }

    showToast("Task created successfully!", "success");
    document.getElementById("create-task-modal").classList.remove("active");
    selectedAssignees = [];

    // Log activity
    await addDoc(collection(db, "activityLogs"), {
      userId: currentUser.id,
      companyId: currentUser.companyId,
      date: new Date().toISOString().split("T")[0],
      activityCount: 1,
      type: "task_created",
      taskId: ref.id,
      timestamp: serverTimestamp(),
    });
  } catch (err) {
    console.error(err);
    showToast("Failed to create task", "error");
  }

  btn.disabled = false;
};

window.searchAssignees = (val) => {
  const resultsEl = document.getElementById("assignee-results");
  if (!val.trim()) {
    resultsEl.style.display = "none";
    return;
  }

  const filtered = allUsers.filter((u) => {
    if (selectedAssignees.includes(u.id)) return false;
    return u.displayName?.toLowerCase().includes(val.toLowerCase());
  });

  if (!filtered.length) {
    resultsEl.style.display = "none";
    return;
  }
  resultsEl.style.display = "block";
  resultsEl.innerHTML = filtered
    .map(
      (u) => `
    <div onclick="selectDashAssignee('${u.id}')"
      style="padding:9px 13px;cursor:pointer;font-size:12px;display:flex;align-items:center;gap:9px;"
      onmouseover="this.style.background='var(--bg-input)'"
      onmouseout="this.style.background='transparent'">
      <div style="width:26px;height:26px;border-radius:50%;background:var(--gradient-brand);display:flex;align-items:center;justify-content:center;font-size:10px;font-weight:600;overflow:hidden;flex-shrink:0;">${avatarHTML(u, 26)}</div>
      <div>
        <div style="font-weight:500;">${sanitizeHtml(u.displayName)}</div>
        <div style="font-size:10px;color:var(--text-muted);">${sanitizeHtml(u.role)}</div>
      </div>
    </div>
  `,
    )
    .join("");
};

window.selectDashAssignee = (uid) => {
  if (!selectedAssignees.includes(uid)) {
    selectedAssignees.push(uid);
    renderSelectedDashAssignees();
  }
  document.getElementById("task-assign-search").value = "";
  document.getElementById("assignee-results").style.display = "none";
};

window.removeDashAssignee = (uid) => {
  selectedAssignees = selectedAssignees.filter((id) => id !== uid);
  renderSelectedDashAssignees();
};

function renderSelectedDashAssignees() {
  const el = document.getElementById("selected-assignees");
  if (!el) return;
  el.innerHTML = selectedAssignees
    .map((uid) => {
      const u = assigneeMap[uid];
      return `<span style="display:inline-flex;align-items:center;gap:5px;padding:3px 9px;background:rgba(0,242,255,0.1);border:1px solid rgba(0,242,255,0.2);border-radius:999px;font-size:11px;">
      ${sanitizeHtml(u?.displayName || uid)}
      <button onclick="removeDashAssignee('${uid}')" style="background:none;border:none;color:var(--text-muted);cursor:pointer;font-size:13px;line-height:1;">×</button>
    </span>`;
    })
    .join("");
}


// Modal helpers
window.closeModal = (id) =>
  document.getElementById(id)?.classList.remove("active");

document.addEventListener("click", (e) => {
  if (e.target.classList.contains("modal-overlay"))
    e.target.classList.remove("active");
});

// Watch for theme changes and redraw charts so grid colors match the current theme
const themeObserver = new MutationObserver(() => {
  if (window.currentUser && window.currentUser.role !== "member" && window.currentUser.role !== "college_ambassador") {
    renderCharts(allTasks, new Date());
  }
});
themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

// Initialize flatpickr for deadline input
if (typeof flatpickr !== "undefined") {
  flatpickr("#task-deadline", {
    enableTime: true,
    dateFormat: "Y-m-d\\TH:i",
    altInput: true,
    altFormat: "d/m/Y h:i K"
  });
}
