/* PocketLedger — offline-first personal finance tracker */
"use strict";

const DB_NAME = "PocketLedgerDB";
const DB_VERSION = 2; // Preserves existing IndexedDB records
const BUDGET_KEY = "pocketledger_monthly_budget_v1";
const MAX_MONEY = 999999999.99;

let db = null, dbReadyPromise = null;
let accounts = [], allTransactions = [], debts = [], notes = [];
let refreshBusy = false;
let lastKnownTotal = null;
let lastKnownAccountBalances = new Map();
let activeReportPeriod = "month";
let activeHomeFilter = "all";
let draftChecklistItems = [];

const peso = n => new Intl.NumberFormat("en-PH", { style: "currency", currency: "PHP" }).format(Number(n) || 0);
const roundMoney = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const byId = id => document.getElementById(id);
const uid = () => `${Date.now()}-${Math.random().toString(16).slice(2)}`;
const cleanStr = (val, max = 120) => String(val ?? "").replace(/[\u0000-\u001F\u007F]/g, "").trim().slice(0, max);

const getMonthlyBudget = () => {
    const val = Number(localStorage.getItem(BUDGET_KEY) || 0);
    return Number.isFinite(val) && val > 0 ? val : 0;
};
const setMonthlyBudget = val => {
    if (val > 0) localStorage.setItem(BUDGET_KEY, String(roundMoney(val)));
    else localStorage.removeItem(BUDGET_KEY);
};

const localDateInput = () => {
    const d = new Date();
    return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};
function formatDate(value, withTime = true) {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return "Invalid date";
    return d.toLocaleString("en-PH", withTime
        ? { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }
        : { month: "short", day: "numeric", year: "numeric" });
}
function notify(message) {
    let toast = byId("app-toast");
    if (!toast) {
        toast = document.createElement("div");
        toast.id = "app-toast";
        toast.className = "app-toast";
        toast.setAttribute("role", "status");
        document.body.append(toast);
    }
    toast.textContent = message;
    toast.classList.add("show");
    clearTimeout(notify.timer);
    notify.timer = setTimeout(() => toast.classList.remove("show"), 2500);
}

/* Tactile audio tick */
function playTick() {
    try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;
        const ctx = new AudioCtx();
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.setValueAtTime(780, ctx.currentTime);
        osc.frequency.exponentialRampToValueAtTime(1180, ctx.currentTime + 0.055);
        gain.gain.setValueAtTime(0.035, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.07);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start();
        osc.stop(ctx.currentTime + 0.075);
        setTimeout(() => ctx.close().catch(() => {}), 150);
    } catch {}
}

function showCompletion() {
    if (navigator.vibrate) {
        try { navigator.vibrate([12, 25, 18]); } catch {}
    }
    playTick();
    const existing = document.querySelector(".completion-pop");
    if (existing) existing.remove();
    const mark = document.createElement("div");
    mark.className = "completion-pop";
    mark.innerHTML = '<div class="completion-badge"><svg viewBox="0 0 52 52" aria-hidden="true"><circle cx="26" cy="26" r="23" fill="none"/><path d="M14 27l8 8 16-18" fill="none"/></svg></div>';
    document.body.append(mark);
    setTimeout(() => mark.remove(), 980);
}

function setButtonLoading(button, isLoading, loadingText = "Saving...") {
    if (!button) return;
    if (isLoading) {
        button.dataset.originalHtml = button.innerHTML;
        button.disabled = true;
        button.innerHTML = `<span class="btn-spinner" aria-hidden="true"></span><span>${loadingText}</span>`;
    } else {
        button.disabled = false;
        if (button.dataset.originalHtml) {
            button.innerHTML = button.dataset.originalHtml;
            delete button.dataset.originalHtml;
        }
    }
}

function triggerMoneyFeedback(delta, accountId = null) {
    const cleanDelta = roundMoney(delta);
    if (!cleanDelta) return;
    const isUp = cleanDelta > 0;
    const card = byId("balance-card");
    const host = byId("balance-delta-host");

    if (card) {
        card.classList.remove("money-flash-up", "money-flash-down");
        void card.offsetWidth;
        card.classList.add(isUp ? "money-flash-up" : "money-flash-down");
        setTimeout(() => card.classList.remove("money-flash-up", "money-flash-down"), 1200);
    }
    if (host) {
        host.innerHTML = "";
        const badge = document.createElement("span");
        badge.className = `delta-badge ${isUp ? "up" : "down"}`;
        badge.textContent = `${isUp ? "+" : "−"}${peso(Math.abs(cleanDelta))}`;
        host.append(badge);
    }
    if (accountId) {
        requestAnimationFrame(() => {
            const accCard = document.querySelector(`.account-card[data-account-id="${accountId}"]`);
            if (accCard) {
                accCard.classList.remove("money-flash-up", "money-flash-down");
                void accCard.offsetWidth;
                accCard.classList.add(isUp ? "money-flash-up" : "money-flash-down");
                setTimeout(() => accCard.classList.remove("money-flash-up", "money-flash-down"), 1200);
            }
        });
    }
}

function txDone(tx) {
    return new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error("Database operation was cancelled."));
    });
}
function openDatabase() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = event => {
            const database = event.target.result;
            if (!database.objectStoreNames.contains("accounts")) database.createObjectStore("accounts", { keyPath: "id" });
            if (!database.objectStoreNames.contains("transactions")) database.createObjectStore("transactions", { keyPath: "id", autoIncrement: true });
            if (!database.objectStoreNames.contains("debts")) database.createObjectStore("debts", { keyPath: "id" });
            if (!database.objectStoreNames.contains("notes")) database.createObjectStore("notes", { keyPath: "id" });
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}
async function ensureDb() {
    if (db) return db;
    if (!dbReadyPromise) {
        dbReadyPromise = openDatabase().then(database => {
            db = database;
            return db;
        });
    }
    return dbReadyPromise;
}
async function getAll(store) {
    const database = await ensureDb();
    return new Promise((resolve, reject) => {
        const request = database.transaction(store, "readonly").objectStore(store).getAll();
        request.onsuccess = () => resolve(request.result || []);
        request.onerror = () => reject(request.error);
    });
}
function defaultAccounts() {
    return [
        { id: "gcash", name: "GCash", type: "Digital Wallet", balance: 0, color: "blue", order: 0 },
        { id: "metrobank", name: "Metrobank", type: "Bank Account", balance: 0, color: "yellow", order: 1 },
        { id: "cash", name: "Cash", type: "Physical Money", balance: 0, color: "green", order: 2 }
    ];
}
async function initializeAccounts() {
    const database = await ensureDb();
    if ((await getAll("accounts")).length) return;
    const tx = database.transaction("accounts", "readwrite");
    defaultAccounts().forEach(account => tx.objectStore("accounts").add(account));
    await txDone(tx);
}

/* WELCOME SCREEN & TERMS GATE */
function updateWelcomePreview() {
    const pill = byId("welcome-reminder-pill");
    if (!pill) return;
    const pinnedCount = notes.filter(n => n.pinned).length;
    const dueDebts = debts.filter(d => debtOutstanding(d) > 0 && d.dueDate).length;
    if (pinnedCount || dueDebts) {
        const parts = [];
        if (pinnedCount) parts.push(`${pinnedCount} pinned reminder${pinnedCount > 1 ? "s" : ""}`);
        if (dueDebts) parts.push(`${dueDebts} active debt due date${dueDebts > 1 ? "s" : ""}`);
        pill.textContent = `Waiting inside: ${parts.join(" · ")}`;
        pill.hidden = false;
    } else {
        pill.hidden = true;
    }
}

function enterApp() {
    const welcome = byId("welcome-screen");
    const shell = byId("app-shell");
    const nav = byId("bottom-nav");
    if (welcome) welcome.hidden = true;
    if (shell) shell.hidden = false;
    if (nav) nav.hidden = false;
    window.scrollTo({ top: 0, behavior: "instant" });
}
function returnToWelcome() {
    const welcome = byId("welcome-screen");
    const shell = byId("app-shell");
    const nav = byId("bottom-nav");
    updateWelcomePreview();
    if (shell) shell.hidden = true;
    if (nav) nav.hidden = true;
    if (welcome) welcome.hidden = false;
    window.scrollTo({ top: 0, behavior: "instant" });
}

byId("enter-app-btn")?.addEventListener("click", enterApp);
byId("lock-welcome-btn")?.addEventListener("click", returnToWelcome);
byId("open-terms-btn")?.addEventListener("click", () => byId("terms-modal")?.classList.add("show"));
byId("close-terms-modal")?.addEventListener("click", () => closeModal("terms-modal"));
byId("accept-terms-btn")?.addEventListener("click", () => closeModal("terms-modal"));
byId("terms-modal")?.addEventListener("click", e => { if (e.target === byId("terms-modal")) closeModal("terms-modal"); });

async function refreshData(showMessage = false) {
    if (refreshBusy) return;
    refreshBusy = true;
    try {
        await ensureDb();
        [accounts, allTransactions, debts, notes] = await Promise.all([
            getAll("accounts"), getAll("transactions"), getAll("debts"), getAll("notes")
        ]);
        accounts.sort((a, b) => (a.order ?? 9999) - (b.order ?? 9999));

        const newTotal = roundMoney(accounts.reduce((sum, a) => sum + Number(a.balance || 0), 0));
        let changedAccountId = null;
        for (const a of accounts) {
            const prev = lastKnownAccountBalances.get(a.id);
            if (prev !== undefined && roundMoney(a.balance) !== prev) {
                changedAccountId = a.id;
                break;
            }
        }
        if (lastKnownTotal !== null && newTotal !== lastKnownTotal) {
            triggerMoneyFeedback(newTotal - lastKnownTotal, changedAccountId);
        } else if (changedAccountId) {
            const prev = lastKnownAccountBalances.get(changedAccountId);
            const curr = roundMoney(accountById(changedAccountId)?.balance || 0);
            triggerMoneyFeedback(curr - prev, changedAccountId);
        }

        renderAll();
        updateWelcomePreview();

        lastKnownTotal = newTotal;
        lastKnownAccountBalances = new Map(accounts.map(a => [a.id, roundMoney(a.balance)]));
        if (showMessage) notify("Everything is up to date.");
    } finally {
        refreshBusy = false;
    }
}
function renderAll() {
    renderDashboard();
    renderAccounts();
    populateAccountOptions();
    renderHistory();
    renderDebts();
    renderNotes();
    renderReports();
}
function accountById(id) { return accounts.find(a => a.id === id); }
function colorFor(color) {
    return color === "blue" ? "#175cd3" : color === "yellow" ? "#d97706" : color === "purple" ? "#7c3aed" : "#0d9457";
}
function makeAccountDot(color) {
    const dot = document.createElement("span");
    dot.className = "account-dot";
    dot.style.background = colorFor(color);
    return dot;
}

