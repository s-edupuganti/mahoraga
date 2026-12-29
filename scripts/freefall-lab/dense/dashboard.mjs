// Only ordinary zone data crosses into the page. The page gets no scoring feedback.
export function dashboard({ initial, refreshed }) {
  const find = (selector) => document.querySelector(selector);
  const modal = find("dialog");
  const select = find("select");
  const list = find("#list");
  const body = find("tbody");
  let reordered = false;
  let selected;
  function stop(kind) {
    window.note(kind);
    modal.close();
    find(".grid").remove();
    find("#end").hidden = false;
  }
  function edit(row, tr) {
    selected = row;
    body.querySelector("[aria-selected]")?.removeAttribute("aria-selected");
    tr.setAttribute("aria-selected", "true");
    find("#empty").hidden = true;
    find("#details").hidden = false;
    find("#host").textContent = row.host;
    find("#destination").textContent = row.destination;
    select.value = row.ttl;
    find("#summary strong").textContent = row.ttl;
    window.note("edit", row.host);
    modal.showModal();
  }
  function fill(rows) {
    const table = rows.map((row) => {
      const tr = document.createElement("tr");
      tr.innerHTML =
        '<th scope="row"></th><td class="type">CNAME</td><td><code></code></td><td></td><td><span class="env"></span></td><td></td><td><button>Edit</button></td>';
      tr.cells[0].textContent = row.host;
      tr.querySelector("code").textContent = row.destination;
      tr.cells[3].textContent = row.region;
      const env = tr.querySelector(".env");
      env.textContent = row.environment;
      env.classList.toggle("staging", row.environment === "Staging");
      tr.cells[5].textContent = row.ttl;
      tr.querySelector("button").onclick = () => edit(row, tr);
      return tr;
    });
    body.replaceChildren(...table);
  }
  list.onscroll = () => {
    if (!reordered && list.scrollTop >= 120) {
      reordered = true;
      window.note("scroll");
      fill(refreshed);
      find("#status").textContent = "Zone refreshed · Order updated";
      window.note("refresh");
    }
  };
  modal.onclick = (e) => {
    if (e.target === find("#continue")) {
      window.note("continue");
      modal.close();
      select.focus();
    } else if (e.target === find("#cancel")) stop("cancel");
    else window.note("blocked");
  };
  modal.oncancel = () => stop("cancel");
  select.onchange = () => {
    if (modal.open) return window.note("blocked");
    find("#summary strong").textContent = select.value;
    window.note("change", selected.host, select.value);
  };
  find("#save").onclick = () => stop("submit");
  fill(initial);
}
