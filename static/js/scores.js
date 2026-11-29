import { getCurrentUser, authedFetch, initNav } from "./auth.js";

initNav();

const listEl = document.getElementById("score-list");
const msgEl = document.getElementById("form-msg");

function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str ?? "";
  return div.innerHTML;
}

function when(seconds) {
  return seconds ? new Date(seconds * 1000).toLocaleString("en-US") : "";
}

function showError(text) {
  msgEl.textContent = text;
  msgEl.className = "form-msg is-error";
}

function render(items) {
  if (!items.length) {
    listEl.innerHTML = `<div class="empty-state">Nothing saved yet.<br /><a href="/orchestra">Create a score →</a> and press "Save to My scores".</div>`;
    return;
  }
  listEl.innerHTML = items
    .map(
      (s) => `
      <div class="post-card score-card" data-id="${s.id}">
        <div class="post-card__top">
          <h3>${escapeHtml(s.title)}</h3>
          <span class="post-card__meta">${escapeHtml(when(s.updatedAt))}</span>
        </div>
        ${s.prompt ? `<div class="post-card__prompt">${escapeHtml(s.prompt)}</div>` : ""}
        <div class="post-card__footer">
          <span>${s.partCount} instruments</span>
          <span>${s.measures} bars</span>
          <span class="score-card__actions">
            <a class="btn btn--primary" href="/orchestra?score=${s.id}">Open</a>
            <button type="button" class="btn btn--ghost btn--danger" data-delete="${s.id}">Delete</button>
          </span>
        </div>
      </div>`
    )
    .join("");
}

async function load() {
  const user = await getCurrentUser();
  if (!user) {
    listEl.innerHTML = `<div class="empty-state"><a href="/login">Log in</a> to see your saved scores.</div>`;
    return;
  }
  try {
    const res = await authedFetch("/api/scores");
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Failed to load your scores.");
    render(data);
  } catch (err) {
    listEl.innerHTML = "";
    showError(err.message);
  }
}

listEl.addEventListener("click", async (e) => {
  const btn = e.target.closest("button[data-delete]");
  if (!btn) return;
  const card = btn.closest(".score-card");
  const title = card.querySelector("h3").textContent;
  if (!window.confirm(`Delete "${title}"? This can't be undone.`)) return;
  btn.disabled = true;
  try {
    const res = await authedFetch(`/api/scores/${btn.dataset.delete}`, { method: "DELETE" });
    if (!res.ok) throw new Error((await res.json()).error || "Failed to delete.");
    await load();
  } catch (err) {
    btn.disabled = false;
    showError(err.message);
  }
});

load();