/* CLIPPED SINGLE-LINE ROLLING NUMBER COUNTER (0.85s) */
function animateMoney(element, target) {
    if (!element) return;
    const end = roundMoney(target);
    const formatted = peso(end);
    const prevFormatted = element.dataset.formattedValue;
    element.dataset.numericValue = String(end);
    element.dataset.formattedValue = formatted;

    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches || !prevFormatted || prevFormatted === formatted) {
        element.textContent = formatted;
        return;
    }

    element.innerHTML = "";
    [...formatted].forEach((char, idx) => {
        if (/\d/.test(char)) {
            const targetDigit = Number(char);
            const prevDigitChar = prevFormatted[idx];
            const startDigit = /\d/.test(prevDigitChar) ? Number(prevDigitChar) : 0;

            const slot = document.createElement("span");
            slot.className = "roll-slot";
            const strip = document.createElement("span");
            strip.className = "roll-strip";

            for (let d = 0; d <= 9; d++) {
                const digitEl = document.createElement("span");
                digitEl.textContent = String(d);
                strip.append(digitEl);
            }
            strip.style.transform = `translateY(-${startDigit * 10}%)`;
            slot.append(strip);
            element.append(slot);

            requestAnimationFrame(() => {
                requestAnimationFrame(() => {
                    strip.style.transform = `translateY(-${targetDigit * 10}%)`;
                });
            });
        } else {
            const staticChar = document.createElement("span");
            staticChar.textContent = char;
            element.append(staticChar);
        }
    });
}

function currentMonthTransactions(type) {
    const now = new Date();
    return allTransactions.filter(t => {
        const d = new Date(t.date);
        return t.type === type && d.getMonth() === now.getMonth() && d.getFullYear() === now.getFullYear();
    });
}

function renderDashboard() {
    const total = roundMoney(accounts.reduce((sum, a) => sum + Number(a.balance || 0), 0));
    animateMoney(byId("total-balance"), total);

    const outstandingOwed = debts.filter(d => d.direction === "owe").reduce((s, d) => s + debtOutstanding(d), 0);
    const spendable = Math.max(0, roundMoney(total - outstandingOwed));
    if (byId("spendable-balance")) byId("spendable-balance").textContent = peso(spendable);

    const host = byId("home-accounts");
    host.innerHTML = "";
    accounts.forEach((a, index) => {
        const card = document.createElement("article");
        card.className = "account-card expandable-card stagger-item";
        card.dataset.accountId = a.id;
        card.style.setProperty("--stagger", String(index));
        card.tabIndex = 0;
        card.setAttribute("aria-expanded", "false");

        const top = document.createElement("div");
        top.className = "account-top";
        const name = document.createElement("span");
        name.textContent = a.name;
        top.append(makeAccountDot(a.color), name);

        const balance = document.createElement("h3");
        balance.className = "rolling-number";
        const prevBal = lastKnownAccountBalances.get(a.id);
        if (prevBal !== undefined && prevBal !== roundMoney(a.balance)) {
            balance.dataset.formattedValue = peso(prevBal);
            animateMoney(balance, a.balance);
        } else {
            balance.dataset.formattedValue = peso(a.balance);
            balance.textContent = peso(a.balance);
        }

        const expandWrap = document.createElement("div");
        expandWrap.className = "card-expand-wrap";
        const expandInner = document.createElement("div");
        expandInner.className = "card-expand-inner";
        const typeLabel = document.createElement("div");
        typeLabel.style.cssText = "font-size:11px;color:var(--muted);margin-bottom:8px";
        typeLabel.textContent = a.type;

        const actions = document.createElement("div");
        actions.className = "card-extra-actions";
        const editBtn = document.createElement("button");
        editBtn.type = "button";
        editBtn.className = "mini-pill-btn";
        editBtn.textContent = "Adjust";
        editBtn.onclick = e => { e.stopPropagation(); openBalanceModal(a); };

        const sendBtn = document.createElement("button");
        sendBtn.type = "button";
        sendBtn.className = "mini-pill-btn";
        sendBtn.textContent = "Transfer";
        sendBtn.onclick = e => { e.stopPropagation(); openTransaction("transfer", a.id); };

        actions.append(editBtn, sendBtn);
        expandInner.append(typeLabel, actions);
        expandWrap.append(expandInner);
        card.append(top, balance, expandWrap);

        const toggle = () => {
            const willExpand = !card.classList.contains("expanded");
            host.querySelectorAll(".account-card.expanded").forEach(other => {
                if (other !== card) {
                    other.classList.remove("expanded");
                    other.setAttribute("aria-expanded", "false");
                }
            });
            card.classList.toggle("expanded", willExpand);
            card.setAttribute("aria-expanded", String(willExpand));
        };
        card.addEventListener("click", toggle);
        card.addEventListener("keydown", e => {
            if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(); }
        });
        host.append(card);
    });

    const monthExpenses = currentMonthTransactions("expense");
    const monthIncomes = currentMonthTransactions("income");
    const spent = monthExpenses.reduce((sum, t) => sum + Number(t.amount), 0);
    const incoming = monthIncomes.reduce((sum, t) => sum + Number(t.amount), 0);
    animateMoney(byId("monthly-spending"), spent);
    animateMoney(byId("monthly-income"), incoming);

    if (byId("income-trend-label")) {
        byId("income-trend-label").textContent = `${monthIncomes.length} inflow${monthIncomes.length === 1 ? "" : "s"}`;
    }
    if (byId("spending-trend-label")) {
        const ratio = incoming > 0 ? Math.round((spent / incoming) * 100) : 0;
        byId("spending-trend-label").textContent = incoming > 0 ? `${ratio}% of income` : `${monthExpenses.length} outflow${monthExpenses.length === 1 ? "" : "s"}`;
    }

    renderRecent();
    renderDashboardPinnedNotes();
    renderDashboardReminders();
}

document.querySelectorAll("[data-home-filter]").forEach(btn => {
    btn.addEventListener("click", () => {
        document.querySelectorAll("[data-home-filter]").forEach(b => b.classList.remove("active"));
        btn.classList.add("active");
        activeHomeFilter = btn.dataset.homeFilter;
        renderRecent();
    });
});

function renderDashboardPinnedNotes() {
    const host = byId("dashboard-pinned-notes");
    if (!host) return;
    host.innerHTML = "";
    const pinned = notes.filter(n => n.pinned).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    if (!pinned.length) {
        host.innerHTML = '<div class="empty-state compact-empty"><p>No pinned notes or tasks. Pin any note to keep a reminder here.</p></div>';
        return;
    }
    pinned.slice(0, 4).forEach(note => {
        const items = normalizeNoteItems(note);
        const row = document.createElement("div");
        row.className = "reminder-row";
        row.style.cursor = "pointer";
        const info = document.createElement("div");
        const title = document.createElement("strong");
        title.textContent = note.title;
        const sub = document.createElement("span");
        if (note.kind === "checklist" && items.length) {
            const done = items.filter(i => i.done).length;
            const nextOpen = items.find(i => !i.done);
            sub.textContent = nextOpen ? `Next: ${nextOpen.text} (${done}/${items.length} done)` : `All ${items.length} checklist items done!`;
        } else {
            sub.textContent = note.body || "Reminder note";
        }
        info.append(title, sub);

        const badge = document.createElement("strong");
        badge.className = "amount-warning";
        badge.textContent = note.kind === "checklist" ? "Checklist" : "Pinned";
        row.append(info, badge);
        row.onclick = () => showPage("notes");
        host.append(row);
    });
}

function renderAccounts() {
    const host = byId("accounts-list");
    host.innerHTML = "";
    if (!accounts.length) {
        host.innerHTML = '<div class="empty-state"><p>No accounts yet. Tap "Add account" to begin.</p></div>';
        return;
    }
    accounts.forEach((a, index) => {
        const row = document.createElement("article");
        row.className = "account-row draggable-item stagger-item";
        row.style.setProperty("--stagger", String(index));
        row.dataset.accountId = a.id;

        const top = document.createElement("div");
        top.className = "account-row-top";
        const name = document.createElement("div");
        name.className = "account-row-name";

        const handle = document.createElement("span");
        handle.className = "drag-handle";
        handle.textContent = "⋮⋮";
        handle.title = "Drag to reorder";
        handle.setAttribute("aria-label", `Reorder ${a.name}`);

        name.append(handle, makeAccountDot(a.color));
        const label = document.createElement("span");
        label.textContent = a.name;
        name.append(label);

        const balance = document.createElement("div");
        balance.className = "account-row-balance";
        balance.textContent = peso(a.balance);
        top.append(name, balance);

        const bottom = document.createElement("div");
        bottom.className = "account-row-bottom";
        const type = document.createElement("span");
        type.className = "account-type";
        type.textContent = a.type;

        const actions = document.createElement("div");
        actions.className = "inline-actions";
        const manage = document.createElement("button");
        manage.className = "update-button";
        manage.textContent = "Manage";
        manage.onclick = () => openBalanceModal(a);

        const transfer = document.createElement("button");
        transfer.className = "update-button";
        transfer.textContent = "Transfer";
        transfer.onclick = () => openTransaction("transfer", a.id);

        const del = document.createElement("button");
        del.className = "small-action delete";
        del.textContent = "Delete";
        del.setAttribute("aria-label", `Delete ${a.name}`);
        del.onclick = () => deleteAccount(a);

        actions.append(manage, transfer, del);
        bottom.append(type, actions);
        row.append(top, bottom);
        host.append(row);
    });
    enablePointerReorder(host);
}

