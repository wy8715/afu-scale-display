import { state } from "./state.js";
import { renderAll } from "./render.js";
import { connect, handleMessage, send, toast } from "./ws.js";
import { fmtClock } from "./utils.js";
import {
  openModal,
  closeModal,
  openUserModal,
  openAssignModal,
  openDiscardRecord,
  openDeleteRecord,
  openDeleteUser,
} from "./modal.js";
import { initThreeEffects } from "./three-effects.js";
import { initBle, toggleScale } from "./ble.js";
import {
  localInitSync,
  localQueueMeasurement,
  localSyncPending,
} from "./local-sync.js";

const $ = (id) => document.getElementById(id);

let el;
let installPrompt = null;

function initElements() {
  el = {
    clockTime: $("clockTime"), clockDate: $("clockDate"),
    wsPill: $("wsPill"), wsText: $("wsText"), scalePill: $("scalePill"), scaleText: $("scaleText"),
    installBtn: $("installBtn"),
    weightValue: $("weightValue"), weightTime: $("weightTime"),
    memberList: $("memberList"), recordList: $("recordList"), addUserBtn: $("addUserBtn"),
    metricsDrawer: $("metricsDrawer"), drawerToggle: $("drawerToggle"), themeToggle: $("themeToggle"),
    offlineStatus: $("offlineStatus"), offlineList: $("offlineList"), offlineSync: $("offlineSync"),
    modalLayer: $("modalLayer"), modalTitle: $("modalTitle"), modalBody: $("modalBody"),
    modalFoot: $("modalFoot"), modalClose: $("modalClose"), toasts: $("toasts"),
  };
}

function toastFn(level, text) {
  toast(level, text, el.toasts);
}

const actions = {
  refresh() {
    renderAll(el, actions);
  },
  assignRecord(record) {
    openAssignModal(record, openModal, closeModal, el.modalLayer, el.modalTitle, el.modalBody, el.modalFoot, toastFn, actions.discardRecord);
  },
  discardRecord(record) {
    openDiscardRecord(record, openModal, closeModal, el.modalLayer, el.modalTitle, el.modalBody, el.modalFoot);
  },
  deleteRecord(record) {
    openDeleteRecord(record, openModal, closeModal, el.modalLayer, el.modalTitle, el.modalBody, el.modalFoot);
  },
  async uploadRecordTo(record, target, label, button) {
    if (button) {
      button.disabled = true;
      button.dataset.label = button.textContent;
      button.textContent = "…";
    }
    try {
      const response = await fetch(`/api/records/${encodeURIComponent(record.id)}/push`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targets: [target] }),
      });
      const data = await response.json().catch(() => ({}));
      const result = (data.results || {})[target];
      if (result && result.ok) {
        toastFn("ok", `已上传到 ${label}`);
      } else {
        toastFn("err", `${label} 上传失败：${(result && result.message) || data.error || `HTTP ${response.status}`}`);
      }
    } catch (error) {
      toastFn("err", `${label} 上传请求失败`);
    } finally {
      if (button) {
        button.disabled = false;
        button.textContent = button.dataset.label || label;
      }
    }
  },
  deleteUser(user) {
    openDeleteUser(user, openModal, closeModal, el.modalLayer, el.modalTitle, el.modalBody, el.modalFoot);
  },
  editUser(user) {
    openUserModal(user, openModal, closeModal, el.modalLayer, el.modalTitle, el.modalBody, el.modalFoot, toastFn);
  },
  notify(level, text) {
    toastFn(level, text);
  },
  assignSuggested(recordId, userId, userName) {
    send({ type: "assign_record", record_id: recordId, user_id: userId });
    toastFn("ok", `已归属给 ${userName}`);
  },
};

function tickClock() {
  const now = new Date();
  el.clockTime.textContent = fmtClock(now);
  el.clockDate.textContent = `${now.getFullYear()}/${String(now.getMonth() + 1).padStart(2, "0")}/${String(now.getDate()).padStart(2, "0")} 周${"日一二三四五六"[now.getDay()]}`;
}