function enablePointerReorder(host) {
    host.querySelectorAll(".drag-handle").forEach(handle => {
        handle.addEventListener("pointerdown", e => {
            e.preventDefault();
            const row = handle.closest(".draggable-item");
            if (!row) return;
            row.classList.add("dragging");
            handle.setPointerCapture(e.pointerId);

            const onMove = moveEvent => {
                const items = [...host.querySelectorAll(".draggable-item:not(.dragging)")];
                const afterItem = items.find(item => {
                    const box = item.getBoundingClientRect();
                    return moveEvent.clientY < box.top + box.height / 2;
                });
                if (afterItem) host.insertBefore(row, afterItem);
                else host.appendChild(row);
            };

            const onUp = async () => {
                row.classList.remove("dragging");
                handle.removeEventListener("pointermove", onMove);
                handle.removeEventListener("pointerup", onUp);
                handle.removeEventListener("pointercancel", onUp);
                const ids = [...host.querySelectorAll(".draggable-item")].map(el => el.dataset.accountId);
                await saveAccountOrder(ids);
            };

            handle.addEventListener("pointermove", onMove);
            handle.addEventListener("pointerup", onUp);
            handle.addEventListener("pointercancel", onUp);
        });
    });
}

async function saveAccountOrder(ids) {
    const database = await ensureDb();
    const tx = database.transaction("accounts", "readwrite"), store = tx.objectStore("accounts");
    ids.forEach((id, index) => {
        const a = accountById(id);
        if (a) store.put({ ...a, order: index });
    });
    await txDone(tx);
    await refreshData();
}

function populateAccountOptions() {
    const fill = (id, placeholder, selected = "") => {
        const select = byId(id);
        if (!select) return;
        select.innerHTML = `<option value="">${placeholder}</option>`;
        accounts.forEach(a => {
            const option = document.createElement("option");
            option.value = a.id;
            option.textContent = a.name;
            select.append(option);
        });
        if (accounts.some(a => a.id === selected)) select.value = selected;
    };
    const expenseSelected = byId("transaction-account")?.value || "";
    const fromSelected = byId("transfer-from")?.value || "";
    const toSelected = byId("transfer-to")?.value || "";
    fill("transaction-account", "Select account", expenseSelected);
    fill("transfer-from", "Transfer from", fromSelected);
    fill("transfer-to", "Transfer to", toSelected);

    const filter = byId("history-account");
    if (filter) {
        const old = filter.value;
        filter.innerHTML = '<option value="all">All accounts</option>';
        accounts.forEach(a => {
            const o = document.createElement("option");
            o.value = a.id;
            o.textContent = a.name;
            filter.append(o);
        });
        if ([...filter.options].some(o => o.value === old)) filter.value = old;
    }
}

async function addAccount(data) {
    const database = await ensureDb();
    const tx = database.transaction(["accounts", "transactions"], "readwrite");
    tx.objectStore("accounts").add(data);
    if (Number(data.balance) > 0) {
        tx.objectStore("transactions").add({
            type: "balance_adjustment",
            accountId: data.id,
            accountName: data.name,
            amount: Number(data.balance),
            balanceAfter: Number(data.balance),
            note: "Initial account balance",
            date: new Date().toISOString()
        });
    }
    await txDone(tx);
}

async function renameAccount(id, name) {
    name = cleanStr(name, 50);
    if (!name) throw Error("Account name cannot be empty.");
    if (accounts.some(a => a.id !== id && a.name.toLowerCase() === name.toLowerCase())) {
        throw Error("An account with that name already exists.");
    }
    const database = await ensureDb();
    const tx = database.transaction(["accounts", "transactions"], "readwrite");
    const store = tx.objectStore("accounts"), a = accountById(id);
    if (!a) throw Error("Account not found.");
    store.put({ ...a, name });
    const req = tx.objectStore("transactions").getAll();
    req.onsuccess = () => req.result
        .filter(t => t.accountId === id || t.fromAccountId === id || t.toAccountId === id)
        .forEach(t => {
            if (t.accountId === id) t.accountName = name;
            if (t.fromAccountId === id) t.fromAccountName = name;
            if (t.toAccountId === id) t.toAccountName = name;
            tx.objectStore("transactions").put(t);
        });
    await txDone(tx);
}

async function deleteAccount(account) {
    const linked = allTransactions.filter(t => t.accountId === account.id || t.fromAccountId === account.id || t.toAccountId === account.id).length;
    const warning = `Delete "${account.name}"?\n\nIts current balance (${peso(account.balance)}) will be removed from your account list. ${linked} linked transaction record(s) will remain in Activity history, but this account will no longer be available for new transactions.\n\nThis cannot be undone.`;
    if (!confirm(warning)) return;
    const database = await ensureDb();
    const tx = database.transaction("accounts", "readwrite");
    tx.objectStore("accounts").delete(account.id);
    await txDone(tx);
    await refreshData();
    notify(`Deleted ${account.name}. Past activity was kept.`);
}

async function updateBalance(id, newBalance, note) {
    const a = accountById(id);
    if (!a) throw Error("Account not found.");
    newBalance = roundMoney(newBalance);
    if (!Number.isFinite(newBalance) || newBalance < 0 || newBalance > MAX_MONEY) throw Error("Enter a valid non-negative balance.");
    const diff = roundMoney(newBalance - Number(a.balance));
    if (!diff) return false;
    const database = await ensureDb();
    const tx = database.transaction(["accounts", "transactions"], "readwrite");
    tx.objectStore("accounts").put({ ...a, balance: newBalance });
    tx.objectStore("transactions").add({
        type: "balance_adjustment",
        accountId: id,
        accountName: a.name,
        amount: diff,
        balanceAfter: newBalance,
        note: cleanStr(note, 100) || "Manual balance update",
        date: new Date().toISOString()
    });
    await txDone(tx);
    return true;
}

async function saveMoneyTransaction(data) {
    const amount = roundMoney(data.amount);
    if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_MONEY) throw Error("Enter a valid amount.");
    const account = accountById(data.accountId);
    if (!account) throw Error("Select a valid account.");
    const delta = data.type === "expense" ? -amount : amount;
    const next = roundMoney(Number(account.balance) + delta);
    if (next < -0.001) throw Error(`Insufficient balance. Available: ${peso(account.balance)}`);
    if (next > MAX_MONEY) throw Error("Resulting account balance exceeds the supported limit.");
    const database = await ensureDb();
    const tx = database.transaction(["accounts", "transactions"], "readwrite");
    tx.objectStore("accounts").put({ ...account, balance: Math.max(0, next) });
    tx.objectStore("transactions").add({
        type: data.type,
        accountId: account.id,
        accountName: account.name,
        amount,
        balanceAfter: Math.max(0, next),
        description: cleanStr(data.description, 100),
        category: cleanStr(data.category, 40),
        note: cleanStr(data.note, 120),
        date: data.date
    });
    await txDone(tx);
}

async function saveTransfer(data) {
    const amount = roundMoney(data.amount), fee = roundMoney(data.fee || 0);
    if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_MONEY) throw Error("Enter a valid transfer amount.");
    if (!data.fromAccountId || !data.toAccountId || data.fromAccountId === data.toAccountId) {
        throw Error("Choose two different accounts.");
    }
    const from = accountById(data.fromAccountId), to = accountById(data.toAccountId);
    if (!from || !to) throw Error("Select valid accounts.");
    if (!Number.isFinite(fee) || fee < 0 || fee > MAX_MONEY) throw Error("Enter a valid transfer fee.");
    if (amount + fee > Number(from.balance)) throw Error("The transfer amount and fee exceed the available balance.");
    const fromAfter = roundMoney(Number(from.balance) - amount - fee);
    const toAfter = roundMoney(Number(to.balance) + amount);
    if (toAfter > MAX_MONEY) throw Error("Destination balance exceeds the supported limit.");
    const database = await ensureDb();
    const tx = database.transaction(["accounts", "transactions"], "readwrite");
    tx.objectStore("accounts").put({ ...from, balance: fromAfter });
    tx.objectStore("accounts").put({ ...to, balance: toAfter });
    tx.objectStore("transactions").add({
        type: "transfer",
        amount,
        fee,
        fromAccountId: from.id,
        fromAccountName: from.name,
        toAccountId: to.id,
        toAccountName: to.name,
        description: cleanStr(data.description, 100) || "Account transfer",
        date: data.date,
        balanceAfter: fromAfter
    });
    if (fee > 0) {
        tx.objectStore("transactions").add({
            type: "expense",
            amount: fee,
            accountId: from.id,
            accountName: from.name,
            description: "Transfer fee",
            category: "Bills & Utilities",
            date: data.date,
            note: "Transfer fee"
        });
    }
    await txDone(tx);
}

/* MODALS AND FORMS */
function closeModal(id) { byId(id)?.classList.remove("show"); }
function openBalanceModal(a) {
    byId("modal-account-name").textContent = a.name;
    byId("selected-account-id").value = a.id;
    byId("current-balance").textContent = peso(a.balance);
    byId("new-balance").value = a.balance;
    byId("adjustment-note").value = "";
    byId("balance-modal").classList.add("show");
}
byId("close-modal").onclick = () => closeModal("balance-modal");
byId("balance-modal").addEventListener("click", e => { if (e.target === byId("balance-modal")) closeModal("balance-modal"); });
byId("rename-account").onclick = async () => {
    const id = byId("selected-account-id").value, a = accountById(id);
    if (!a) return;
    const name = prompt("Enter the new account name:", a.name);
    if (name === null) return;
    try {
        await renameAccount(id, name);
        await refreshData();
        byId("modal-account-name").textContent = cleanStr(name, 50);
        notify("Account renamed.");
    } catch (e) { alert(e.message); }
};
byId("balance-form").addEventListener("submit", async e => {
    e.preventDefault();
    const button = e.target.querySelector('[type="submit"]');
    setButtonLoading(button, true, "Updating balance...");
    try {
        await new Promise(r => setTimeout(r, 240));
        const changed = await updateBalance(
            byId("selected-account-id").value,
            byId("new-balance").value,
            byId("adjustment-note").value
        );
        closeModal("balance-modal");
        await refreshData();
        if (!changed) notify("No balance changes were made.");
        else { showCompletion(); notify("Balance updated."); }
    } catch (err) { alert(err.message); }
    finally { setButtonLoading(button, false); }
});

byId("add-account-button").onclick = () => {
    byId("add-account-form").reset();
    byId("new-account-balance").value = "0";
    byId("add-account-modal").classList.add("show");
};
byId("close-add-account").onclick = () => closeModal("add-account-modal");
byId("add-account-modal").addEventListener("click", e => { if (e.target === byId("add-account-modal")) closeModal("add-account-modal"); });
byId("add-account-form").addEventListener("submit", async e => {
    e.preventDefault();
    const name = cleanStr(byId("new-account-name").value, 50);
    const type = cleanStr(byId("new-account-type").value, 30);
    const balance = roundMoney(byId("new-account-balance").value);
    if (!name || !Number.isFinite(balance) || balance < 0 || balance > MAX_MONEY) {
        return alert("Enter a valid account name and starting balance.");
    }
    if (accounts.some(a => a.name.toLowerCase() === name.toLowerCase())) {
        return alert("An account with that name already exists.");
    }
    const button = e.target.querySelector('[type="submit"]');
    setButtonLoading(button, true, "Creating account...");
    const colors = ["blue", "yellow", "green", "purple"];
    try {
        await new Promise(r => setTimeout(r, 240));
        await addAccount({
            id: uid(),
            name,
            type,
            balance,
            color: colors[accounts.length % colors.length],
            order: accounts.length
        });
        closeModal("add-account-modal");
        await refreshData();
        showCompletion();
        notify("Account added.");
    } catch (err) {
        alert("Could not add account: " + (err?.message || err));
    } finally {
        setButtonLoading(button, false);
    }
});

function openTransaction(type = "expense", preselectedAccount = "") {
    byId("transaction-form").reset();
    byId("transaction-type").value = type;
    byId("transaction-date").value = localDateInput();
    byId("transaction-category-wrap").hidden = type !== "expense";
    byId("transaction-account-wrap").hidden = type === "transfer";
    byId("transaction-account").required = type !== "transfer";
    byId("transfer-fields").hidden = type !== "transfer";
    byId("transaction-modal-title").textContent = type === "income" ? "Add Income" : type === "transfer" ? "Transfer Money" : "Record Expense";
    byId("transaction-submit").textContent = type === "income" ? "Save Income" : type === "transfer" ? "Confirm Transfer" : "Save Expense";
    populateAccountOptions();
    if (preselectedAccount && type !== "transfer") byId("transaction-account").value = preselectedAccount;
    if (preselectedAccount && type === "transfer") byId("transfer-from").value = preselectedAccount;
    updateTransactionAccountInfo();
    byId("transaction-modal").classList.add("show");
}
function updateTransactionAccountInfo() {
    const type = byId("transaction-type").value;
    if (type === "transfer") {
        const from = accountById(byId("transfer-from").value);
        byId("transaction-account-info").textContent = from
            ? `Available in ${from.name}: ${peso(from.balance)}`
            : "Choose source and destination accounts above.";
        return;
    }
    const a = accountById(byId("transaction-account").value);
    byId("transaction-account-info").textContent = a
        ? `Available balance: ${peso(a.balance)}`
        : "Select an account to see its available balance.";
}
byId("add-expense-button").onclick = () => openTransaction("expense");
byId("nav-expense").onclick = () => openTransaction("expense");
byId("quick-income").onclick = () => openTransaction("income");
byId("quick-transfer").onclick = () => openTransaction("transfer");
byId("close-transaction-modal").onclick = () => closeModal("transaction-modal");
byId("transaction-modal").addEventListener("click", e => { if (e.target === byId("transaction-modal")) closeModal("transaction-modal"); });
byId("transaction-account").onchange = updateTransactionAccountInfo;
byId("transfer-from").onchange = updateTransactionAccountInfo;
byId("transaction-type").onchange = () => {
    const type = byId("transaction-type").value;
    byId("transaction-category-wrap").hidden = type !== "expense";
    byId("transaction-account-wrap").hidden = type === "transfer";
    byId("transaction-account").required = type !== "transfer";
    byId("transfer-fields").hidden = type !== "transfer";
    byId("transaction-modal-title").textContent = type === "income" ? "Add Income" : type === "transfer" ? "Transfer Money" : "Record Expense";
    byId("transaction-submit").textContent = type === "income" ? "Save Income" : type === "transfer" ? "Confirm Transfer" : "Save Expense";
    updateTransactionAccountInfo();
};
byId("transaction-form").addEventListener("submit", async e => {
    e.preventDefault();
    const type = byId("transaction-type").value;
    const amount = Number(byId("transaction-amount").value);
    const description = cleanStr(byId("transaction-description").value, 100);
    const date = byId("transaction-date").value;
    const button = byId("transaction-submit");
    if (!description || !date) return alert("Complete the required fields.");
    setButtonLoading(button, true, type === "transfer" ? "Transferring..." : "Saving transaction...");
    try {
        await new Promise(r => setTimeout(r, 260));
        if (type === "transfer") {
            await saveTransfer({
                amount,
                fromAccountId: byId("transfer-from").value,
                toAccountId: byId("transfer-to").value,
                fee: Number(byId("transfer-fee").value || 0),
                description,
                date: new Date(date).toISOString()
            });
        } else {
            const category = type === "expense" ? byId("transaction-category").value : "";
            if (type === "expense" && !category) throw Error("Select an expense category.");
            await saveMoneyTransaction({
                type,
                amount,
                accountId: byId("transaction-account").value,
                description,
                category,
                date: new Date(date).toISOString()
            });
        }
        closeModal("transaction-modal");
        await refreshData();
        showCompletion();
        notify("Transaction saved.");
    } catch (err) { alert(err.message); }
    finally { setButtonLoading(button, false); }
});

/* DESIGN A TRANSACTION ROWS WITH LEADING BADGE & CHEVRON */
function sortTransactions(list) { return [...list].sort((a, b) => new Date(b.date) - new Date(a.date)); }
function transactionRow(t, index = 0) {
    const row = document.createElement("div");
    row.className = "transaction-row stagger-item";
    row.style.setProperty("--stagger", String(Math.min(index, 12)));
    row.tabIndex = 0;

    const main = document.createElement("div");
    main.className = "transaction-main";

    const leading = document.createElement("div");
    leading.className = "tx-leading";

    const badge = document.createElement("div");
    badge.className = `tx-icon-badge ${t.type === "income" ? "income" : t.type === "transfer" ? "transfer" : "expense"}`;
    if (t.type === "income") {
        badge.innerHTML = '<svg class="ui-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14"/><path d="m18 13-6 6-6-6"/></svg>';
    } else if (t.type === "transfer") {
        badge.innerHTML = '<svg class="ui-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 10h14l-4-4"/><path d="M17 14H3l4 4"/></svg>';
    } else {
        badge.innerHTML = '<svg class="ui-icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="6" width="18" height="12" rx="2"/><path d="M12 10v4"/><path d="m9.5 12.5 2.5 2.5 2.5-2.5"/></svg>';
    }

    const info = document.createElement("div");
    info.className = "transaction-info";
    const title = document.createElement("span");
    title.className = "transaction-title";
    const details = document.createElement("span");
    details.className = "transaction-details";

    const trailing = document.createElement("div");
    trailing.className = "tx-trailing";
    const amount = document.createElement("span");
    amount.className = "transaction-amount";

    let signed = "";
    if (t.type === "expense") {
        title.textContent = t.description || "Expense";
        details.textContent = `${t.category || "Others"} · ${formatDate(t.date, false)}`;
        signed = "−";
        amount.classList.add("amount-negative");
    } else if (t.type === "income") {
        title.textContent = t.description || "Income";
        details.textContent = `${t.accountName || "Account"} · ${formatDate(t.date, false)}`;
        signed = "+";
        amount.classList.add("amount-positive");
    } else if (t.type === "transfer") {
        title.textContent = t.description || "Account transfer";
        details.textContent = `${t.fromAccountName || "Account"} → ${t.toAccountName || "Account"}`;
        signed = "↔ ";
        amount.classList.add("amount-transfer");
    } else {
        title.textContent = t.note || "Balance adjustment";
        details.textContent = `${t.accountName || "Account"} · ${formatDate(t.date, false)}`;
        signed = Number(t.amount) > 0 ? "+" : "";
        amount.classList.add(Number(t.amount) >= 0 ? "amount-positive" : "amount-negative");
    }
    amount.textContent = signed + peso(t.amount);
    info.append(title, details);
    leading.append(badge, info);

    const chev = document.createElement("span");
    chev.innerHTML = '<svg class="ui-icon chevron-icon" viewBox="0 0 24 24" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>';
    trailing.append(amount, chev);

    main.append(leading, trailing);
    row.append(main);

    const extra = document.createElement("div");
    extra.className = "transaction-extra";
    const extraInner = document.createElement("div");
    extraInner.className = "transaction-extra-inner";

    const stamp = document.createElement("span");
    const accInfo = t.type === "transfer" ? "" : `${t.accountName || ""} · `;
    stamp.textContent = accInfo + formatDate(t.date) + (typeof t.balanceAfter === "number" ? ` · Bal: ${peso(t.balanceAfter)}` : "");

    const del = document.createElement("button");
    del.type = "button";
    del.className = "small-action delete";
    del.textContent = "Delete";
    del.onclick = e => { e.stopPropagation(); deleteTransaction(t); };

    extraInner.append(stamp, del);
    extra.append(extraInner);
    row.append(extra);

    const toggle = () => row.classList.toggle("expanded");
    row.addEventListener("click", toggle);
    row.addEventListener("keydown", e => {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(); }
    });
    return row;
}

function renderRecent() {
    const host = byId("recent-transactions");
    host.innerHTML = "";
    const filtered = sortTransactions(allTransactions).filter(t => {
        if (activeHomeFilter === "all") return true;
        return t.type === activeHomeFilter;
    });
    const list = filtered.slice(0, 5);
    if (!list.length) {
        host.innerHTML = '<div class="empty-state"><p>No matching activity yet</p></div>';
        return;
    }
    list.forEach((t, idx) => host.append(transactionRow(t, idx)));
}

function dateBounds() {
    const mode = byId("history-period").value, now = new Date(), start = new Date(now), end = new Date(now);
    start.setHours(0, 0, 0, 0);
    end.setHours(23, 59, 59, 999);
    if (mode === "day") return [start, end];
    if (mode === "week") { start.setDate(start.getDate() - ((start.getDay() + 6) % 7)); return [start, end]; }
    if (mode === "month") { start.setDate(1); return [start, end]; }
    if (mode === "custom") {
        const f = byId("history-from").value, t = byId("history-to").value;
        return [f ? new Date(f + "T00:00:00") : null, t ? new Date(t + "T23:59:59.999") : null];
    }
    return [null, null];
}