function applyTheme(theme, persist = false) {
  const isDark = theme === "dark";
  document.documentElement.dataset.theme = isDark ? "dark" : "light";
  $("themeColor").content = isDark ? "#000000" : "#f5f5f7";
  el.themeToggle.setAttribute("aria-pressed", String(isDark));
  el.themeToggle.setAttribute("aria-label", isDark ? "切换浅色模式" : "切换深色模式");
  el.themeToggle.title = isDark ? "切换浅色模式" : "切换深色模式";
  if (persist) localStorage.setItem("antaf-theme", isDark ? "dark" : "light");
}

function setDrawerOpen(open) {
  el.metricsDrawer.classList.toggle("open", open);
  el.drawerToggle.classList.toggle("is-open", open);
  el.metricsDrawer.setAttribute("aria-hidden", String(!open));
  el.drawerToggle.setAttribute("aria-expanded", String(open));
  el.drawerToggle.setAttribute("aria-label", open ? "收起详细指标" : "查看详细指标");
  el.drawerToggle.title = open ? "收起详细指标" : "查看详细指标";
}

function onMessage(data) {
  handleMessage(data, toastFn);
  renderAll(el, actions);
}

document.addEventListener("DOMContentLoaded", () => {
  initElements();
  applyTheme(document.documentElement.dataset.theme || "light");

  initBle({
    onToast: toastFn,
    onUpdate: () => renderAll(el, actions),
    onMeasurement: (record) => {
      localQueueMeasurement(record).catch((error) => console.warn(error));
    },
  });
  el.scalePill.addEventListener("click", () => toggleScale());
  el.offlineSync.addEventListener("click", () => {
    localSyncPending({ manual: true }).catch((error) => console.warn(error));
  });

  localInitSync({
    onUpdate: () => renderAll(el, actions),
    onToast: toastFn,
  });

  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    installPrompt = event;
    el.installBtn.hidden = false;
  });
  window.addEventListener("appinstalled", () => {
    installPrompt = null;
    el.installBtn.hidden = true;
    toastFn("ok", "已安装到桌面");
  });
  el.installBtn.addEventListener("click", async () => {
    if (!installPrompt) return;
    installPrompt.prompt();
    try {
      await installPrompt.userChoice;
    } catch (error) {
      // 用户取消或浏览器不支持时忽略
    }
    installPrompt = null;
    el.installBtn.hidden = true;
  });

  if ("serviceWorker" in navigator) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("/sw.js").catch((error) => {
        console.warn("Service Worker 注册失败", error);
      });
    });
  }

  el.themeToggle.addEventListener("click", () => {
    applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark", true);
  });

  document.querySelectorAll("[data-range]").forEach((button) => {
    button.addEventListener("click", () => {
      state.trendRange = Number(button.dataset.range) === 30 ? 30 : 7;
      renderAll(el, actions);
    });
  });

  el.addUserBtn.addEventListener("click", () => {
    openUserModal(null, openModal, closeModal, el.modalLayer, el.modalTitle, el.modalBody, el.modalFoot, toastFn);
  });

  el.drawerToggle.addEventListener("click", () => {
    setDrawerOpen(!el.metricsDrawer.classList.contains("open"));
  });

  document.addEventListener("click", (event) => {
    if (!el.metricsDrawer.contains(event.target) && !el.drawerToggle.contains(event.target)) {
      setDrawerOpen(false);
    }
  });

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (!el.modalLayer.hidden) closeModal(el.modalLayer, el.modalBody, el.modalFoot);
    setDrawerOpen(false);
  });

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      tickClock();
      renderAll(el, actions);
    }
  });

  el.modalClose.addEventListener("click", () => closeModal(el.modalLayer, el.modalBody, el.modalFoot));
  el.modalLayer.addEventListener("click", (event) => {
    if (event.target === el.modalLayer) closeModal(el.modalLayer, el.modalBody, el.modalFoot);
  });

  try {
    if (typeof THREE !== "undefined") initThreeEffects();
  } catch (error) {
    console.warn("3D 背景不可用，已保留基础仪表盘。", error);
  }

  connect(onMessage, toastFn);
  tickClock();
  setInterval(tickClock, 1_000);
  renderAll(el, actions);
});

window.__antaf = { push: onMessage, state, send };