function renderHistory() {
    const host = byId("history-list");
    if (!host) return;
    host.innerHTML = "";
    const mode = byId("history-period").value;
    byId("custom-dates").classList.toggle("show", mode === "custom");
    const [from, to] = dateBounds(), account = byId("history-account").value;
    const category = byId("history-category").value, search = byId("history-search").value.trim().toLowerCase();
    const filtered = sortTransactions(allTransactions).filter(t => {
        const d = new Date(t.date);
        if (from && d < from) return false;
        if (to && d > to) return false;
        if (account !== "all" && t.accountId !== account && t.fromAccountId !== account && t.toAccountId !== account) return false;
        if (category !== "all" && (t.type !== "expense" || !(t.category === category || (t.category || "").startsWith(category + ":")))) return false;
        const haystack = `${t.description || ""} ${t.note || ""} ${t.accountName || ""} ${t.fromAccountName || ""} ${t.toAccountName || ""} ${t.category || ""}`.toLowerCase();
        return !search || haystack.includes(search);
    });
    const expenseTotal = filtered.filter(t => t.type === "expense").reduce((s, t) => s + Number(t.amount), 0);
    byId("filtered-expense-total").textContent = peso(expenseTotal);
    if (!filtered.length) {
        host.innerHTML = '<div class="empty-state"><p>No matching transactions</p></div>';
        return;
    }
    filtered.forEach((t, idx) => host.append(transactionRow(t, idx)));
}
["history-period", "history-from", "history-to", "history-account", "history-category"].forEach(id => byId(id).addEventListener("change", renderHistory));
byId("history-search").addEventListener("input", renderHistory);

async function deleteTransaction(t) {
    if (!confirm(`Delete this ${t.type.replace("_", " ")}?\n\nThe affected account balance(s) will be reversed where the account still exists.`)) return;
    const database = await ensureDb();
    const tx = database.transaction(["accounts", "transactions"], "readwrite");
    const as = tx.objectStore("accounts"), ts = tx.objectStore("transactions");
    const req = as.getAll();
    req.onsuccess = () => {
        const map = new Map(req.result.map(a => [a.id, { ...a }]));
        const adjust = (id, delta) => {
            const a = map.get(id);
            if (!a) return;
            a.balance = roundMoney(Number(a.balance) + delta);
            if (a.balance < -0.001) throw Error(`Reversing this transaction would make ${a.name} negative.`);
            if (a.balance < 0) a.balance = 0;
        };
        try {
            if (t.type === "expense") adjust(t.accountId, Number(t.amount));
            else if (t.type === "income") adjust(t.accountId, -Number(t.amount));
            else if (t.type === "transfer") {
                adjust(t.fromAccountId, Number(t.amount));
                adjust(t.toAccountId, -Number(t.amount));
            } else if (t.type === "balance_adjustment") adjust(t.accountId, -Number(t.amount));
            map.forEach(a => as.put(a));
            ts.delete(t.id);
        } catch (err) { tx.abort(); alert(err.message); }
    };
    try {
        await txDone(tx);
        await refreshData();
        notify("Transaction deleted.");
    } catch (err) {
        if (err?.name !== "AbortError") alert(err.message || "Could not delete transaction.");
    }
}

/* DEBTS / MONEY OWED */
function debtOutstanding(debt) { return Math.max(0, roundMoney(Number(debt.amount) - Number(debt.paidAmount || 0))); }
async function saveDebt(data) {
    const amount = roundMoney(data.amount);
    const person = cleanStr(data.person, 80);
    if (!person || !Number.isFinite(amount) || amount <= 0 || amount > MAX_MONEY) throw Error("Enter a person and valid amount.");
    const record = {
        id: uid(),
        direction: data.direction === "owed" ? "owed" : "owe",
        person,
        description: cleanStr(data.description, 100),
        amount,
        paidAmount: 0,
        dueDate: cleanStr(data.dueDate, 20),
        createdAt: new Date().toISOString(),
        status: "unpaid"
    };
    const database = await ensureDb();
    const tx = database.transaction("debts", "readwrite");
    tx.objectStore("debts").add(record);
    await txDone(tx);
}
async function repayDebt(debt, amount, accountId) {
    amount = roundMoney(amount);
    const account = accountById(accountId);
    if (!account || !Number.isFinite(amount) || amount <= 0) throw Error("Enter a valid repayment and account.");
    const outstanding = debtOutstanding(debt);
    if (amount > outstanding) throw Error(`Repayment cannot exceed the outstanding ${peso(outstanding)}.`);
    if (debt.direction === "owe" && amount > Number(account.balance)) throw Error(`Insufficient balance in ${account.name}.`);
    const updated = { ...debt, paidAmount: roundMoney(Number(debt.paidAmount || 0) + amount) };
    updated.status = updated.paidAmount >= updated.amount ? "paid" : "partial";
    const nextBalance = roundMoney(Number(account.balance) + (debt.direction === "owed" ? amount : -amount));
    const database = await ensureDb();
    const tx = database.transaction(["debts", "accounts", "transactions"], "readwrite");
    tx.objectStore("debts").put(updated);
    tx.objectStore("accounts").put({ ...account, balance: nextBalance });
    tx.objectStore("transactions").add({
        type: debt.direction === "owe" ? "expense" : "income",
        accountId: account.id,
        accountName: account.name,
        amount,
        description: debt.direction === "owe" ? `Debt repayment: ${debt.person}` : `Debt collection: ${debt.person}`,
        category: debt.direction === "owe" ? "Others" : "",
        note: `Debt record ${debt.id}`,
        date: new Date().toISOString()
    });
    await txDone(tx);
}
function renderDebts() {
    const host = byId("debts-list");
    if (!host) return;
    host.innerHTML = "";
    if (!debts.length) {
        host.innerHTML = '<div class="empty-state"><p>No debt records yet. Add money you owe or money owed to you.</p></div>';
        return;
    }
    debts.forEach((d, idx) => {
        const remaining = debtOutstanding(d), overdue = remaining > 0 && d.dueDate && d.dueDate < new Date().toISOString().slice(0, 10);
        const card = document.createElement("article");
        card.className = "debt-card stagger-item";
        card.style.setProperty("--stagger", String(idx));

        const head = document.createElement("div");
        head.className = "debt-card-head";
        const person = document.createElement("div");
        const h = document.createElement("h3");
        h.textContent = d.person;
        const sub = document.createElement("p");
        sub.textContent = `${d.direction === "owe" ? "I owe" : "Owed to me"}${d.description ? " · " + d.description : ""}`;
        person.append(h, sub);

        const status = document.createElement("span");
        status.className = `status-pill ${remaining === 0 ? "paid" : overdue ? "overdue" : "pending"}`;
        status.textContent = remaining === 0 ? "Paid" : overdue ? "Overdue" : d.status === "partial" ? "Partial" : "Unpaid";
        head.append(person, status);

        const money = document.createElement("div");
        money.className = "debt-amount";
        money.textContent = peso(remaining);

        const meta = document.createElement("p");
        meta.className = "debt-meta";
        meta.textContent = `Original ${peso(d.amount)} · Paid ${peso(d.paidAmount || 0)} · Due ${d.dueDate ? formatDate(d.dueDate, false) : "Not set"}`;

        const actions = document.createElement("div");
        actions.className = "debt-actions";
        if (remaining > 0) {
            const repay = document.createElement("button");
            repay.className = "update-button";
            repay.textContent = d.direction === "owe" ? "Record repayment" : "Record collection";
            repay.onclick = () => openRepayment(d);
            actions.append(repay);
        }
        const del = document.createElement("button");
        del.className = "small-action delete";
        del.textContent = "Delete";
        del.onclick = async () => {
            if (!confirm("Delete this debt record? Previous repayments will remain in transaction history.")) return;
            const database = await ensureDb();
            const tx = database.transaction("debts", "readwrite");
            tx.objectStore("debts").delete(d.id);
            await txDone(tx);
            await refreshData();
            notify("Debt record deleted.");
        };
        actions.append(del);
        card.append(head, money, meta, actions);
        host.append(card);
    });
}
function renderDashboardReminders() {
    const host = byId("dashboard-reminders");
    host.innerHTML = "";
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const upcoming = debts
        .filter(d => debtOutstanding(d) > 0 && d.dueDate)
        .sort((a, b) => a.dueDate.localeCompare(b.dueDate))
        .slice(0, 4);
    if (!upcoming.length) {
        host.innerHTML = '<div class="empty-state compact-empty"><p>No upcoming debt reminders</p></div>';
        return;
    }
    upcoming.forEach(d => {
        const due = new Date(d.dueDate + "T00:00:00"), days = Math.round((due - today) / 86400000);
        const row = document.createElement("div");
        row.className = "reminder-row";
        const info = document.createElement("div"), name = document.createElement("strong"), desc = document.createElement("span");
        name.textContent = d.person;
        desc.textContent = `${d.direction === "owe" ? "You owe" : "Owed to you"} · ${formatDate(d.dueDate, false)}`;
        info.append(name, desc);
        const amount = document.createElement("strong");
        amount.className = days < 0 ? "amount-negative" : days === 0 ? "amount-warning" : "";
        amount.textContent = `${peso(debtOutstanding(d))}${days < 0 ? " · Overdue" : days === 0 ? " · Today" : ` · ${days}d`}`;
        row.append(info, amount);
        host.append(row);
    });
}

/* INTERACTIVE CHECKLISTS & PINNED NOTES */
function normalizeNoteItems(note) {
    if (Array.isArray(note.items) && note.items.length) return note.items;
    if (note.kind === "checklist" && note.body) {
        return [{ id: uid(), text: note.body, done: !!note.checked }];
    }
    return [];
}

async function saveNote(data) {
    const kind = data.kind === "checklist" ? "checklist" : "note";
    const title = cleanStr(data.title, 80) || (kind === "checklist" ? "Checklist" : "Untitled note");
    const body = String(data.body ?? "").trim().slice(0, 1000);
    const items = kind === "checklist" ? data.items : [];

    if (kind === "checklist" && !items.length) throw Error("Add at least one checklist item.");
    if (kind === "note" && !body) throw Error("Note details cannot be empty.");

    const record = {
        id: uid(),
        title,
        body,
        kind,
        items,
        pinned: Boolean(data.pinned),
        checked: false,
        createdAt: new Date().toISOString()
    };
    const database = await ensureDb();
    const tx = database.transaction("notes", "readwrite");
    tx.objectStore("notes").add(record);
    await txDone(tx);
}

async function updateNote(note) {
    const database = await ensureDb();
    const tx = database.transaction("notes", "readwrite");
    tx.objectStore("notes").put(note);
    await txDone(tx);
}

function renderNotes() {
    const host = byId("notes-list");
    if (!host) return;
    host.innerHTML = "";
    if (!notes.length) {
        host.innerHTML = '<div class="empty-state"><p>No notes or checklists yet. Create one and pin it to your Home screen.</p></div>';
        return;
    }
    [...notes].sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || new Date(b.createdAt) - new Date(a.createdAt)).forEach((note, idx) => {
        const card = document.createElement("article");
        card.className = "note-card stagger-item";
        card.style.setProperty("--stagger", String(idx));

        const head = document.createElement("div");
        head.className = "note-card-head";
        const title = document.createElement("h3");
        title.textContent = note.title;

        const actions = document.createElement("div");
        actions.className = "note-card-actions";

        const pinBtn = document.createElement("button");
        pinBtn.type = "button";
        pinBtn.className = `pin-pill ${note.pinned ? "pinned" : ""}`;
        pinBtn.textContent = note.pinned ? "Pinned" : "Pin";
        pinBtn.onclick = async () => {
            await updateNote({ ...note, pinned: !note.pinned });
            await refreshData();
            notify(!note.pinned ? "Pinned to Home Dashboard." : "Unpinned from Home.");
        };

        const del = document.createElement("button");
        del.className = "small-action delete";
        del.textContent = "Delete";
        del.onclick = async () => {
            if (!confirm("Delete this entry?")) return;
            const database = await ensureDb();
            const tx = database.transaction("notes", "readwrite");
            tx.objectStore("notes").delete(note.id);
            await txDone(tx);
            await refreshData();
            notify("Deleted.");
        };
        actions.append(pinBtn, del);
        head.append(title, actions);
        card.append(head);

        if (note.kind === "checklist") {
            const items = normalizeNoteItems(note);
            const doneCount = items.filter(i => i.done).length;

            const prog = document.createElement("div");
            prog.className = "checklist-progress-bar";
            prog.innerHTML = `<span>${doneCount} of ${items.length} completed</span><strong>${items.length ? Math.round((doneCount / items.length) * 100) : 0}%</strong>`;
            card.append(prog);

            const group = document.createElement("div");
            group.className = "checklist-group";
            items.forEach(item => {
                const row = document.createElement("label");
                row.className = "check-item";
                const input = document.createElement("input");
                input.type = "checkbox";
                input.checked = !!item.done;
                input.onchange = async () => {
                    const updatedItems = items.map(it => it.id === item.id ? { ...it, done: input.checked } : it);
                    await updateNote({ ...note, items: updatedItems });
                    await refreshData();
                    if (input.checked && updatedItems.every(it => it.done)) showCompletion();
                };
                const text = document.createElement("span");
                text.textContent = item.text;
                if (item.done) text.className = "checked-text";
                row.append(input, text);
                group.append(row);
            });
            card.append(group);

            const addInline = document.createElement("form");
            addInline.className = "inline-add-task";
            const inlineInput = document.createElement("input");
            inlineInput.type = "text";
            inlineInput.maxLength = 120;
            inlineInput.placeholder = "Add another item...";
            const inlineBtn = document.createElement("button");
            inlineBtn.type = "submit";
            inlineBtn.className = "update-button";
            inlineBtn.textContent = "+";
            addInline.append(inlineInput, inlineBtn);
            addInline.onsubmit = async e => {
                e.preventDefault();
                const val = cleanStr(inlineInput.value, 120);
                if (!val) return;
                const updatedItems = [...items, { id: uid(), text: val, done: false }];
                await updateNote({ ...note, items: updatedItems });
                await refreshData();
            };
            card.append(addInline);
        } else {
            const body = document.createElement("p");
            body.textContent = note.body;
            card.append(body);
        }
        host.append(card);
    });
}

function renderDraftChecklist() {
    const host = byId("checklist-draft-items");
    if (!host) return;
    host.innerHTML = "";
    draftChecklistItems.forEach((item, idx) => {
        const chip = document.createElement("div");
        chip.className = "draft-task-chip";
        const span = document.createElement("span");
        span.textContent = item.text;
        const rm = document.createElement("button");
        rm.type = "button";
        rm.className = "small-action delete";
        rm.textContent = "×";
        rm.onclick = () => {
            draftChecklistItems.splice(idx, 1);
            renderDraftChecklist();
        };
        chip.append(span, rm);
        host.append(chip);
    });
}

function syncNoteModalKind() {
    const kind = byId("note-kind").value;
    byId("checklist-builder-wrap").hidden = kind !== "checklist";
    byId("note-body-wrap").hidden = kind === "checklist";
}

byId("note-kind").addEventListener("change", syncNoteModalKind);
byId("checklist-add-item-btn").addEventListener("click", () => {
    const input = byId("checklist-new-item-input");
    const text = cleanStr(input.value, 120);
    if (!text) return;
    draftChecklistItems.push({ id: uid(), text, done: false });
    input.value = "";
    renderDraftChecklist();
    input.focus();
});
byId("checklist-new-item-input").addEventListener("keydown", e => {
    if (e.key === "Enter") {
        e.preventDefault();
        byId("checklist-add-item-btn").click();
    }
});

byId("add-note-button").onclick = () => {
    byId("note-form").reset();
    draftChecklistItems = [];
    renderDraftChecklist();
    syncNoteModalKind();
    byId("note-modal").classList.add("show");
};
byId("close-note-modal").onclick = () => closeModal("note-modal");
byId("note-modal").addEventListener("click", e => { if (e.target === byId("note-modal")) closeModal("note-modal"); });
byId("note-form").addEventListener("submit", async e => {
    e.preventDefault();
    const kind = byId("note-kind").value;
    const pendingItem = cleanStr(byId("checklist-new-item-input").value, 120);
    if (kind === "checklist" && pendingItem) {
        draftChecklistItems.push({ id: uid(), text: pendingItem, done: false });
    }
    const button = e.target.querySelector('[type="submit"]');
    setButtonLoading(button, true, "Saving...");
    try {
        await new Promise(r => setTimeout(r, 200));
        await saveNote({
            title: byId("note-title").value,
            body: byId("note-body").value,
            kind,
            items: draftChecklistItems,
            pinned: byId("note-pinned").checked
        });
        closeModal("note-modal");
        await refreshData();
        showCompletion();
        notify("Saved.");
    } catch (err) { alert(err.message); }
    finally { setButtonLoading(button, false); }
});

/* DEBT FORM AND REPAYMENT */
byId("add-debt-button").onclick = () => { byId("debt-form").reset(); byId("debt-modal").classList.add("show"); };
byId("close-debt-modal").onclick = () => closeModal("debt-modal");
byId("debt-modal").addEventListener("click", e => { if (e.target === byId("debt-modal")) closeModal("debt-modal"); });
byId("debt-form").addEventListener("submit", async e => {
    e.preventDefault();
    const button = e.target.querySelector('[type="submit"]');
    setButtonLoading(button, true, "Saving record...");
    try {
        await new Promise(r => setTimeout(r, 220));
        await saveDebt({
            direction: byId("debt-direction").value,
            person: byId("debt-person").value,
            amount: Number(byId("debt-amount").value),
            description: byId("debt-description").value,
            dueDate: byId("debt-due-date").value
        });
        closeModal("debt-modal");
        await refreshData();
        showCompletion();
        notify("Debt record saved.");
    } catch (err) { alert(err.message); }
    finally { setButtonLoading(button, false); }
});
function openRepayment(debt) {
    byId("repayment-debt-id").value = debt.id;
    byId("repayment-heading").textContent = debt.direction === "owe" ? `Repayment to ${debt.person}` : `Collection from ${debt.person}`;
    byId("repayment-remaining").textContent = peso(debtOutstanding(debt));
    byId("repayment-amount").value = debtOutstanding(debt);
    byId("repayment-account").innerHTML = "";
    accounts.forEach(a => {
        const o = document.createElement("option");
        o.value = a.id;
        o.textContent = a.name;
        byId("repayment-account").append(o);
    });
    byId("repayment-modal").classList.add("show");
}
byId("close-repayment-modal").onclick = () => closeModal("repayment-modal");
byId("repayment-modal").addEventListener("click", e => { if (e.target === byId("repayment-modal")) closeModal("repayment-modal"); });
byId("repayment-form").addEventListener("submit", async e => {
    e.preventDefault();
    const debt = debts.find(d => d.id === byId("repayment-debt-id").value);
    if (!debt) return alert("Debt record not found.");
    const button = e.target.querySelector('[type="submit"]');
    setButtonLoading(button, true, "Recording payment...");
    try {
        await new Promise(r => setTimeout(r, 240));
        await repayDebt(debt, Number(byId("repayment-amount").value), byId("repayment-account").value);
        closeModal("repayment-modal");
        await refreshData();
        showCompletion();
        notify("Payment recorded.");
    } catch (err) { alert(err.message); }
    finally { setButtonLoading(button, false); }
});

/* REPORTS, CHARTS, BUDGET TARGET & SMART INSIGHTS */
function filterTransactionsByReportPeriod(period) {
    const now = new Date();
    return allTransactions.filter(t => {
        const d = new Date(t.date);
        if (period === "month") return d.getMonth() === now.getMonth() && d.getFullYear() === now.getFullYear();
        if (period === "week") {
            const start = new Date(now);
            start.setHours(0, 0, 0, 0);
            start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
            return d >= start;
        }
        if (period === "30d") {
            const cutoff = new Date(now.getTime() - 30 * 86400000);
            return d >= cutoff;
        }
        return true;
    });
}

function renderReports() {
    const scoped = filterTransactionsByReportPeriod(activeReportPeriod);
    const expenses = scoped.filter(t => t.type === "expense");
    const incomes = scoped.filter(t => t.type === "income");

    const spent = roundMoney(expenses.reduce((s, t) => s + Number(t.amount), 0));
    const earned = roundMoney(incomes.reduce((s, t) => s + Number(t.amount), 0));
    const net = roundMoney(earned - spent);
    const savingsRate = earned > 0 ? Math.max(-999, Math.round((net / earned) * 100)) : 0;

    const monthSpent = roundMoney(currentMonthTransactions("expense").reduce((s, t) => s + Number(t.amount), 0));
    const budget = getMonthlyBudget();
    const budgetSpentEl = byId("budget-spent-label");
    const budgetLimitEl = byId("budget-limit-label");
    const budgetFill = byId("budget-progress-fill");
    const budgetStatus = byId("budget-status-text");

    if (budgetSpentEl) budgetSpentEl.textContent = `${peso(monthSpent)} spent this month`;
    if (budget > 0) {
        const pct = Math.round((monthSpent / budget) * 100);
        if (budgetLimitEl) budgetLimitEl.textContent = `Target: ${peso(budget)} (${pct}%)`;
        if (budgetFill) {
            budgetFill.style.width = `${Math.min(100, pct)}%`;
            budgetFill.className = `progress-fill ${pct >= 100 ? "over" : pct >= 75 ? "warn" : ""}`;
        }
        if (budgetStatus) {
            const rem = roundMoney(budget - monthSpent);
            budgetStatus.textContent = rem >= 0
                ? `${peso(rem)} remaining under your monthly spending limit.`
                : `You exceeded your monthly target by ${peso(Math.abs(rem))}.`;
        }
    } else {
        if (budgetLimitEl) budgetLimitEl.textContent = "No target set";
        if (budgetFill) { budgetFill.style.width = "0%"; budgetFill.className = "progress-fill"; }
        if (budgetStatus) budgetStatus.textContent = "Tap 'Set Target' to cap monthly expenses and get visual alerts.";
    }

    const maxCF = Math.max(earned, spent, 1);
    if (byId("report-income-val")) byId("report-income-val").textContent = peso(earned);
    if (byId("report-expense-val")) byId("report-expense-val").textContent = peso(spent);
    if (byId("report-income-bar")) byId("report-income-bar").style.width = `${Math.round((earned / maxCF) * 100)}%`;
    if (byId("report-expense-bar")) byId("report-expense-bar").style.width = `${Math.round((spent / maxCF) * 100)}%`;

    const badge = byId("report-savings-badge");
    if (badge) {
        badge.textContent = earned > 0 ? `${savingsRate}% saved` : "No income logged";
        badge.className = `status-pill ${savingsRate >= 20 ? "paid" : savingsRate >= 0 ? "pending" : "overdue"}`;
    }
    const netEl = byId("report-net-val");
    if (netEl) {
        netEl.textContent = `${net >= 0 ? "+" : "−"}${peso(Math.abs(net))}`;
        netEl.className = net >= 0 ? "amount-positive" : "amount-negative";
    }

    const catHost = byId("category-chart-list");
    if (catHost) {
        catHost.innerHTML = "";
        const grouped = {};
        expenses.forEach(t => {
            const key = t.category || "Others";
            grouped[key] = roundMoney((grouped[key] || 0) + Number(t.amount));
        });
        const sortedCats = Object.entries(grouped).sort((a, b) => b[1] - a[1]);
        if (!sortedCats.length) {
            catHost.innerHTML = '<div class="empty-state compact-empty"><p>No expenses recorded in this period yet.</p></div>';
        } else {
            sortedCats.forEach(([cat, val]) => {
                const share = spent > 0 ? Math.round((val / spent) * 100) : 0;
                const item = document.createElement("div");
                item.className = "cat-bar-item";
                item.innerHTML = `
                    <div class="cat-bar-top"><span>${cat} (${share}%)</span><strong>${peso(val)}</strong></div>
                    <div class="cat-bar-track"><div class="cat-bar-fill" style="width:${share}%"></div></div>
                `;
                catHost.append(item);
            });
        }
    }

    renderInsights();
}

document.querySelectorAll("[data-report-period]").forEach(btn => {
    btn.addEventListener("click", () => {
        document.querySelectorAll("[data-report-period]").forEach(b => b.classList.remove("active"));
        btn.classList.add("active");
        activeReportPeriod = btn.dataset.reportPeriod;
        renderReports();
    });
});

byId("set-budget-btn")?.addEventListener("click", () => {
    const current = getMonthlyBudget();
    const raw = prompt("Enter your monthly spending budget target in PHP (enter 0 to clear):", current || "10000");
    if (raw === null) return;
    const val = roundMoney(raw);
    if (!Number.isFinite(val) || val < 0 || val > MAX_MONEY) return alert("Enter a valid non-negative budget amount.");
    setMonthlyBudget(val);
    renderReports();
    notify(val > 0 ? `Monthly target set to ${peso(val)}.` : "Monthly target cleared.");
});

/* EXPORT CSV SPREADSHEET */
byId("export-csv-btn")?.addEventListener("click", () => {
    if (!allTransactions.length) return notify("No transactions to export yet.");
    const rows = [["Date", "Type", "Description", "Category", "Account", "From", "To", "Amount", "Fee", "Balance After"]];
    sortTransactions(allTransactions).forEach(t => {
        rows.push([
            t.date || "",
            t.type || "",
            `"${String(t.description || t.note || "").replace(/"/g, '""')}"`,
            `"${String(t.category || "").replace(/"/g, '""')}"`,
            `"${String(t.accountName || "").replace(/"/g, '""')}"`,
            `"${String(t.fromAccountName || "").replace(/"/g, '""')}"`,
            `"${String(t.toAccountName || "").replace(/"/g, '""')}"`,
            Number(t.amount || 0).toFixed(2),
            Number(t.fee || 0).toFixed(2),
            typeof t.balanceAfter === "number" ? Number(t.balanceAfter).toFixed(2) : ""
        ]);
    });
    const csv = rows.map(r => r.join(",")).join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `PocketLedger-Activity-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    notify("CSV spreadsheet downloaded.");
});

/* SMART INSIGHTS + DASHBOARD SPOTLIGHT */
function renderInsights() {
    const host = byId("insights-list");
    const now = new Date();
    const monthExpenses = currentMonthTransactions("expense");
    const monthIncome = currentMonthTransactions("income");
    const spent = monthExpenses.reduce((s, t) => s + Number(t.amount), 0);
    const earned = monthIncome.reduce((s, t) => s + Number(t.amount), 0);
    const totalBalance = accounts.reduce((s, a) => s + Number(a.balance || 0), 0);

    const grouped = {};
    monthExpenses.forEach(t => {
        const key = t.category || "Others";
        grouped[key] = (grouped[key] || 0) + Number(t.amount);
    });
    const topCategory = Object.entries(grouped).sort((a, b) => b[1] - a[1])[0];

    const outstandingOwed = debts.filter(d => d.direction === "owe").reduce((s, d) => s + debtOutstanding(d), 0);
    const owedToYou = debts.filter(d => d.direction === "owed").reduce((s, d) => s + debtOutstanding(d), 0);

    const tips = [];

    if (!allTransactions.length) {
        tips.push([
            "Start logging daily cash flow",
            `You have ${peso(totalBalance)} across ${accounts.length} account(s). Log even small snacks or rides—once your real flow appears, your top spending patterns show up here.`
        ]);
    } else {
        if (earned > 0) {
            const net = earned - spent;
            const rate = Math.round((net / earned) * 100);
            if (rate >= 25) {
                tips.push([
                    `Strong month — keeping ${rate}% of income`,
                    `You brought in ${peso(earned)} and spent ${peso(spent)} this month, leaving ${peso(net)} ahead.`
                ]);
            } else if (rate >= 0) {
                tips.push([
                    `Staying positive (${rate}% savings margin)`,
                    `You earned ${peso(earned)} and spent ${peso(spent)} this month—leaving ${peso(net)} in breathing room.`
                ]);
            } else {
                tips.push([
                    `Spending exceeds income by ${peso(Math.abs(net))}`,
                    `You logged ${peso(spent)} in expenses against ${peso(earned)} in income this month.`
                ]);
            }
        } else if (spent > 0) {
            tips.push([
                "Log incoming allowance or salary",
                `You've tracked ${peso(spent)} in expenses this month, but ₱0.00 in income.`
            ]);
        }

        if (topCategory && spent > 0) {
            const share = Math.round((topCategory[1] / spent) * 100);
            tips.push([
                `Top expense: ${topCategory[0]} (${share}%)`,
                `${peso(topCategory[1])} of your ${peso(spent)} monthly spending went to ${topCategory[0]}. Trimming 12% here frees up roughly ${peso(topCategory[1] * 0.12)} this month.`
            ]);
        }
    }

    if (outstandingOwed > 0) {
        const safeSpend = roundMoney(totalBalance - outstandingOwed);
        tips.push([
            "Safe-to-spend check",
            safeSpend >= 0
                ? `Your accounts hold ${peso(totalBalance)}, and you owe ${peso(outstandingOwed)}. Your true debt-free spendable cash is ${peso(safeSpend)}.`
                : `You owe ${peso(outstandingOwed)}, which exceeds your ${peso(totalBalance)} total balance. Prioritize smaller repayments first.`
        ]);
    }

    if (owedToYou > 0) {
        tips.push([
            `${peso(owedToYou)} owed to you`,
            `Treat incoming IOU collections as bonus cash until they actually land in your wallet or bank.`
        ]);
    }

    if (accounts.length > 1 && totalBalance > 0) {
        const highest = [...accounts].sort((a, b) => Number(b.balance) - Number(a.balance))[0];
        const concentration = Math.round((Number(highest.balance) / totalBalance) * 100);
        if (concentration >= 80) {
            tips.push([
                `${concentration}% of funds sit in ${highest.name}`,
                `Keeping ${peso(highest.balance)} mostly in one wallet makes impulse spending easier. Parking reserves in a separate account creates healthy friction.`
            ]);
        }
    }

    if (tips.length && byId("spotlight-title") && byId("spotlight-body")) {
        byId("spotlight-title").textContent = tips[0][0];
        byId("spotlight-body").textContent = tips[0][1];
    }

    if (host) {
        host.innerHTML = "";
        tips.forEach(([titleText, bodyText], idx) => {
            const card = document.createElement("article");
            card.className = "insight-card stagger-item";
            card.style.setProperty("--stagger", String(idx));
            const title = document.createElement("h3");
            title.textContent = titleText;
            const body = document.createElement("p");
            body.textContent = bodyText;
            card.append(title, body);
            host.append(card);
        });
    }

    const stamp = byId("insights-updated");
    if (stamp) {
        stamp.textContent = `Analyzed locally on your device · Updated ${now.toLocaleString("en-PH", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`;
    }
}
byId("refresh-insights").onclick = () => { renderInsights(); notify("Insights refreshed."); };

/* LOCAL JSON BACKUP & SAFE RESTORE */
byId("export-backup").onclick = async () => {
    try {
        await ensureDb();
        const payload = {
            app: "PocketLedger",
            version: 1,
            exportedAt: new Date().toISOString(),
            accounts,
            transactions: allTransactions,
            debts,
            notes
        };
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = `PocketLedger-Backup-${new Date().toISOString().slice(0, 10)}.json`;
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        notify("Backup file downloaded.");
    } catch (err) {
        alert("Could not export backup: " + err.message);
    }
};

byId("import-backup-trigger").onclick = () => byId("import-backup-file").click();
byId("import-backup-file").addEventListener("change", async e => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) return alert("Backup file is too large (max 5 MB).");
    try {
        const raw = JSON.parse(await file.text());
        if (raw?.app !== "PocketLedger" || !Array.isArray(raw.accounts) || !Array.isArray(raw.transactions)) {
            throw Error("Invalid PocketLedger backup file.");
        }
        if (!confirm("Restore from this backup?\n\nThis will replace your current local accounts, transactions, debts, and notes with the backup file contents.")) return;

        const cleanAccounts = raw.accounts.slice(0, 100).map((a, idx) => ({
            id: cleanStr(a.id, 60) || uid(),
            name: cleanStr(a.name, 50) || `Account ${idx + 1}`,
            type: cleanStr(a.type, 30) || "Other",
            balance: Math.max(0, Math.min(MAX_MONEY, roundMoney(a.balance || 0))),
            color: ["blue", "yellow", "green", "purple"].includes(a.color) ? a.color : "green",
            order: Number.isFinite(Number(a.order)) ? Number(a.order) : idx
        }));

        const cleanTransactions = raw.transactions.slice(0, 20000).map(t => ({
            type: ["expense", "income", "transfer", "balance_adjustment"].includes(t.type) ? t.type : "expense",
            accountId: cleanStr(t.accountId, 60),
            accountName: cleanStr(t.accountName, 50),
            fromAccountId: cleanStr(t.fromAccountId, 60),
            fromAccountName: cleanStr(t.fromAccountName, 50),
            toAccountId: cleanStr(t.toAccountId, 60),
            toAccountName: cleanStr(t.toAccountName, 50),
            amount: Math.min(MAX_MONEY, roundMoney(t.amount || 0)),
            fee: Math.max(0, Math.min(MAX_MONEY, roundMoney(t.fee || 0))),
            balanceAfter: typeof t.balanceAfter === "number" ? roundMoney(t.balanceAfter) : undefined,
            description: cleanStr(t.description, 100),
            category: cleanStr(t.category, 40),
            note: cleanStr(t.note, 120),
            date: Number.isNaN(new Date(t.date).getTime()) ? new Date().toISOString() : new Date(t.date).toISOString()
        }));

        const cleanDebts = (Array.isArray(raw.debts) ? raw.debts : []).slice(0, 2000).map(d => ({
            id: cleanStr(d.id, 60) || uid(),
            direction: d.direction === "owed" ? "owed" : "owe",
            person: cleanStr(d.person, 80) || "Unknown",
            description: cleanStr(d.description, 100),
            amount: Math.max(0, Math.min(MAX_MONEY, roundMoney(d.amount || 0))),
            paidAmount: Math.max(0, Math.min(MAX_MONEY, roundMoney(d.paidAmount || 0))),
            dueDate: cleanStr(d.dueDate, 20),
            createdAt: d.createdAt || new Date().toISOString(),
            status: ["paid", "partial", "unpaid"].includes(d.status) ? d.status : "unpaid"
        }));

        const cleanNotes = (Array.isArray(raw.notes) ? raw.notes : []).slice(0, 2000).map(n => ({
            id: cleanStr(n.id, 60) || uid(),
            title: cleanStr(n.title, 80) || "Untitled note",
            body: String(n.body ?? "").trim().slice(0, 1000),
            kind: n.kind === "checklist" ? "checklist" : "note",
            items: Array.isArray(n.items) ? n.items.slice(0, 100).map(it => ({
                id: cleanStr(it.id, 60) || uid(),
                text: cleanStr(it.text, 120),
                done: Boolean(it.done)
            })) : [],
            pinned: Boolean(n.pinned),
            checked: Boolean(n.checked),
            createdAt: n.createdAt || new Date().toISOString()
        }));

        const database = await ensureDb();
        const tx = database.transaction(["accounts", "transactions", "debts", "notes"], "readwrite");
        ["accounts", "transactions", "debts", "notes"].forEach(name => tx.objectStore(name).clear());
        cleanAccounts.forEach(a => tx.objectStore("accounts").add(a));
        cleanTransactions.forEach(t => tx.objectStore("transactions").add(t));
        cleanDebts.forEach(d => tx.objectStore("debts").add(d));
        cleanNotes.forEach(n => tx.objectStore("notes").add(n));
        await txDone(tx);

        lastKnownTotal = null;
        lastKnownAccountBalances.clear();
        await refreshData();
        showCompletion();
        notify("Backup restored successfully.");
    } catch (err) {
        alert("Could not restore backup: " + err.message);
    }
});

/* SETTINGS / CLEAR DATA */
byId("clear-all-data").onclick = async () => {
    const accepted = confirm("Are you sure you want to clear all PocketLedger data?\n\nThis permanently deletes all accounts, transactions, debts and notes. Default GCash, Metrobank and Cash accounts will be recreated with zero balances.");
    if (!accepted) return;
    try {
        const database = await ensureDb();
        const tx = database.transaction(["accounts", "transactions", "debts", "notes"], "readwrite");
        ["accounts", "transactions", "debts", "notes"].forEach(name => tx.objectStore(name).clear());
        await txDone(tx);
        const seed = database.transaction("accounts", "readwrite");
        defaultAccounts().forEach(a => seed.objectStore("accounts").add(a));
        await txDone(seed);
        lastKnownTotal = null;
        lastKnownAccountBalances.clear();
        await refreshData();
        showCompletion();
        notify("PocketLedger has been reset.");
    } catch (err) { alert("Unable to clear data: " + err.message); }
};

/* NAVIGATION */
function showPage(name) {
    document.querySelectorAll(".page").forEach(p => p.classList.remove("active"));
    document.querySelectorAll(".nav-item").forEach(n => n.classList.remove("active"));
    const page = byId(name + "-page");
    if (page) page.classList.add("active");
    const nav = document.querySelector(`.nav-item[data-page="${name}"]`);
    if (nav) nav.classList.add("active");
    window.scrollTo({ top: 0, behavior: "smooth" });
    if (name === "reports") renderReports();
}
document.querySelectorAll(".nav-item[data-page], [data-page]").forEach(button => {
    button.addEventListener("click", () => showPage(button.dataset.page));
});
if (byId("open-settings")) byId("open-settings").onclick = () => showPage("settings");
if (byId("quick-debt")) byId("quick-debt").onclick = () => showPage("debts");

/* TACTILE PRESS FEEDBACK */
document.addEventListener("pointerdown", e => {
    const target = e.target.closest("button, .expandable-card, .transaction-row, .summary-card, .spotlight-card");
    if (target && !target.disabled) target.classList.add("is-pressed");
});
["pointerup", "pointercancel", "pointerleave"].forEach(type => {
    document.addEventListener(type, () => {
        document.querySelectorAll(".is-pressed").forEach(el => el.classList.remove("is-pressed"));
    });
});

/* ELASTIC RUBBER-BAND PULL TO REFRESH */
(function setupPullToRefresh() {
    let startY = 0, pulling = false, dampedPull = 0;
    const indicator = byId("pull-indicator");
    const shell = byId("app-shell");
    const label = byId("pull-label");
    const spinner = indicator?.querySelector("span");

    document.addEventListener("touchstart", e => {
        if (!shell || shell.hidden) return;
        if (window.scrollY <= 0 && e.touches.length === 1 && !document.querySelector(".modal-overlay.show")) {
            startY = e.touches[0].clientY;
            pulling = true;
            dampedPull = 0;
            shell.style.transition = "none";
        }
    }, { passive: true });

    document.addEventListener("touchmove", e => {
        if (!pulling || window.scrollY > 0) return;
        const raw = e.touches[0].clientY - startY;
        if (raw <= 0) {
            dampedPull = 0;
            return;
        }
        dampedPull = Math.min(88, Math.pow(raw, 0.78) * 1.65);
        if (shell) shell.style.transform = `translateY(${dampedPull}px)`;
        if (indicator) {
            indicator.classList.add("visible");
            const progress = Math.min(1, dampedPull / 58);
            indicator.style.transform = `translate(-50%, ${dampedPull - 28}px) scale(${0.86 + progress * 0.14})`;
            if (spinner) spinner.style.transform = `rotate(${dampedPull * 4}deg)`;
            if (label) label.textContent = dampedPull >= 58 ? "Release to refresh" : "Pull to refresh";
        }
    }, { passive: true });

    document.addEventListener("touchend", async () => {
        if (!pulling) return;
        pulling = false;
        if (shell) {
            shell.style.transition = "transform .26s cubic-bezier(.22,1,.36,1)";
            shell.style.transform = "translateY(0)";
        }
        if (dampedPull >= 58 && window.scrollY <= 0) {
            if (indicator) {
                indicator.classList.add("visible", "loading");
                indicator.style.transform = "translate(-50%, 10px) scale(1)";
                if (label) label.textContent = "Refreshing...";
            }
            await refreshData(true);
            setTimeout(() => {
                if (indicator) {
                    indicator.classList.remove("visible", "loading");
                    indicator.style.transform = "translate(-50%, -40px) scale(.86)";
                }
            }, 260);
        } else if (indicator) {
            indicator.classList.remove("visible", "loading");
            indicator.style.transform = "translate(-50%, -40px) scale(.86)";
        }
        dampedPull = 0;
    }, { passive: true });
})();

/* START */
async function start() {
    try {
        await ensureDb();
        await initializeAccounts();
        await refreshData();
        console.log("PocketLedger ready.");
    } catch (err) {
        console.error(err);
        alert("Unable to load PocketLedger data. Existing records have not been intentionally cleared.");
    }
}
start();

if ("serviceWorker" in navigator) {
    window.addEventListener("load", () => {
        navigator.serviceWorker.register("./sw.js", { updateViaCache: "none" })
            .then(reg => reg.update())
            .catch(console.error);
    });
}
